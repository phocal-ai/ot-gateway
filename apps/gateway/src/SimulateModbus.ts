/**
 * `ot-gateway simulate modbus`: the demo room of `simulate bacnet` (Simulate.ts) as a Modbus TCP device on the LAN,
 * with the same five datapoints, the same room model and schedule, and the same lines printed. Modbus has no names
 * on the wire, so the register map is fixed and printed, and `modbusRoomPointsList` gives the points list that
 * imports it with the point ids, units and publishing `discover` drafts for the BACnet room.
 *
 * Registers are 0-based, unit id 1 by default, float32 in the gateway's default order (ABCD: high word first):
 *
 * - input registers 0-1: Room temperature, °C
 * - holding registers 0-1: Temperature setpoint, °C, writable from `SETPOINT_MIN` to `SETPOINT_MAX`
 * - discrete input 0: Heating
 * - input registers 2-3: Heating power, kW
 * - input registers 4-5: Heating energy, kWh, a counter
 *
 * A write that would leave the setpoint not a number, infinite or outside its range is refused with exception 03,
 * illegal data value, as a device refuses a value out of range (Modbus Application Protocol §7), and the old value
 * stays. A single register (FC 06) may be written: it is checked as the float it leaves with the other half.
 */
import * as NodeSocketServer from "@effect/platform-node/NodeSocketServer"
import { describeSocketServerError, type ModbusPoint } from "@ot-gateway/core"
import {
  decodeValue,
  ExceptionCode,
  FunctionCode,
  makeRegisterBank,
  makeSimulatorControl,
  type RegisterBank,
  serveModbus,
  setPointValue,
  type WriteRequest
} from "@ot-gateway/modbus"
import { Console, Effect, FileSystem, type Scope } from "effect"
import type * as SocketServer from "effect/socket/SocketServer"
import { isIP } from "node:net"
import { hostname, networkInterfaces } from "node:os"
import { toCsv } from "./Csv.ts"
import { MODBUS_PORT } from "./ModbusDiscover.ts"
import { lanInterfaces } from "./Networks.ts"
import { shellArgument } from "./Output.ts"
import { parseEndpoint } from "./Probe.ts"
import { DRAFT_POLL_INTERVAL_MS, DRAFT_PUBLISH_INTERVAL_MS } from "./PublishDefaults.ts"
import {
  type BannerNetwork,
  HEATING_POWER_KW,
  type RoomDevice,
  type RoomState,
  runRoom,
  SETPOINT_PERIOD_MS,
  SETPOINT_PROGRAM,
  SimulateError,
  START,
  START_ENERGY_KWH,
  START_SETPOINT,
  WRITTEN_HOLD_MS
} from "./Simulate.ts"

/**
 * The port to suggest where 502 cannot be had: above 1024, so no root is needed, and not 5020, which the demo's
 * simulated meter holds.
 */
export const OTHER_PORT = 1502

/** The lowest and highest setpoint a write may set, in °C: frost protection to where the room stops warming. */
export const SETPOINT_MIN = 5
export const SETPOINT_MAX = 35

const point = (
  id: string,
  name: string,
  table: ModbusPoint["table"],
  address: number,
  dataType: ModbusPoint["dataType"]
): ModbusPoint => ({ id, name, writable: false, table, address, dataType, byteOrder: "ABCD" })

/** The device's points, with the ids `discover` gives the BACnet room's objects. */
export const MODBUS_ROOM = {
  temperature: point("room-temperature", "Room temperature", "input", 0, "float32"),
  setpoint: point("temperature-setpoint", "Temperature setpoint", "holding", 0, "float32"),
  heating: point("heating", "Heating", "discrete", 0, "bool"),
  power: point("heating-power", "Heating power", "input", 2, "float32"),
  energy: point("heating-energy", "Heating energy", "input", 4, "float32")
} as const

/** The room's register bank, at `START`. */
export const makeModbusRoomBank = (): RegisterBank => {
  const bank = makeRegisterBank()
  showModbusRoom(bank, START, START_ENERGY_KWH)
  setPointValue(bank, MODBUS_ROOM.setpoint, START_SETPOINT)
  return bank
}

