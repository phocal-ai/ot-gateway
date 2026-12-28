/**
 * `ot-gateway simulate bacnet`: one simulated BACnet/IP device on the LAN, to try discovery, reads and writes from
 * another machine (a gateway on a laptop, the device on a Pi) without a building. It is a room with five objects:
 *
 * - `analog-input 1` "Room temperature" (°C, read-only), which the heating moves towards the setpoint
 * - `analog-value 1` "Temperature setpoint" (°C, writable), 21 °C to start with
 * - `binary-input 1` "Heating" (read-only), on while the room is more than `HYSTERESIS` below the setpoint
 * - `analog-input 2` "Heating power" (kW, read-only), `HEATING_POWER_KW` while the heating runs, else 0
 * - `analog-input 3` "Heating energy" (kWh, read-only), a meter's counter of what the heating used
 *
 * so a written setpoint shows within seconds: the heating switches and the temperature follows. Left alone, the
 * heating switches on and off every few minutes around the setpoint, an event sent by change of value, and the
 * setpoint itself moves through 21, 22 and 20 °C in turn every 7 minutes (`SETPOINT_PROGRAM`), another one. Power and
 * energy are there to try what a meter's points want: the power as a minute's average, the counter as its reading
 * once a minute. It answers Who-Is,
 * ReadProperty, ReadPropertyMultiple, SubscribeCOV and WriteProperty (Simulator.ts), or with `--read-property-only`
 * only ReadProperty and WriteProperty, as an older device does, on UDP `port` of `listen`,
 * every interface by default, so a broadcast Who-Is reaches it (on Linux a socket bound to one address does not
 * receive broadcasts). Unlike the bench's devices it is meant for the LAN, and it prints each write it takes.
 *
 * The room itself (`runRoom`) does not know BACnet: `simulate modbus` (SimulateModbus.ts) runs the same one over Modbus
 * TCP.
 */
import { type LanKind, lanInterfaces } from "./Networks.ts"
import {
  makeSimulatedDevice,
  ObjectType,
  parseMac,
  PropertyId,
  serveSimulatedDevice,
  setPresentValue
} from "@ot-gateway/bacnet"
import type { BacnetValue, SimulatedDevice, SimulatedObjectConfig } from "@ot-gateway/bacnet"
import { describeDatagramSocketError, monotonicMillis, type Network } from "@ot-gateway/core"
import * as NodeDatagramSocket from "@effect/platform-node/NodeDatagramSocket"
import { Console, Deferred, Effect, Result, Schedule, Schema } from "effect"
import type * as DatagramSocket from "effect/socket/DatagramSocket"
import { networkInterfaces } from "node:os"
import { HEAT_PUMP_DEVICE_NAME, HEAT_PUMP_OBJECTS, runHeatPump } from "./SimulateHeatPump.ts"

/** The room's temperature and whether its heating runs. */
export interface RoomState {
  /** °C. */
  readonly temperature: number
  readonly heating: boolean
}

/**
 * How far below the setpoint the heating switches on, and above it off, in K. With the rates below, the heating
 * runs for about 100 s and rests for about 200 s: it switches every few minutes, as a thermostat does, so a change of
 * value shows on the broker between the measurements sent once a minute.
 */
export const HYSTERESIS = 0.5
/** How fast the heating warms the room, in K per second: 0.6 K a minute. */
export const HEATING_RATE = 0.01
/** How fast the room cools with the heating off, in K per second, down to `COLDEST`: 0.3 K a minute. */
export const COOLING_RATE = 0.005
/** Where the room stops cooling, in °C: the heating is off, not the building. */
export const COLDEST = 12
/** Where it stops warming, in °C, whatever the setpoint. */
export const WARMEST = 35

/** What the heating draws while it runs, in kW. */
export const HEATING_POWER_KW = 2
/** Where the heating's energy counter starts, in kWh: a meter that has run for a while. */
export const START_ENERGY_KWH = 1250

