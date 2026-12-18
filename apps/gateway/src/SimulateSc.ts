/**
 * `ot-gateway simulate sc`: a simulated BACnet/SC site on this machine, to try the gateway's BACnet/SC path (ASHRAE
 * 135-2020, Annex AB) from another machine without a building. Two things run in one process:
 *
 * - a hub (ScHubSimulator.ts) on `wss://<listen>:<port>`, TLS 1.3 with mutual authentication: it takes every node
 *   whose operational certificate chains to the demo CA, and forwards between them
 * - the demo room of `simulate bacnet` (Simulate.ts) as a node on that hub (ScServer.ts), device `instance`
 *   "Demo room SC" at the fixed VMAC `ROOM_VMAC`, so its setpoint can be made writable
 *
 * The certificates are the demo ones of ScDemoCertificates.ts, the same in every copy of ot-gateway: they protect
 * nothing and are for the simulator alone. `simulate sc --certs <folder>` writes the demo CA and a gateway
 * certificate into a folder, for `bacnet.sc` on the gateway's machine.
 */
import * as NodeSocketServer from "@effect/platform-node/NodeSocketServer"
import {
  BvlcScSubprotocol,
  dialWebSocket,
  makeScHubConnector,
  parseWebSocketUrl,
  serveScHub,
  serveSimulatedScDevice
} from "@ot-gateway/bacnet"
import { describeSocketServerError } from "@ot-gateway/core"
import { Console, Effect, FileSystem, Path, Result, Schedule } from "effect"
import type * as Scope from "effect/Scope"
import type * as SocketServer from "effect/socket/SocketServer"
import { isIP } from "node:net"
import { networkInterfaces } from "node:os"
import { isAbsolute, relative, resolve, sep } from "node:path"
import { lanInterfaces } from "./Networks.ts"
import {
  DEMO_CA,
  DEMO_GATEWAY_CERT,
  DEMO_GATEWAY_KEY,
  DEMO_HUB_CERT,
  DEMO_HUB_KEY,
  DEMO_ROOM_CERT,
  DEMO_ROOM_KEY
} from "./ScDemoCertificates.ts"
import {
  type BannerNetwork,
  bacnetRoom,
  HEATING_POWER_KW,
  makeRoomDevice,
  runRoom,
  SETPOINT_PERIOD_MS,
  SETPOINT_PROGRAM,
  SimulateError,
  WRITTEN_HOLD_MS
} from "./Simulate.ts"

/** The hub's port: the one the configuration reference's examples use. */
export const SC_PORT = 47_443
/** The room's device instance: not 1001 (`simulate bacnet`) or 1002 (its example of a second room). */
export const SC_INSTANCE = 1003
/** The room's name, so `discover sc` drafts it as `demo-room-sc`, beside the BACnet/IP room's `demo-room`. */
export const SC_ROOM_NAME = "Demo room SC"
/** The room's fixed VMAC (AB.1.5.2: B'0010' in the first octet's low bits), which a writable point needs. */
export const ROOM_VMAC = "02:00:00:00:03:eb"
/** The files `--certs` writes, as `bacnet.sc` names them. */
export const DEMO_FILES = { caFile: "ca.pem", certFile: "gateway.pem", keyFile: "gateway.key" } as const

export interface SimulateScOptions {
  /** The room's device instance (0 to 4,194,302). */
  readonly instance: number
  /** The address the hub listens on; `0.0.0.0` for every interface. */
  readonly listen: string
  /** The hub's TCP port. */
  readonly port: number
}

/** The room's UUID (AB.1.5.3): the same for every start of a room with this instance. */
export const roomUuid = (instance: number): Uint8Array => {
  const uuid = new Uint8Array(16).fill(0x5d)
  new DataView(uuid.buffer).setUint32(12, instance)
  return uuid
}

const vmacBytes = (text: string) => Uint8Array.from(text.split(":"), (octet) => Number.parseInt(octet, 16))

/** The `bacnet.sc` block for a gateway that joins the hub at `host:port` with the files `--certs` wrote in `folder`. */
export const scBlock = (host: string, port: number, folder: string) => ({
  primaryHubUri: `wss://${isIP(host) === 6 ? `[${host}]` : host}:${port}`,
  caFile: `${folder}/${DEMO_FILES.caFile}`,
  certFile: `${folder}/${DEMO_FILES.certFile}`,
  keyFile: `${folder}/${DEMO_FILES.keyFile}`
})

const isInside = (path: string) => path !== "" && !path.startsWith("..") && !isAbsolute(path)