/** Put the room and the energy counter into the bank: the temperature to the hundredth, the counter to the Wh. */
export const showModbusRoom = (bank: RegisterBank, state: RoomState, energyKWh: number) => {
  setPointValue(bank, MODBUS_ROOM.temperature, Math.round(state.temperature * 100) / 100)
  setPointValue(bank, MODBUS_ROOM.heating, state.heating)
  setPointValue(bank, MODBUS_ROOM.power, state.heating ? HEATING_POWER_KW : 0)
  setPointValue(bank, MODBUS_ROOM.energy, Math.round(energyKWh * 1000) / 1000)
}

const setpointRegisters = (bank: RegisterBank) => [
  bank.holding.get(MODBUS_ROOM.setpoint.address) ?? 0,
  bank.holding.get(MODBUS_ROOM.setpoint.address + 1) ?? 0
]

/** The setpoint the bank holds now, as a client reads it. */
export const modbusRoomSetpoint = (bank: RegisterBank): number => {
  const value = decodeValue(setpointRegisters(bank), "float32", MODBUS_ROOM.setpoint.byteOrder)
  return typeof value === "number" ? value : START_SETPOINT
}

/** The setpoint's two registers as `request` leaves them, or `undefined` when it writes neither. */
const setpointAfter = (bank: RegisterBank, request: WriteRequest): number | undefined => {
  if (request.functionCode === FunctionCode.WriteSingleCoil) return undefined
  const values = request.functionCode === FunctionCode.WriteSingleRegister ? [request.value] : request.values
  const registers = setpointRegisters(bank)
  let touched = false
  values.forEach((value, index) => {
    const at = request.address + index - MODBUS_ROOM.setpoint.address
    if (at === 0 || at === 1) {
      registers[at] = value
      touched = true
    }
  })
  if (!touched) return undefined
  const value = decodeValue(registers, "float32", MODBUS_ROOM.setpoint.byteOrder)
  return typeof value === "number" ? value : Number.NaN
}

/** What a write does, as `checkSetpointWrite` judges it. */
export type SetpointWrite =
  | { readonly _tag: "Other" }
  | { readonly _tag: "Accepted"; readonly setpoint: number }
  | { readonly _tag: "Refused"; readonly setpoint: number }

/** Whether `request` writes the setpoint, and to a number from `SETPOINT_MIN` to `SETPOINT_MAX`. Pure. */
export const checkSetpointWrite = (bank: RegisterBank, request: WriteRequest): SetpointWrite => {
  const setpoint = setpointAfter(bank, request)
  if (setpoint === undefined) return { _tag: "Other" }
  return Number.isFinite(setpoint) && setpoint >= SETPOINT_MIN && setpoint <= SETPOINT_MAX
    ? { _tag: "Accepted", setpoint }
    : { _tag: "Refused", setpoint }
}

/** How a write is named in its line: `FC 16, holding 0-1`. */
const requestText = (request: WriteRequest) => {
  const code = String(request.functionCode).padStart(2, "0")
  const count = request.functionCode === FunctionCode.WriteMultipleRegisters ? request.values.length : 1
  const table = request.functionCode === FunctionCode.WriteSingleCoil ? "coil" : "holding"
  return `FC ${code}, ${table} ${count === 1 ? request.address : `${request.address}-${request.address + count - 1}`}`
}

const celsius = (value: number) => (Number.isFinite(value) ? `${Math.round(value * 100) / 100} °C` : String(value))

/**
 * The bank and the simulator's control as the room sees them: writes come from `control.writes`, which the device
 * forgets as they are printed (it runs for days), and refusals from its `checkWrite`.
 */
export const modbusRoom = (bank: RegisterBank, control: ReturnType<typeof makeSimulatorControl>): RoomDevice => {
  const refused: Array<string> = []
  const accepted = new Map<WriteRequest, number>()
  control.checkWrite = (current, request) => {
    const judged = checkSetpointWrite(current, request)
    if (judged._tag === "Other") return undefined
    if (judged._tag === "Accepted") {
      accepted.set(request, judged.setpoint)
      return undefined
    }
    refused.push(
      `write refused: ${MODBUS_ROOM.setpoint.name} ${celsius(judged.setpoint)} is not from ${SETPOINT_MIN} to ${SETPOINT_MAX} °C (${requestText(request)}; exception 03, illegal data value)`
    )
    return ExceptionCode.IllegalDataValue
  }
  return {
    setpoint: () => modbusRoomSetpoint(bank),
    setSetpoint: (setpoint) => setPointValue(bank, MODBUS_ROOM.setpoint, setpoint),
    show: (state, energyKWh) => showModbusRoom(bank, state, energyKWh),
    takeWrites: () => {
      const writes = control.writes.splice(0)
      const setpointWritten = writes.some((write) => accepted.has(write))
      const lines = writes.map((write) => {
        const setpoint = accepted.get(write)
        accepted.delete(write)
        return setpoint === undefined
          ? `write: ${requestText(write)}`
          : `write: ${MODBUS_ROOM.setpoint.name} set to ${celsius(setpoint)} (${requestText(write)})`
      })
      return { setpointWritten, lines: [...refused.splice(0), ...lines] }
    }
  }
}