/** The heating's energy counter `seconds` later, in kWh. */
export const stepEnergy = (energyKWh: number, heating: boolean, seconds: number): number =>
  heating ? energyKWh + (HEATING_POWER_KW * seconds) / 3600 : energyKWh

/**
 * The setpoints the room moves through on its own, one after another, as a building's schedule or an occupant would:
 * every `SETPOINT_PERIOD_MS` the next one, so a change of value on the setpoint shows too. A written setpoint holds for
 * `WRITTEN_HOLD_MS` before the schedule moves on, long enough to watch the room follow it.
 */
export const SETPOINT_PROGRAM = [21, 22, 20] as const
/** How long a setpoint holds before the schedule moves to the next one: 7 minutes. */
export const SETPOINT_PERIOD_MS = 7 * 60_000
/** How long a written setpoint holds before the schedule takes over again: 15 minutes. */
export const WRITTEN_HOLD_MS = 15 * 60_000

/** The setpoint after `current` in `SETPOINT_PROGRAM`; from one it does not hold (a written 24 °C), its first. */
export const nextScheduledSetpoint = (current: number): number => {
  const at = SETPOINT_PROGRAM.findIndex((setpoint) => setpoint === current)
  return SETPOINT_PROGRAM[(at + 1) % SETPOINT_PROGRAM.length] ?? START_SETPOINT
}

/** Where the room starts: a little below the setpoint, so the heating is on and the temperature climbs. */
export const START: RoomState = { temperature: 19.5, heating: true }
export const START_SETPOINT = 21

/**
 * The room `seconds` later at `setpoint`. The heating switches with hysteresis, as a thermostat does, so it does not
 * flicker around the setpoint; the temperature rises or falls at a fixed rate within `COLDEST` and `WARMEST`.
 */
export const stepRoom = (state: RoomState, setpoint: number, seconds: number): RoomState => {
  const heating =
    state.temperature < setpoint - HYSTERESIS ? true : state.temperature > setpoint + HYSTERESIS ? false : state.heating
  const moved = heating
    ? Math.min(WARMEST, state.temperature + HEATING_RATE * seconds)
    : Math.max(COLDEST, state.temperature - COOLING_RATE * seconds)
  // To the mK, not the shown hundredth: rounding each 1 s step to 0.01 K would turn 0.005 K into 0.01 K.
  return { temperature: Math.round(moved * 1000) / 1000, heating }
}

/** The five objects, as `discover` finds them. */
export const ROOM_OBJECTS = {
  temperature: { objectType: "analog-input", instance: 1, name: "Room temperature" },
  setpoint: { objectType: "analog-value", instance: 1, name: "Temperature setpoint" },
  heating: { objectType: "binary-input", instance: 1, name: "Heating" },
  power: { objectType: "analog-input", instance: 2, name: "Heating power" },
  energy: { objectType: "analog-input", instance: 3, name: "Heating energy" }
} as const

/** BACnetEngineeringUnits degrees-Celsius, kilowatts and kilowatt-hours. */
const DEGREES_CELSIUS = 62
const KILOWATTS = 48
const KILOWATT_HOURS = 19

/**
 * The simulated room device, at `START`; `readPropertyOnly` makes it an older device (Simulator.ts). `name` is its
 * object name, which discovery drafts its id from (`simulate sc` names its room apart from this one).
 */
export const makeRoomDevice = (instance: number, readPropertyOnly = false, name = "Demo room"): SimulatedDevice =>
  makeSimulatedDevice({
    instance,
    name,
    readPropertyOnly,
    objects: [
      {
        ...ROOM_OBJECTS.temperature,
        presentValue: { type: "real", value: START.temperature },
        units: DEGREES_CELSIUS
      },
      { ...ROOM_OBJECTS.setpoint, presentValue: { type: "real", value: START_SETPOINT }, units: DEGREES_CELSIUS },
      { ...ROOM_OBJECTS.heating, presentValue: { type: "enumerated", value: START.heating ? 1 : 0 } },
      {
        ...ROOM_OBJECTS.power,
        presentValue: { type: "real", value: START.heating ? HEATING_POWER_KW : 0 },
        units: KILOWATTS
      },
      { ...ROOM_OBJECTS.energy, presentValue: { type: "real", value: START_ENERGY_KWH }, units: KILOWATT_HOURS }
    ]
  })