/**
 * `folder` as `bacnet.sc` names it, from the config's folder: from `config/` when it is inside the `config/` of `cwd`
 * (the layout `init` writes, which Compose mounts), else from `cwd`, where a config of its own would be.
 */
export const configRelative = (folder: string, cwd: string): string => {
  const absolute = resolve(cwd, folder)
  const fromConfig = relative(resolve(cwd, "config"), absolute)
  if (isInside(fromConfig)) return fromConfig.split(sep).join("/")
  const fromCwd = relative(cwd, absolute)
  return isInside(fromCwd) ? fromCwd.split(sep).join("/") : absolute
}

/** The demo files `--certs` writes, by name: the CA and the gateway's certificate and key. */
export const demoGatewayFiles: ReadonlyArray<readonly [string, string]> = [
  [DEMO_FILES.caFile, DEMO_CA],
  [DEMO_FILES.certFile, DEMO_GATEWAY_CERT],
  [DEMO_FILES.keyFile, DEMO_GATEWAY_KEY]
]

const failed = (message: string) => new SimulateError({ message })

/**
 * Write the demo CA and the gateway's demo certificate and key into `folder` (made when missing), for `bacnet.sc` on
 * the gateway's machine. A file already there with other content is left alone and named, unless `force`: it may be
 * a site's own certificate. Returns the paths written.
 */
export const writeDemoCertificates = Effect.fn("writeDemoCertificates")(function* (folder: string, force: boolean) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  yield* fs
    .makeDirectory(folder, { recursive: true })
    .pipe(Effect.mapError((error) => failed(`--certs: could not make ${folder}: ${error.message}`)))
  const targets = demoGatewayFiles.map(([name, text]) => [path.join(folder, name), text] as const)
  for (const [file, text] of targets) {
    const existing = yield* fs.readFileString(file).pipe(Effect.option)
    if (existing._tag === "Some" && existing.value !== text && !force) {
      return yield* failed(
        `--certs: ${file} is already there and is not the demo's: it may be a site's own. Use another folder, or --force to replace it`
      )
    }
  }
  for (const [file, text] of targets) {
    // The key is readable by its owner only, as a site's key would be, though the demo's protects nothing.
    yield* fs
      .writeFileString(file, text, file.endsWith(".key") ? { mode: 0o600 } : {})
      .pipe(Effect.mapError((error) => failed(`--certs: could not write ${file}: ${error.message}`)))
  }
  return targets.map(([file]) => file)
})

/** What the site prints on start: the hub, the room, and how a gateway on another machine joins it. */
export const scStartBanner = (
  options: SimulateScOptions,
  lans: ReadonlyArray<BannerNetwork>
): ReadonlyArray<string> => {
  const everyInterface = options.listen === "0.0.0.0"
  const here = everyInterface ? (lans[0]?.address ?? "<this machine's address>") : options.listen
  const block = JSON.stringify({ bacnet: { sc: scBlock(here, options.port, "sc") } }, undefined, 2)
  return [
    `Simulated BACnet/SC hub on wss://${options.listen}:${options.port} (TLS 1.3, the demo CA's certificates only)`,
    `Simulated device ${options.instance} "${SC_ROOM_NAME}" on it at VMAC ${ROOM_VMAC}, 5 objects:`,
    `  analog-input 1   Room temperature       °C, moves towards the setpoint`,
    `  analog-value 1   Temperature setpoint   °C, writable, ${SETPOINT_PROGRAM.join(", ")} in turn every ${SETPOINT_PERIOD_MS / 60_000} min (a write holds ${WRITTEN_HOLD_MS / 60_000})`,
    `  binary-input 1   Heating                on while the room is below the setpoint, switches every few minutes`,
    `  analog-input 2   Heating power          kW, ${HEATING_POWER_KW} while the heating runs`,
    `  analog-input 3   Heating energy         kWh, a meter's counter`,
    ...(everyInterface && lans.length > 0
      ? [
          `This machine on ${lans.length === 1 ? "its network" : "its networks"}:`,
          ...lans.map((lan) => `  ${lan.address} (${lan.name})`)
        ]
      : []),
    `Join it from the gateway's machine, in the gateway's folder:`,
    `  npx ot-gateway simulate sc --certs config/sc     (the demo CA and a gateway certificate, the same in every copy)`,
    `  then in config/ot-gateway.json (paths from the config's folder):`,
    ...block.split("\n").map((line) => `    ${line}`),
    `  npx ot-gateway discover sc`,
    `The demo certificates protect nothing: never use them on a site. Writes are printed here. Stop with Ctrl+C.`
  ]
}