export interface SimulateModbusOptions {
  /** The address to bind; `0.0.0.0` for every IPv4 interface. */
  readonly listen: string
  /** The TCP port; 502 to be found by `discover modbus`. */
  readonly port: number
  /** The unit id it answers as; requests for another one get exception 0B, as from a gateway with no such device. */
  readonly unitId: number
}

/** `host:port`, an IPv6 host in brackets. */
const hostPort = (host: string, port: number) => (host.includes(":") ? `[${host}]:${port}` : `${host}:${port}`)

/** `host` with `port` when it is not 502, as `probe` and `discover modbus` take it. */
const endpoint = (host: string, port: number) => (port === MODBUS_PORT ? host : hostPort(host, port))

/**
 * The device's name in its points list, so its id (`demo-room-modbus`) does not collide with the BACnet room's
 * (`demo-room`, as `discover` names it) when both are demonstrated in one gateway.
 */
export const MODBUS_ROOM_DEVICE = "Demo room Modbus"

/**
 * The points list that imports the device at `host` as `MODBUS_ROOM_DEVICE`: the BACnet room's point names, ids and
 * units, and the publishing
 * `discover` drafts for it (measurements read every 10 s and sent once a minute, the counter as its reading at the
 * minute, the setpoint and the heating when they change). Nothing is writable, as from discover.
 */
export const modbusRoomPointsList = (host: string, port: number, unitId: number): string => {
  const interval = DRAFT_POLL_INTERVAL_MS / 1000
  const minute = DRAFT_PUBLISH_INTERVAL_MS / 1000
  const row = (roomPoint: ModbusPoint, unit: string, publish: string, publishSeconds: number | "") => [
    MODBUS_ROOM_DEVICE,
    roomPoint.name,
    unit,
    interval,
    publish,
    publishSeconds,
    host,
    port,
    unitId,
    roomPoint.address,
    roomPoint.table,
    roomPoint.dataType
  ]
  return toCsv([
    [
      "device",
      "point",
      "unit",
      "interval_s",
      "publish",
      "publish_s",
      "host",
      "port",
      "unit_id",
      "register",
      "table",
      "type"
    ],
    row(MODBUS_ROOM.temperature, "°C", "aggregate", minute),
    row(MODBUS_ROOM.setpoint, "°C", "change", ""),
    row(MODBUS_ROOM.heating, "", "change", ""),
    row(MODBUS_ROOM.power, "kW", "aggregate", minute),
    row(MODBUS_ROOM.energy, "kWh", "sample", minute)
  ])
}

/** A network as a line of the banner. */
const networkLine = (lan: BannerNetwork) =>
  `  ${lan.address} (${lan.name}${lan.kind === "link-local" ? ", a direct cable: no DHCP" : ""})`

/** Where the device runs, as the banner tells it: this machine's networks, and whether that is a container's own. */
export interface BannerPlace {
  readonly lans: ReadonlyArray<BannerNetwork>
  /**
   * In a container with a network of its own (Docker's bridge, `-p 502:502`): its addresses are the container's,
   * which no other machine reaches; a published port is reached at the host's address.
   */
  readonly containerNetwork: boolean
}

const PLACEHOLDER = "<this machine's address>"

/** An address or endpoint as a shell argument (a bracketed IPv6 one quoted, as zsh would glob it); a placeholder as is. */
const argument = (value: string) => (value.startsWith("<") ? value : shellArgument(value))