/** The setpoint the device holds now: what was last written, or the start. */
export const roomSetpoint = (device: SimulatedDevice): number => {
  const key = `${ObjectType[ROOM_OBJECTS.setpoint.objectType]}:${ROOM_OBJECTS.setpoint.instance}`
  const [value] = device.objects.get(key)?.get(PropertyId["present-value"]) ?? []
  return value?.type === "real" ? value.value : START_SETPOINT
}

/**
 * Put `state` and the energy counter into the device's objects (subscribers hear of each change), the counter to the
 * Wh, as a meter's register shows it.
 */
export const showRoom = (device: SimulatedDevice, state: RoomState, energyKWh: number) => {
  setPresentValue(device, ROOM_OBJECTS.temperature, { type: "real", value: Math.round(state.temperature * 100) / 100 })
  setPresentValue(device, ROOM_OBJECTS.heating, { type: "enumerated", value: state.heating ? 1 : 0 })
  setPresentValue(device, ROOM_OBJECTS.power, { type: "real", value: state.heating ? HEATING_POWER_KW : 0 })
  setPresentValue(device, ROOM_OBJECTS.energy, { type: "real", value: Math.round(energyKWh * 1000) / 1000 })
}

/** Write lines printed at once: a device that runs for days does not fill its log with what a client writes. */
const MAX_WRITE_LINES = 5

/** The first few of `lines`, and how many more there are, with `unlisted` that have no line. */
export const fewLines = (lines: ReadonlyArray<string>, unlisted = 0): ReadonlyArray<string> => {
  const more = Math.max(0, lines.length - MAX_WRITE_LINES) + unlisted
  return more === 0 ? lines : [...lines.slice(0, MAX_WRITE_LINES), `… and ${more} more writes in the same moment`]
}

/** BACnetEngineeringUnits the simulated devices use, as a line shows them. */
const UNIT_SIGNS = new Map([
  [DEGREES_CELSIUS, " °C"],
  [KILOWATTS, " kW"],
  [KILOWATT_HOURS, " kWh"],
  [98, " %"],
  [71, " h"]
])

const writtenText = (value: BacnetValue, units: number | undefined) =>
  value.type === "real"
    ? `${Math.round(value.value * 100) / 100}${units === undefined ? "" : (UNIT_SIGNS.get(units) ?? "")}`
    : value.type === "enumerated" || value.type === "unsigned" || value.type === "boolean"
      ? String(value.value)
      : value.type

/** The objects a write may name. */
type NamedObjects = ReadonlyArray<Pick<SimulatedObjectConfig, "objectType" | "instance" | "name" | "units">>

const WRITABLE_ROOM_OBJECTS: NamedObjects = [{ ...ROOM_OBJECTS.setpoint, units: DEGREES_CELSIUS }]

/** A line for each write the device took since the last call, which it then forgets (it runs for days). */
export const takeWrites = (
  device: SimulatedDevice,
  objects: NamedObjects = WRITABLE_ROOM_OBJECTS
): ReadonlyArray<string> =>
  device.writes.splice(0).map((write) => {
    const object = objects.find(
      (each) => ObjectType[each.objectType] === write.object.objectType && each.instance === write.object.instance
    )
    const name = object?.name ?? `object ${write.object.objectType}:${write.object.instance}`
    return `write: ${name} set to ${writtenText(write.value, object?.units)}${write.priority === undefined ? "" : ` (priority ${write.priority})`}`
  })