/** Why the hub could not listen, in words that say what to do. */
export const scListenFailure = (options: SimulateScOptions, error: SocketServer.SocketServerError): string => {
  const errno: unknown = Reflect.get(Object(error.reason.cause), "code")
  if (errno === "EADDRINUSE") {
    return `TCP port ${options.port} is in use, probably by another simulate sc or a hub on this machine: stop it, or run on another port with --port ${options.port + 1} (and join wss://<this machine>:${options.port + 1})`
  }
  if (errno === "EADDRNOTAVAIL") {
    return `${options.listen} is not an address of this machine: leave out --listen to listen on every interface`
  }
  return `could not listen on TCP ${options.listen}:${options.port}: ${describeSocketServerError(error)}`
}

/** Listen for TLS connections; a test passes its own. */
export type ListenTls = (
  options: Parameters<typeof NodeSocketServer.makeTls>[0]
) => Effect.Effect<SocketServer.SocketServer["Service"], SocketServer.SocketServerError, Scope.Scope>

/** Run the simulated hub and the room on it until interrupted; `onListening` hears the port the hub took. */
export const simulateSc = Effect.fn("simulateSc")(function* (
  options: SimulateScOptions,
  lans: () => ReadonlyArray<BannerNetwork> = () => lanInterfaces(networkInterfaces()),
  listenTls: ListenTls = NodeSocketServer.makeTls,
  onListening: (port: number) => Effect.Effect<void> = () => Effect.void
) {
  const server = yield* listenTls({
    host: options.listen,
    port: options.port,
    cert: DEMO_HUB_CERT,
    key: DEMO_HUB_KEY,
    ca: DEMO_CA,
    // AB.7.4: both ends prove themselves; a node without a certificate of the demo CA is refused in the handshake.
    requestCert: true,
    rejectUnauthorized: true,
    minVersion: "TLSv1.3"
  }).pipe(
    Effect.catchTag("SocketServerError", (error) =>
      Effect.fail(new SimulateError({ message: scListenFailure(options, error) }))
    )
  )
  const port = server.address._tag === "UnixPathAddress" ? options.port : server.address.port
  // Once Node's server listens, its `run` never fails (an error ends that connection only): a failure is a defect.
  yield* Effect.orDie(serveScHub(server)).pipe(Effect.forkScoped)

  // The room dials its own hub, on loopback when the hub listens everywhere.
  const url = parseWebSocketUrl(`wss://${options.listen === "0.0.0.0" ? "127.0.0.1" : options.listen}:${port}`)
  if (Result.isFailure(url)) return yield* new SimulateError({ message: `--listen: ${url.failure}` })
  const connector = yield* makeScHubConnector({
    dial: () =>
      dialWebSocket(
        url.success,
        { cert: DEMO_ROOM_CERT, key: DEMO_ROOM_KEY, ca: DEMO_CA },
        {
          protocols: [BvlcScSubprotocol.Hub],
          maxMessageBytes: 1600,
          handshakeTimeout: "10 seconds",
          openTimeout: "10 seconds"
        }
      ),
    hasFailover: false,
    uuid: roomUuid(options.instance),
    vmac: vmacBytes(ROOM_VMAC),
    maxBvlcLength: 1600,
    maxNpduLength: 1497,
    connectWaitTimeout: "10 seconds",
    disconnectWaitTimeout: "5 seconds",
    heartbeatTimeout: "60 seconds",
    minimumReconnect: "1 second",
    maximumReconnect: "10 seconds",
    metrics: false
  }).pipe(Effect.mapError((error) => new SimulateError({ message: error.message })))
  const device = makeRoomDevice(options.instance, false, SC_ROOM_NAME)
  yield* serveSimulatedScDevice(connector, device)

  // The banner once the room is on its hub, so what it says is true when it shows.
  const status = yield* connector.status.pipe(
    Effect.repeat({ until: (now) => now._tag !== "Connecting", schedule: Schedule.spaced("100 millis") }),
    Effect.timeoutOrElse({ duration: "30 seconds", orElse: () => connector.status })
  )
  if (status._tag !== "Connected") {
    return yield* new SimulateError({
      message: `the simulated room could not join its own hub on ${url.success.hostHeader}: ${status._tag === "Disconnected" ? status.lastFailure : status._tag}`
    })
  }
  yield* onListening(port)
  for (const line of scStartBanner({ ...options, port }, lans())) yield* Console.log(line)
  return yield* runRoom(bacnetRoom(device))
})