/** What the device prints on start: its register map, where it is and the commands that find, read and import it. */
export const modbusStartBanner = (options: SimulateModbusOptions, place: BannerPlace): ReadonlyArray<string> => {
  const { lans, containerNetwork } = place
  const everyInterface = options.listen === "0.0.0.0" || options.listen === "::"
  const [first] = lans
  const here = containerNetwork ? PLACEHOLDER : everyInterface ? (first?.address ?? PLACEHOLDER) : options.listen
  const loopback = !containerNetwork && (options.listen.startsWith("127.") || options.listen === "::1")
  const at = argument(
    here === PLACEHOLDER
      ? options.port === MODBUS_PORT
        ? here
        : `${here}:${options.port}`
      : endpoint(here, options.port)
  )
  const unitFlag = options.unitId === 1 ? "" : ` --unit-id ${options.unitId}`
  return [
    `Simulated Modbus TCP device "Demo room", unit ${options.unitId}, on TCP ${hostPort(options.listen, options.port)}, 5 points (0-based addresses; float32 high word first, ABCD):`,
    `  input 0-1     Room temperature       °C, float32, moves towards the setpoint`,
    `  holding 0-1   Temperature setpoint   °C, float32, writable ${SETPOINT_MIN} to ${SETPOINT_MAX} (FC 16), ${SETPOINT_PROGRAM.join(", ")} in turn every ${SETPOINT_PERIOD_MS / 60_000} min (a write holds ${WRITTEN_HOLD_MS / 60_000})`,
    `  discrete 0    Heating                on while the room is below the setpoint, switches every few minutes`,
    `  input 2-3     Heating power          kW, float32, ${HEATING_POWER_KW} while the heating runs`,
    `  input 4-5     Heating energy         kWh, float32, a meter's counter`,
    ...(containerNetwork
      ? [
          "It runs in a container with a network of its own: another machine reaches its published port (docker run -p 502:502) at the address of the machine Docker runs on, not the container's."
        ]
      : everyInterface && lans.length > 0
        ? [`This machine on ${lans.length === 1 ? "its network" : "its networks"}:`, ...lans.map(networkLine)]
        : []),
    loopback
      ? "Find and read it from this machine (a loopback address is not on the network):"
      : "Find and read it from another machine on this network:",
    `  npx ot-gateway discover modbus ${at}${options.unitId === 1 ? "" : ` --unit-ids ${options.unitId}`}`,
    `  npx ot-gateway probe ${at} 0 --table input${unitFlag}     (the room temperature)`,
    `Its points list, to import into a gateway's config (Modbus has no names on the wire):`,
    `  npx ot-gateway simulate modbus --points-list ${at}${unitFlag} --output points.csv`,
    `Writes are printed here. Stop with Ctrl+C.`
  ]
}

/**
 * Whether this process runs in a container with a network of its own. Docker marks a container with `/.dockerenv`
 * (Podman with `/run/.containerenv`); with `--network host`, as the ot-gateway wrapper runs it, the container takes
 * the host's name, otherwise its hostname is the container's short id, twelve hex digits. A container given its own
 * `--hostname` is taken for host networking: the banner then lists the addresses it sees, as outside a container.
 */
export const isContainerNetwork = (inContainer: boolean, name: string) => inContainer && /^[0-9a-f]{12}$/.test(name)

/** `isContainerNetwork` for this process. */
export const containerNetwork = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const marked = (path: string) => fs.exists(path).pipe(Effect.orElseSucceed(() => false))
  const inContainer = (yield* marked("/.dockerenv")) || (yield* marked("/run/.containerenv"))
  return isContainerNetwork(inContainer, hostname())
})

/** Where `--points-list` says the device is: its host and port, or why that cannot be. */
export type PointsListTarget =
  | { readonly _tag: "Target"; readonly host: string; readonly port: number }
  | { readonly _tag: "Invalid"; readonly message: string }
  | { readonly _tag: "Conflict"; readonly message: string }

/**
 * The device `--points-list <host[:port]>` names: a port with the address wins over the default, and one that
 * differs from an explicit `--port` is a usage mistake. A file name is refused: the list goes to `--output`.
 */