/** The simulated device could not start: its port is taken, or the address is not this machine's. */
export class SimulateError extends Schema.TaggedError<SimulateError>()("SimulateError", {
  message: Schema.String
}) {}

export interface SimulateOptions {
  /** The device instance (0 to 4,194,302). */
  readonly instance: number
  /** The address to bind; `0.0.0.0` (every interface) to be found by broadcast. */
  readonly listen: string
  /** The UDP port; 47808 to be found by a broadcast Who-Is. */
  readonly port: number
  /** Answer like an older device: ReadProperty only, no ReadPropertyMultiple or SubscribeCOV. */
  readonly readPropertyOnly?: boolean
  /**
   * Answer as a device behind a BACnet router does: on this network at this MAC address (as config's `mac` writes
   * it), with this machine as the router. It then answers only what is addressed there, and Who-Is to every network.
   */
  readonly behindRouter?: { readonly network: number; readonly mac: string }
  /** Also be a BBMD that takes foreign devices: Register-Foreign-Device is accepted and their broadcasts answered. */
  readonly bbmd?: boolean
  /** What the device is: the demo room (the default), or a heat pump plant's controller (SimulateHeatPump.ts). */
  readonly plant?: "room" | "heat-pump"
}

/** A network of this machine as the banner names it. */
export interface BannerNetwork {
  readonly name: string
  readonly address: string
  readonly kind?: LanKind
}

/** A network as a line of the banner: a link-local one named for what it is, a cable with no DHCP server on it. */
const networkLine = (lan: BannerNetwork) =>
  `  ${lan.address} (${lan.name}${lan.kind === "link-local" ? ", a direct cable: no DHCP" : ""})`

/**
 * What the device prints on start: what it is, where (this machine's networks, wired first, as `lanInterfaces` orders
 * them), and how to find it from another machine.
 */
export const startBanner = (options: SimulateOptions, lans: ReadonlyArray<BannerNetwork>): ReadonlyArray<string> => {
  const portSuffix = options.port === 47_808 ? "" : `:${options.port}`
  const [first] = lans
  const everyInterface = options.listen === "0.0.0.0"
  const here = everyInterface ? first?.address : options.listen
  const loopback = options.listen.startsWith("127.")
  const objects =
    options.plant === "heat-pump"
      ? [
          `Simulated BACnet/IP device ${options.instance} "${HEAT_PUMP_DEVICE_NAME}" on UDP ${options.listen}:${options.port}`
        ]
      : [
          `Simulated BACnet/IP device ${options.instance} "Demo room" on UDP ${options.listen}:${options.port}, 5 objects:`,
          `  analog-input 1   Room temperature       °C, moves towards the setpoint`,
          `  analog-value 1   Temperature setpoint   °C, writable, ${SETPOINT_PROGRAM.join(", ")} in turn every ${SETPOINT_PERIOD_MS / 60_000} min (a write holds ${WRITTEN_HOLD_MS / 60_000})`,
          `  binary-input 1   Heating                on while the room is below the setpoint, switches every few minutes`,
          `  analog-input 2   Heating power          kW, ${HEATING_POWER_KW} while the heating runs`,
          `  analog-input 3   Heating energy         kWh, a meter's counter`
        ]
  return [
    ...objects,
    ...(options.readPropertyOnly === true
      ? [`It answers like an older device: ReadProperty and WriteProperty only (no ReadPropertyMultiple, no COV)`]
      : []),
    ...(options.behindRouter === undefined
      ? []
      : [
          `It answers as a device behind a BACnet router: network ${options.behindRouter.network}, mac ${options.behindRouter.mac}, with this machine as the router. discover finds it and writes "network" and "mac" beside the address`
        ]),
    ...(options.bbmd === true
      ? [
          `It is also a BBMD that takes foreign devices: from a subnet whose broadcast does not arrive here, discover --bbmd ${here ?? "<this machine's address>"}${portSuffix}`
        ]
      : []),
    ...(everyInterface && lans.length > 0
      ? [`This machine on ${lans.length === 1 ? "its network" : "its networks"}:`, ...lans.map(networkLine)]
      : []),
    loopback ? `Find it from this machine (a loopback address is not on the network):` : FIND_IT,
    // A broadcast reaches a socket on every interface and port 47808 only (on Linux, one bound to an address gets none).
    everyInterface && options.port === 47_808
      ? `  npx ot-gateway discover${here === undefined ? "" : `     (it asks every network; or discover --address ${here} where broadcasts do not arrive)`}`
      : `  npx ot-gateway discover --address ${here ?? "<this machine's address>"}${portSuffix}     (${
          options.port === 47_808
            ? "it listens on one address, where a broadcast Who-Is does not arrive"
            : "a broadcast Who-Is goes to 47808 only"
        })`,
    `Writes are printed here. Stop with Ctrl+C.`
  ]
}

const FIND_IT = "Find it from another machine on this network:"

/** A port to suggest when `port` is taken: not 47809, which the demo's simulated heat pump holds. */
export const otherPort = (port: number) => (port === 47_810 ? 47_811 : 47_810)

/** How often the room is updated. */
const TICK = "1 second"
/** The longest step taken at once, so a Pi that was suspended does not jump the room to its limits. */
const MAX_STEP_SECONDS = 10

/** What the room needs of a simulated device, whichever protocol serves it (BACnet here, Modbus in SimulateModbus.ts). */
export interface RoomDevice {
  /** The setpoint the device holds now: what was last written, or the schedule's. */
  readonly setpoint: () => number
  /** Put the schedule's setpoint into the device. */
  readonly setSetpoint: (setpoint: number) => void
  /** Put the room and the energy counter into the device. */
  readonly show: (state: RoomState, energyKWh: number) => void
  /** Whether a client wrote the setpoint since the last call, and a line for each write it took (or refused). */
  readonly takeWrites: () => {
    readonly setpointWritten: boolean
    readonly lines: ReadonlyArray<string>
    /** Writes beside `lines` that have no line. */
    readonly unlisted?: number
  }
}

/**
 * Move the room every second until interrupted: the schedule moves the setpoint every `SETPOINT_PERIOD_MS`, a written
 * one holds `WRITTEN_HOLD_MS`, and every write and every switch of the heating is printed.
 */
export const runRoom = Effect.fn("runRoom")(function* (device: RoomDevice) {
  let state = START
  let energy = START_ENERGY_KWH
  let last = yield* monotonicMillis
  let setpointUntil = last + SETPOINT_PERIOD_MS
  return yield* Effect.gen(function* () {
    const now = yield* monotonicMillis
    const seconds = Math.min(MAX_STEP_SECONDS, Math.max(0, (now - last) / 1000))
    last = now
    // A written setpoint holds a while; otherwise the schedule moves on.
    const writes = device.takeWrites()
    if (writes.setpointWritten) setpointUntil = now + WRITTEN_HOLD_MS
    for (const line of fewLines(writes.lines, writes.unlisted)) yield* Console.log(line)
    if (now >= setpointUntil) {
      const setpoint = nextScheduledSetpoint(device.setpoint())
      device.setSetpoint(setpoint)
      setpointUntil = now + SETPOINT_PERIOD_MS
      yield* Console.log(`setpoint ${setpoint} °C (schedule)`)
    }
    const next = stepRoom(state, device.setpoint(), seconds)
    if (next.heating !== state.heating) {
      yield* Console.log(`heating ${next.heating ? "on" : "off"} at ${next.temperature} °C`)
    }
    // The heating drew its power for the step it ran, before it switched.
    energy = stepEnergy(energy, state.heating, seconds)
    state = next
    device.show(state, energy)
  }).pipe(Effect.repeat(Schedule.spaced(TICK)))
})