export const pointsListTarget = (text: string, portFlag: number | undefined): PointsListTarget => {
  const trimmed = text.trim()
  const parsed = /\.(csv|json|txt)$/i.test(trimmed) || trimmed.includes(",") ? undefined : parseEndpoint(trimmed)
  if (parsed === undefined) {
    return {
      _tag: "Invalid",
      message: `--points-list takes the device's address (192.168.1.20 or 192.168.1.20:1502), not ${text}; the file is --output: --points-list 192.168.1.20 --output points.csv`
    }
  }
  const explicitPort = /\]:\d+$/.test(trimmed) || (!trimmed.startsWith("[") && trimmed.split(":").length === 2)
  if (explicitPort && portFlag !== undefined && portFlag !== parsed.port) {
    return {
      _tag: "Conflict",
      message: `--points-list ${trimmed} names port ${parsed.port}, --port ${portFlag}: give the port once`
    }
  }
  return { _tag: "Target", host: parsed.host, port: explicitPort ? parsed.port : (portFlag ?? MODBUS_PORT) }
}

/** The port to suggest when `port` is taken or not allowed: 1502, or 1503 when 1502 was it. */
export const otherModbusPort = (port: number) => (port === OTHER_PORT ? OTHER_PORT + 1 : OTHER_PORT)

/** Why the device could not listen, in words that say what to do; `platform` is `process.platform`. */
export const listenFailure = (
  options: SimulateModbusOptions,
  error: SocketServer.SocketServerError,
  platform: string = process.platform
): string => {
  const errno: unknown = Reflect.get(Object(error.reason.cause), "code")
  const other = otherModbusPort(options.port)
  const elsewhere = `--port ${other} (then probe <this machine>:${other}, discover modbus <this machine>:${other})`
  if (errno === "EADDRINUSE") {
    const holder =
      options.port === 5020
        ? "the demo's simulated meter, another simulator or a Modbus tool"
        : "another simulator or a Modbus tool"
    return `TCP port ${options.port} is in use, probably by ${holder} on this machine: stop it, or run on another port with ${elsewhere}`
  }
  if (errno === "EACCES" || errno === "EPERM") {
    return platform === "linux" && options.port < 1024
      ? `not allowed to listen on TCP port ${options.port}: ports below 1024 need root on Linux. Run on another port with ${elsewhere}, or in Docker publish the port: docker run --rm -it -p 502:502 ghcr.io/phocal-ai/ot-gateway simulate modbus`
      : `not allowed to listen on TCP port ${options.port} on this machine: run on another port with ${elsewhere}`
  }
  if (errno === "EADDRNOTAVAIL") {
    return `${options.listen} is not an address of this machine: leave out --listen to listen on every interface`
  }
  return `could not listen on TCP ${hostPort(options.listen, options.port)}: ${describeSocketServerError(error)}`
}

/** Listen for TCP connections; tests pass an in-memory network's `listen`. */
export type Listen = (
  host: string,
  port: number
) => Effect.Effect<SocketServer.SocketServer["Service"], SocketServer.SocketServerError, Scope.Scope>

const nodeListen: Listen = (host, port) => NodeSocketServer.make({ host, port })

/** Whether `listen` is an IP address this command can bind. */
export const isListenAddress = (listen: string) => isIP(listen) !== 0

/** How long a client may send nothing before the device lets it go: far above a gateway's 10 s poll. */
export const IDLE_TIMEOUT = "5 minutes"
/** Clients at once; more are closed as they connect, so a misbehaving one cannot pile up sockets on a Pi. */
export const MAX_CONNECTIONS = 32

/** Run the simulated room over Modbus TCP until interrupted. */
export const simulateModbus = Effect.fn("simulateModbus")(function* (
  options: SimulateModbusOptions,
  listen: Listen = nodeListen,
  place: () => BannerPlace = () => ({ lans: lanInterfaces(networkInterfaces()), containerNetwork: false })
) {
  const bank = makeModbusRoomBank()
  const control = makeSimulatorControl()
  control.idleTimeout = IDLE_TIMEOUT
  control.maxConnections = MAX_CONNECTIONS
  const room = modbusRoom(bank, control)
  const server = yield* listen(options.listen, options.port).pipe(
    Effect.catchTag("SocketServerError", (error) =>
      Effect.fail(new SimulateError({ message: listenFailure(options, error) }))
    )
  )
  for (const line of modbusStartBanner(options, place())) yield* Console.log(line)
  yield* runRoom(room).pipe(
    Effect.raceFirst(
      // Once Node's server listens, its `run` never fails (an error on one connection ends that connection only), so
      // a failure here is a defect, not something to tell the user.
      Effect.orDie(serveModbus(server, new Map([[options.unitId, bank]]), control))
    )
  )
})