/** The BACnet device as the room sees it, on BACnet/IP here and on BACnet/SC in SimulateSc.ts. */
export const bacnetRoom = (device: SimulatedDevice): RoomDevice => ({
  setpoint: () => roomSetpoint(device),
  setSetpoint: (setpoint) => setPresentValue(device, ROOM_OBJECTS.setpoint, { type: "real", value: setpoint }),
  show: (state, energyKWh) => showRoom(device, state, energyKWh),
  takeWrites: () => ({
    setpointWritten: device.writes.some(
      (write) =>
        write.object.objectType === ObjectType[ROOM_OBJECTS.setpoint.objectType] &&
        write.object.instance === ROOM_OBJECTS.setpoint.instance
    ),
    lines: takeWrites(device)
  })
})

/**
 * Run the simulated room until interrupted. `network` stands in for Node's UDP in tests.
 */
export const simulateBacnet = Effect.fn("simulateBacnet")(function* (
  options: SimulateOptions,
  network?: Pick<Network, "udp">,
  lans: () => ReadonlyArray<BannerNetwork> = () => lanInterfaces(networkInterfaces())
) {
  const heatPump = options.plant === "heat-pump"
  const device = heatPump
    ? makeSimulatedDevice({
        instance: options.instance,
        name: HEAT_PUMP_DEVICE_NAME,
        readPropertyOnly: options.readPropertyOnly ?? false,
        objects: HEAT_PUMP_OBJECTS
      })
    : makeRoomDevice(options.instance, options.readPropertyOnly)
  const mac = options.behindRouter === undefined ? undefined : parseMac(options.behindRouter.mac)
  if (mac !== undefined && Result.isFailure(mac)) return yield* new SimulateError({ message: `--mac: ${mac.failure}` })
  const stopped = yield* Deferred.make<never, DatagramSocket.DatagramSocketError>()
  const other = otherPort(options.port)
  const socket = yield* network === undefined
    ? NodeDatagramSocket.make({ bind: { address: options.listen, port: options.port } })
    : network.udp({ address: options.listen, port: options.port })
  yield* serveSimulatedDevice(socket, device, stopped, {
    ...(options.behindRouter === undefined || mac === undefined
      ? {}
      : { behindRouter: { network: options.behindRouter.network, address: mac.success } }),
    ...(options.bbmd === true ? { bbmd: {} } : {})
  }).pipe(
    Effect.catchTag("DatagramSocketError", (error) =>
      Effect.fail(
        new SimulateError({
          message:
            error.reason._tag === "DatagramSocketOpenError" && error.reason.kind === "AddressInUse"
              ? `UDP port ${options.port} is in use, probably by an ot-gateway, a demo or a BACnet tool on this machine: stop it, or run on another port with --port ${other} (and discover it with --address <this machine>:${other})`
              : `could not listen on UDP ${options.listen}:${options.port}: ${describeDatagramSocketError(error)}`
        })
      )
    )
  )
  for (const line of startBanner(options, lans())) yield* Console.log(line)
  if (heatPump) {
    yield* Console.log(
      `It is a heat pump plant's controller, ${HEAT_PUMP_DEVICE_NAME}: ${HEAT_PUMP_OBJECTS.length} objects (heat pump, heating buffer tank, floor heating, hot water tank); simulate bacnet --plant heat-pump --mapping <file> writes the mapping a site would hand over`
    )
  }

  yield* (
    heatPump ? runHeatPump(device, () => fewLines(takeWrites(device, HEAT_PUMP_OBJECTS))) : runRoom(bacnetRoom(device))
  ).pipe(
    // A device that no longer answers must not look alive: the command ends, and Docker or systemd sees it.
    Effect.raceFirst(
      Deferred.await(stopped).pipe(
        Effect.catchTag("DatagramSocketError", (error) =>
          Effect.fail(
            new SimulateError({
              message: `the simulated device stopped answering on UDP ${options.listen}:${options.port}: ${describeDatagramSocketError(error)}`
            })
          )
        )
      )
    )
  )
})
