/**
 * `ot-gateway init`: a few questions, then a config that `check` accepts. A person answers the folder, the broker,
 * the site and the building, and adds devices next with `discover`, which runs `discoverInteractively` below: the
 * protocol (BACnet/IP, or a Modbus TCP scan; one device by its address when a broadcast finds nothing), then the points
 * to keep, read-only at the default interval. Scripts give init its devices as flags: a points list,
 * the simulated device, or `--devices discover` (drafted read-only).
 *
 * The answers become the config in `initConfig`, a pure function, and the result is decoded with the gateway's
 * own schema before anything is written, so `init` never leaves a config that `run` refuses. An existing file
 * is only replaced after a yes.
 */
import { defaultTopicPrefix, GatewayConfig, parseConfig, resolveTopicPrefix, Slug } from "@ot-gateway/core"
import { parseBrokerUrl } from "@ot-gateway/mqtt"
import { unitLabel } from "@ot-gateway/api"
import * as NodeSocket from "@effect/platform-node/NodeSocket"
import { Console, Effect, FileSystem, Option, Result, Schema, type Terminal } from "effect"
import { Prompt } from "effect/cli"
import { networkInterfaces } from "node:os"
import { parseEnv } from "node:util"
import { basename, dirname, join, relative, resolve } from "node:path"
import { redactGivenUrl } from "./Support.ts"
import {
  broadcastToSave,
  type DiscoverOptions,
  type Discovered,
  discoverFound,
  type draftDevices,
  type draftScDevices,
  printable
} from "./Discover.ts"
import { parseDeviceAddress } from "@ot-gateway/bacnet"
import {
  composeFolderOf,
  folderConfigName,
  folderConfigPath,
  type FolderFiles,
  isComposeConfig,
  moveIntoConfigFolder
} from "./Folder.ts"
import { type LanInterface, lanInterfaces } from "./Networks.ts"
import { devicesFromFile } from "./Import.ts"
import { DEFAULT_PASSWORD_ENV } from "./Broker.ts"
import { envFileName } from "./EnvFile.ts"
import { shellArgument, ThroughMcp } from "./Output.ts"
import { ownFilesOnly } from "./SafeFile.ts"
import { brokerMove } from "./ConfigEditor.ts"
import { makeConfigStore } from "./ConfigStore.ts"
import { readEnvFile, withEnvFileLock, writeEnvFile, writeEnvVariable } from "./Secret.ts"
import { invocation } from "./Invocation.ts"
import { writeAtomically } from "./TempFile.ts"
import { textInput } from "./TextInput.ts"
import { CurrentUi, plainUi, spinning, type Ui } from "./Ui.ts"
import { picker } from "./Picker.ts"
import {
  foundUnits,
  formatScan,
  MODBUS_PORT,
  modbusDraftPointsList,
  modbusRangeHint,
  parseRange,
  scanModbus
} from "./ModbusDiscover.ts"
import { devicesFromPointsList, type PointsListDevice, PointsListIssue } from "./PointsList.ts"
import { describeTagging, tagDevices } from "./AutoTag.ts"
import { libraryProfiles } from "./Profile.ts"
import { plural } from "./Words.ts"

/**
 * A simulated device with two points, to see values flow before any real device is connected. Read and sent as
 * discover drafts measurements: every 10 s, and once a minute as the minute's aggregate.
 */
export const simulatedDevice = {
  protocol: "simulator",
  id: "sim-1",
  pollIntervalMs: 10_000,
  points: [
    {
      id: "flow-temp",
      name: "Simulated flow temperature",
      unit: "unit:DEG_C",
      publish: { mode: "aggregate", intervalMs: 60_000 },
      waveform: "sine",
      min: 30,
      max: 38,
      periodSeconds: 60
    },
    {
      id: "power",
      name: "Simulated power",
      unit: "unit:KiloW",
      publish: { mode: "aggregate", intervalMs: 60_000 },
      waveform: "ramp",
      min: 0,
      max: 8,
      periodSeconds: 30
    }
  ]
} as const

/** A device as discovery drafts it, every point read-only. */
export type DraftedDevice = ReturnType<typeof draftDevices>[number]

type DraftedPoint = DraftedDevice["points"][number]

/** A BACnet/SC device as `discover sc` drafts it, every point read-only. */
export type DraftedScDevice = ReturnType<typeof draftScDevices>[number]

export type InitDevice = typeof simulatedDevice | DraftedDevice | DraftedScDevice | PointsListDevice

export type DeviceSource = "simulated" | "discover" | "list" | "none"

export interface InitAnswers {
  readonly site: string
  readonly building: string
  readonly brokerUrl: string
  /** With it, the password comes from the env variable `passwordEnv`, never from the file. */
  readonly login?: { readonly username: string; readonly passwordEnv: string } | undefined
  readonly broadcastAddress?: string | undefined
}

/**
 * Answers given on the command line, for scripts and AI agents: each one skips its question, and with `yes` the
 * questions left take their defaults, so init asks nothing at all.
 */
export interface InitFlags {
  readonly site?: string | undefined
  readonly building?: string | undefined
  readonly broker?: string | undefined
  readonly username?: string | undefined
  readonly passwordEnv?: string | undefined
  readonly devices?: DeviceSource | undefined
  /** A points list; implies `devices: "list"`. */
  readonly points?: string | undefined
  readonly broadcast?: string | undefined
  /** Take the defaults for every question not answered by a flag. */
  readonly yes?: boolean | undefined
  /** Replace an existing config without asking. */
  readonly force?: boolean | undefined
  /** Work out the config, but write nothing. */
  readonly dryRun?: boolean | undefined
  /** `false` leaves the history out of the config (`--no-history`). */
  readonly history?: boolean | undefined
  /** The status page's port, when 8080 is taken (`--status-port`). */
  readonly statusPort?: number | undefined
}

/**
 * A flag's value that its question would not accept, a config in the way without `--force`, or a points list with
 * mistakes, whose `issues` are those mistakes one by one, as `import --json` gives them.
 */
export class InitError extends Schema.TaggedError<InitError>()("InitError", {
  message: Schema.String,
  issues: Schema.optionalKey(Schema.Array(PointsListIssue))
}) {}

/**
 * The config for the answers and devices, in the file's own shape. The outbox and the history are files next to
 * the config (LoadConfig.ts resolves them there; the container image, in its data volume). The history is on
 * unless `history` is `false`, so the status page has charts from the first run.
 */
export const initConfig = (
  answers: InitAnswers,
  devices: ReadonlyArray<InitDevice>,
  options: { readonly history?: boolean | undefined; readonly statusPort?: number | undefined } = {}
) => ({
  site: answers.site,
  building: answers.building,
  mqtt: {
    url: answers.brokerUrl,
    clientId: `ot-gateway-${answers.site}-${answers.building}`,
    ...(answers.login === undefined ? {} : { username: answers.login.username, passwordEnv: answers.login.passwordEnv })
  },
  buffer: { path: "./ot-gateway-buffer.sqlite" },
  ...(options.history === false ? {} : { history: { path: "./ot-gateway-history.sqlite" } }),
  status: options.statusPort === undefined ? {} : { port: options.statusPort },
  ...(answers.broadcastAddress === undefined ? {} : { bacnet: { broadcastAddress: answers.broadcastAddress } }),
  devices
})

export { type LanInterface, lanInterfaces } from "./Networks.ts"

const slugMessage = "lowercase letters, digits, - and _, starting with a letter or digit (site-1, not Site 1)"

const validSlug = (value: string) => (Schema.is(Slug)(value) ? Effect.succeed(value) : Effect.fail(slugMessage))

const validBrokerUrl = (value: string) =>
  parseBrokerUrl(value).pipe(
    Effect.as(value),
    Effect.catchTag("MqttSettingsError", (error) => Effect.fail(error.message))
  )

const validEnvName = (value: string) =>
  /^[A-Z_][A-Z0-9_]*$/.test(value) ? Effect.succeed(value) : Effect.fail("upper case, digits and _")

/**
 * One answer: the flag's value when given (checked as the question would check it), the default with `--yes`,
 * otherwise the question.
 */
const answer = <A extends string>(
  flag: string,
  given: A | undefined,
  yes: boolean,
  fallback: A,
  ask: Effect.Effect<A, Terminal.QuitError, Prompt.Environment>,
  validate: (value: string) => Effect.Effect<string, string> = Effect.succeed
) => {
  if (given !== undefined) {
    return validate(given).pipe(
      Effect.as(given),
      Effect.mapError((issue) => new InitError({ message: `--${flag} ${redactGivenUrl(given)}: ${issue}` }))
    )
  }
  return yes ? Effect.succeed(fallback) : ask
}

/**
 * A name that is a topic segment: `fallback` with `--yes` (what scripts have always got, so their topics stay), and
 * `suggested` as the question's default, so a person can press Enter through init.
 */
const slug = (
  flag: string,
  given: string | undefined,
  yes: boolean,
  message: string,
  fallback: string,
  suggested = fallback
) => answer(flag, given, yes, fallback, textInput({ message, placeholder: suggested, validate: validSlug }), validSlug)

/** Whether a broker answers on localhost:1883, so the broker question can say so; at most a second. */
export const localBrokerAnswers = NodeSocket.makeNet({ host: "localhost", port: 1883, openTimeout: "1 second" }).pipe(
  Effect.flatMap((socket) => socket.reader),
  Effect.scoped,
  Effect.as(true),
  Effect.catchTag("SocketError", () => Effect.succeed(false)),
  Effect.timeoutOrElse({ duration: "1 second", orElse: () => Effect.succeed(false) })
)

/** The note before the broker question: whether something answers on localhost:1883 says if the default is a good one. */
export const brokerNote = (localAnswers: boolean) =>
  localAnswers
    ? "an MQTT broker answers on localhost:1883"
    : "nothing answers on localhost:1883 yet; mqtts:// for a broker with TLS"

const brokerUrl = Effect.fn("brokerUrl")(function* (flags: InitFlags, localBroker: Effect.Effect<boolean>) {
  const asks = flags.broker === undefined && flags.yes !== true
  return yield* answer(
    "broker",
    flags.broker,
    flags.yes === true,
    "mqtt://localhost:1883",
    Console.error(brokerNote(asks && (yield* localBroker))).pipe(
      Effect.andThen(
        textInput({
          message: "Which MQTT broker should it publish to?",
          placeholder: "mqtt://localhost:1883",
          validate: validBrokerUrl
        })
      )
    ),
    validBrokerUrl
  )
})

/** The username, asked after a yes to whether the broker needs a login; empty for none. */
const askUsername = Effect.gen(function* () {
  const needs = yield* Prompt.Confirm({ message: "Does the broker need a username and password?", initial: false })
  return needs ? yield* Prompt.String({ message: "Broker username?", validate: validUsername }) : ""
})

const validUsername = (value: string) =>
  value.trim() === "" ? Effect.fail("the username the broker expects") : Effect.succeed(value)

/**
 * Whether the env file next to `path` holds the password `config` names for another broker than `config`'s: the
 * config there now names another one, or (`unknown`) there is no config that says which.
 */
const keptPassword = Effect.fnUntraced(function* (path: string, config: GatewayConfig) {
  const variable = config.mqtt.passwordEnv
  if (variable === undefined) return "none" as const
  const fs = ownFilesOnly(yield* FileSystem.FileSystem)
  const kept = yield* fs.readFileString(join(dirname(path), envFileName)).pipe(Effect.orElseSucceed(() => ""))
  if ((parseEnv(kept)[variable] ?? "") === "") return "none" as const
  const now = yield* fs.readFileString(path).pipe(Effect.flatMap(parseConfig), Effect.option)
  if (Option.isNone(now)) return "unknown" as const
  return brokerMove(config.mqtt, now.value.mqtt) === undefined ? ("none" as const) : ("moved" as const)
})

const failed = (error: { readonly message: string }) => new InitError({ message: error.message })

/** Fails when the file at `path` is no gateway config: `init` leaves such a file alone, whatever its name. */
const replaceable = Effect.fnUntraced(function* (path: string) {
  const store = yield* makeConfigStore(path)
  const now = yield* store.read.pipe(Effect.mapError(failed))
  if (Result.isFailure(yield* store.check(now.text))) {
    return yield* new InitError({
      message: `${path} is not a gateway config this release reads, so init does not replace it: move it away first (mv ${shellArgument(path)} ${shellArgument(`${path}.old`)})`
    })
  }
  return { store, now }
})

/**
 * Replaces the config at `path` with `text` as every other edit does: under the config's lock, with the one before as
 * `.bak`.
 */
const replaceConfig = Effect.fnUntraced(function* (path: string, text: string) {
  const { store, now } = yield* replaceable(path)
  if (now.text !== text) yield* store.save(text, now.etag).pipe(Effect.mapError(failed))
})

/** Puts `before` back into the env file `file`, unless someone changed it since it read `emptied`. */
const putBack = (file: string, before: string, emptied: string | undefined) =>
  withEnvFileLock(
    file,
    Effect.gen(function* () {
      if ((yield* readEnvFile(file)) === emptied) yield* writeEnvFile(file, before)
    })
  )

const login = Effect.fn("login")(function* (flags: InitFlags) {
  const yes = flags.yes === true
  const username = yield* answer("username", flags.username, yes || flags.passwordEnv !== undefined, "", askUsername)
  if (username === "") {
    if (flags.passwordEnv !== undefined) return yield* new InitError({ message: "--password-env needs --username" })
    return undefined
  }
  if (flags.passwordEnv !== undefined && flags.passwordEnv !== DEFAULT_PASSWORD_ENV && (yield* ThroughMcp)) {
    return yield* new InitError({
      message: `an agent does not choose the variable the broker password is read from (${flags.passwordEnv}): leave passwordEnv out for ${DEFAULT_PASSWORD_ENV}, or the person runs init in a terminal`
    })
  }
  const passwordEnv = yield* answer(
    "password-env",
    flags.passwordEnv,
    yes || flags.username !== undefined,
    "MQTT_PASSWORD",
    Console.error("the password stays out of ot-gateway.json: it goes in ot-gateway.env, under this variable").pipe(
      Effect.andThen(
        textInput({
          message: "Which variable holds the password?",
          placeholder: "MQTT_PASSWORD",
          validate: validEnvName
        })
      )
    ),
    validEnvName
  )
  return { username, passwordEnv }
})

/**
 * Where Who-Is goes: the flag's address, the only LAN's broadcast address, or the one picked from several (the
 * first with `--yes`, said on stderr).
 */
export const broadcastAddress = (
  lans: ReadonlyArray<Pick<LanInterface, "name" | "address" | "broadcast">>,
  flags: InitFlags
) => {
  const [only] = lans
  if (flags.broadcast !== undefined) return Effect.succeed(flags.broadcast)
  if (lans.length <= 1) return Effect.succeed(only?.broadcast ?? "255.255.255.255")
  if (flags.yes === true && only !== undefined) {
    return Console.error(`  Who-Is on ${only.name} (${only.broadcast}); --broadcast picks another network`).pipe(
      Effect.as(only.broadcast)
    )
  }
  return Prompt.Select({
    message: "Which network are the BACnet devices on?",
    choices: lans.map((lan) => ({ title: `${lan.name} ${lan.address}`, value: lan.broadcast }))
  })
}

const retry = (message: string) =>
  Console.error(`  ${message}`).pipe(Effect.andThen(Effect.suspend(() => devicesFromList)))

/**
 * The devices of a points list, each point the list gives no brick or haystack tagged from its own words
 * (AutoTag.ts), said on stderr with how many points that was.
 */
const taggedDevicesFromFile = (path: string) =>
  devicesFromFile(path).pipe(
    Effect.map((devices) => tagDevices(devices)),
    Effect.tap((tagging) => {
      const tags = describeTagging(tagging)
      const read = `  ${plural(tagging.devices.length, "device")} from ${path}, none writable`
      return Console.error(tags === undefined ? read : `${read}\n  ${tags}`)
    }),
    Effect.map((tagging) => tagging.devices)
  )

/** Asks for a points list until one reads without a mistake; each mistake is shown with its line. */
const devicesFromList: Effect.Effect<
  ReadonlyArray<PointsListDevice>,
  Terminal.QuitError,
  Prompt.Environment
> = Effect.gen(function* () {
  const path = yield* textInput({ message: "Points list (CSV, see docs/first-building.md)", placeholder: "points.csv" })
  return yield* taggedDevicesFromFile(path).pipe(
    Effect.catchTags({
      PointsListError: (error) => retry(error.message),
      ProfileError: (error) => retry(error.message),
      PlatformError: (error) => retry(error.message)
    })
  )
})

/** A points list's failure under the flag that named it; several mistakes start on a line of their own. */
const pointsFlagMessage = (path: string, message: string) =>
  `--points ${path}:${message.includes("\n") ? "\n" : " "}${message}`

/** The devices of the points list a flag named: a mistake ends init, there being nobody to ask again. */
const devicesFromFlag = (path: string) =>
  taggedDevicesFromFile(path).pipe(
    Effect.catchTags({
      PointsListError: (error) =>
        Effect.fail(
          new InitError({
            message: pointsFlagMessage(path, error.message),
            ...(error.issues === undefined ? {} : { issues: error.issues })
          })
        ),
      ProfileError: (error) => Effect.fail(new InitError({ message: pointsFlagMessage(path, error.message) })),
      PlatformError: (error) => Effect.fail(new InitError({ message: pointsFlagMessage(path, error.message) }))
    })
  )

/** A drafted point's key in the pickers: its device and its id, both slugs, so `/` cannot be in either. */
const pointKey = (device: { readonly id: string }, point: { readonly id: string }) => `${device.id}/${point.id}`

/** A drafted point as the picker lists it: its name, then its unit and where it is (the device when there are several). */
export const pointRow = (device: { readonly id: string }, point: DraftedPoint, devices: number) => ({
  title: printable(point.name),
  details: [unitLabel(point.unit), `${point.objectType} ${point.instance}`, ...(devices > 1 ? [device.id] : [])]
})

/** Every drafted point, ticked: the operator unticks what the gateway should not read. */
export const pointChoices = (drafts: ReadonlyArray<DraftedDevice>) =>
  drafts.flatMap((device) =>
    device.points.map((point) => ({
      ...pointRow(device, point, drafts.length),
      value: pointKey(device, point),
      selected: true
    }))
  )

/** The drafts with only the `picked` points; a device left with none is dropped. */
export const keepPicked = (drafts: ReadonlyArray<DraftedDevice>, picked: ReadonlyArray<string>) => {
  const keep = new Set(picked)
  return drafts.flatMap((device) => {
    const points = device.points.filter((point) => keep.has(pointKey(device, point)))
    return points.length === 0 ? [] : [{ ...device, points }]
  })
}

/** Up to this many points found, the operator ticks which to read; past it every point is read. */
export const maxPointsToPick = 25

/**
 * Asks which drafted points to read. Nothing else is asked: every point is read and sent as discover drafts it
 * (states on change, measurements every 10 s and once a minute) and none is writable, which the status page or the
 * config changes later.
 */
const pickPoints = Effect.fn("pickPoints")(function* (drafts: ReadonlyArray<DraftedDevice>) {
  const choices = pointChoices(drafts)
  // A list to tick through stays short; past that, every point is read and trimmed where the whole list shows.
  if (choices.length > maxPointsToPick) {
    yield* Console.error(
      `  all ${choices.length} points are kept; leave out the ones you don't need later, on the status page or in the config`
    )
    return drafts
  }
  const kept = keepPicked(
    drafts,
    yield* picker(yield* CurrentUi, { message: "Which points should it read?", rows: choices, noun: "points" })
  )
  return kept.length === 0 ? undefined : kept
})

/** The ways to devices discover offers: what to look for first, and what to try when nothing was found. */
type Way = "bacnet" | "modbus" | "address" | "none"

/** The protocols discover finds devices on: what it asks first. A points list is `import`'s, not a protocol. */
const protocolChoices: ReadonlyArray<Prompt.SelectChoice<Way>> = [
  { title: "BACnet/IP", value: "bacnet", description: "ask every device on this network" },
  { title: "Modbus TCP", value: "modbus", description: "scan a range of addresses, read-only" }
]

const firstWay = Prompt.Select<Way>({ message: "Which protocol are the devices on?", choices: protocolChoices })

/**
 * When nothing was found or picked: the protocols again, one BACnet device by its address (on another subnet or
 * port, where a broadcast does not reach), or nothing for now.
 */
const nextWay = (nothing: string) =>
  Prompt.Select<Way>({
    message: `${nothing} What now?`,
    choices: [
      ...protocolChoices,
      { title: "One BACnet device by its address", value: "address", description: "on another subnet or port" },
      { title: "Nothing for now", value: "none", description: "a points list goes in with import" }
    ]
  })

/** The /24 of the first LAN this machine is on, to scan for Modbus devices; a common one without a LAN. */
export const suggestedModbusRange = (lans: ReadonlyArray<Pick<LanInterface, "address">>) => {
  const [first] = lans
  return first === undefined ? "192.168.1.0/24" : `${first.address.split(".").slice(0, 3).join(".")}.0/24`
}

const validModbusRange = (value: string) => {
  const targets = parseRange(value)
  return Result.isSuccess(targets) ? Effect.succeed(value) : Effect.fail(`${targets.failure}; ${modbusRangeHint}`)
}

/**
 * The Modbus way to devices: scan a range (read-only, rate-limited, `discover modbus`), and draft each unit that
 * answered with a register as a device with that one placeholder point, to replace with the datasheet's registers.
 */
const devicesFromModbusScan = Effect.fn("devicesFromModbusScan")(function* (suggested: string) {
  yield* Console.error("a network (192.168.1.0/24), first-last (192.168.1.10-40) or one address; port 502")
  const range = yield* textInput({
    message: "Which addresses should the scan ask?",
    placeholder: suggested,
    validate: validModbusRange
  })
  const targets = parseRange(range)
  if (Result.isFailure(targets)) return []
  const ui = yield* CurrentUi
  let asked = 0
  const total = targets.success.length
  // The library's profiles: a unit that says it is one of their models is drafted with its points.
  const profiles = yield* libraryProfiles().pipe(Effect.orElseSucceed(() => []))
  const report = yield* scanModbus(
    { range, targets: targets.success, profiles },
    { onDone: (done) => Effect.sync(() => (asked = done)) }
  ).pipe(
    spinning(
      ui,
      () => `Scanning ${asked} of ${total} address${total === 1 ? "" : "es"} on port ${MODBUS_PORT}, read-only`
    )
  )
  // A person gets the units, one line each, and why an address answered without one; the scan's advice for
  // scripts (--points-list, next) is left out.
  const [heading = "", ...rows] = formatScan(report).split("\n")
  const details = rows.filter((line) => line.startsWith("  ")).join("\n")
  yield* Console.error(foundUnits(report).length > 0 ? ui.done(heading.replace(/:$/, "")) : heading)
  if (details !== "") yield* Console.error(details)
  const units = foundUnits(report)
  const readable = units.filter((unit) => unit.table !== undefined || unit.profile !== undefined)
  if (readable.length < units.length) {
    yield* Console.error(
      `  ${plural(units.length - readable.length, "unit")} left out, register 0 refused on both tables: draft them with ot-gateway discover modbus ${shellArgument(range)} --points-list modbus.csv and fill in their registers from the datasheet`
    )
  }
  if (readable.length === 0) return []
  const devices = yield* devicesFromPointsList(modbusDraftPointsList(readable)).pipe(
    Effect.catchTag("PointsListError", (error) => Console.error(`  ${error.message}`).pipe(Effect.as([])))
  )
  if (readable.some((unit) => unit.profile === undefined) && devices.length > 0) {
    yield* Console.error(
      `${readable.some((unit) => unit.profile !== undefined) ? "the ones with a profile with their points, the others " : ""}each with one placeholder point (register 0): set the real registers from the datasheet on the status page later`
    )
  }
  return devices
})

const validDeviceAddress = (value: string) =>
  Result.isSuccess(parseDeviceAddress(value))
    ? Effect.succeed(value)
    : Effect.fail("ip or ip:port, e.g. 192.168.0.171 or 192.168.0.171:47810")

/**
 * Discovery for a person at the terminal: the protocol first (BACnet/IP by default, or a Modbus TCP scan), then the
 * points to read. When nothing was found or picked, the protocols again, one BACnet device by its address, or none
 * for now (a points list goes in with `import`). `start` skips the first question: `address` asks that
 * device straight away, `whoIs` (init's `--devices discover`) asks the network.
 */
export const discoverInteractively = Effect.fn("discoverInteractively")(function* (
  probe: GatewayConfig,
  modbusRange: () => string,
  start: {
    readonly address?: string | undefined
    readonly whoIs?: boolean
    readonly wait?: number | undefined
    /** This machine's networks: Who-Is goes to each (see `DiscoverOptions.lans`). */
    readonly lans?: ReadonlyArray<LanInterface> | undefined
    readonly interface?: string | undefined
    /** A BBMD to register with as a foreign device for the Who-Is (see `DiscoverOptions.bbmd`). */
    readonly bbmd?: string | undefined
    /** The config saved into and the CLI as it was run: for the command that updates a moved device's address. */
    readonly configPath?: string | undefined
    readonly command?: string | undefined
  } = {}
) {
  let address: string | undefined = start.address
  let way: Way = address !== undefined ? "address" : start.whoIs === true ? "bacnet" : yield* firstWay
  // Where the BACnet devices picked answered, for the broadcast a device without an address needs.
  let where: Pick<Discovered, "networks" | "asked" | "moved"> = { networks: new Map(), asked: [], moved: [] }
  const picked = (devices: ReadonlyArray<InitDevice>) => ({ devices, ...where })
  while (true) {
    if (way === "none") return picked([])
    let nothing = "Nothing to add."
    if (way === "modbus") {
      const devices = yield* devicesFromModbusScan(modbusRange())
      if (devices.length > 0) return picked(devices)
      nothing = "No Modbus device to read."
    } else {
      if (way === "address" && address === undefined) {
        address = yield* Prompt.String({
          message: "What is the device's address? (ip or ip:port)",
          validate: validDeviceAddress
        })
      }
      const found = yield* discoverFound(probe, undefined, interactiveOptions(start, address)).pipe(
        Effect.map(Option.some),
        Effect.catchTags({
          DiscoverError: (error) => Console.error(`  ${error.message}`).pipe(Effect.as(Option.none<Discovered>())),
          UnknownInterface: (error) => Console.error(`  ${error.message}`).pipe(Effect.as(Option.none<Discovered>()))
        })
      )
      const drafts: ReadonlyArray<DraftedDevice> = Option.isSome(found) ? found.value.drafts : []
      if (Option.isSome(found)) where = found.value
      const usable = drafts.filter((draft) => draft.points.length > 0)
      const kept = usable.length > 0 ? yield* pickPoints(usable) : undefined
      if (kept !== undefined) return picked(kept)
      nothing = usable.length > 0 ? "No point picked." : "No new BACnet device or point found."
    }
    address = undefined
    way = yield* nextWay(nothing)
  }
})

/**
 * What one round of interactive discovery asks: a broadcast to every network (or the one `--interface` names), or the
 * device at `address`, given or typed, without `--interface`, which only picks the network of a broadcast.
 */
export const interactiveOptions = (
  start: {
    readonly wait?: number | undefined
    readonly lans?: ReadonlyArray<LanInterface> | undefined
    readonly interface?: string | undefined
    readonly bbmd?: string | undefined
    readonly configPath?: string | undefined
    readonly command?: string | undefined
  },
  address: string | undefined
): DiscoverOptions => {
  const named = { configPath: start.configPath, command: start.command }
  return address === undefined
    ? { wait: start.wait, lans: start.lans, interface: start.interface, bbmd: start.bbmd, ...named }
    : { address, wait: start.wait, lans: start.lans, ...named }
}

/** Devices that come with no discovery: nothing found on a network. */
const listed = (devices: ReadonlyArray<InitDevice>) => ({ devices, found: undefined })

/** Whether a device is reached without a broadcast: anything but a BACnet device without an address. */
const located = (device: InitDevice) => device.protocol !== "bacnet-ip" || "address" in device

/**
 * The devices for the chosen source, and for discovery where they answered. Discovery asks with the BACnet settings
 * in `answers`: the broadcast `--broadcast` gives, else each of this machine's networks (`lans`).
 */
const devicesFrom = Effect.fn("devicesFrom")(function* (
  source: DeviceSource,
  answers: InitAnswers,
  flags: InitFlags,
  lans: () => ReadonlyArray<LanInterface>,
  modbusRange: () => string
) {
  if (source === "none") return listed([])
  if (source === "simulated") return listed([simulatedDevice])
  if (source === "list") {
    return listed(yield* flags.points === undefined ? devicesFromList : devicesFromFlag(flags.points))
  }
  const probe = yield* Schema.decodeUnknownEffect(GatewayConfig)(initConfig(answers, []))
  if (flags.yes !== true) {
    const { devices, ...found } = yield* discoverInteractively(probe, modbusRange, { whoIs: true, lans: lans() })
    return { devices, found }
  }
  const found = yield* discoverFound(probe, undefined, { lans: lans() })
  // A device needs a point: one without (no readable objects, or more than one address answered) is left out.
  const usable = found.drafts.filter((draft) => draft.points.length > 0)
  const skipped = found.drafts.filter((draft) => draft.points.length === 0).map((draft) => draft.id)
  if (skipped.length > 0) {
    yield* Console.error(`  left out, no points to read: ${skipped.join(", ")} (add them by hand once you know why)`)
  }
  if (usable.length > 0) {
    yield* Console.error(`  ${plural(usable.length, "device")} drafted, none writable: review their points before run`)
  }
  return { devices: usable, found }
})

/**
 * Asks the questions and writes the config to `path` (not on a dry run). Returns the config, or `undefined`
 * when the operator kept an existing file. `lans` lists the networks to choose from, read only when one is
 * needed: `--broadcast` is not given and BACnet devices are found by broadcast.
 */
export const runInit = Effect.fn("runInit")(function* (
  path: string,
  flags: InitFlags = {},
  lans: () => ReadonlyArray<LanInterface> = () => lanInterfaces(networkInterfaces()),
  localBroker: Effect.Effect<boolean> = localBrokerAnswers
) {
  const fs = yield* FileSystem.FileSystem
  const yes = flags.yes === true
  if (flags.points !== undefined && flags.devices !== undefined && flags.devices !== "list") {
    return yield* new InitError({ message: `--points reads devices from a list; leave out --devices ${flags.devices}` })
  }
  // A folder made before config/ keeps its config at the top: a second one in config/ would be the one up runs, and
  // every command in the folder would still read the first. It moves first.
  const older = join(composeFolderOf(resolve(path)), folderConfigName)
  if (isComposeConfig(resolve(path)) && (yield* fs.exists(older))) {
    return yield* new InitError({
      message: `${older} is this folder's config from before config/: move it there instead of writing another (cd ${shellArgument(composeFolderOf(resolve(path)))} && ${moveIntoConfigFolder})`
    })
  }
  if ((yield* fs.exists(path)) && flags.force !== true) {
    if (yes) return yield* new InitError({ message: `${path} exists; --force replaces it` })
    const replace = yield* Prompt.Confirm({ message: `${path} exists. Replace it?`, initial: false })
    if (!replace) return undefined
  }
  // Before the questions and a discovery, whose answers would be lost.
  if (yield* fs.exists(path)) yield* replaceable(path)
  // A wrong --site or --building fails now, before a discovery that would come to nothing.
  yield* slug("site", flags.site, true, "", "my-site")
  yield* slug("building", flags.building, true, "", "main")
  // As the work goes: where values go, which devices they come from, then the names their topics take.
  const broker = { brokerUrl: yield* brokerUrl(flags, localBroker), login: yield* login(flags) }
  // Discovery is the first way to devices for a person at the terminal; the others come when nobody answers.
  // init sets up the project; a person adds devices next, with discover. Scripts get the simulated device with --yes.
  const source: DeviceSource = flags.points === undefined ? (flags.devices ?? (yes ? "simulated" : "none")) : "list"
  // Discovery reads only the BACnet settings; the names come after it.
  const answers: InitAnswers = { site: "site", building: "building", ...broker }
  const network = (answersSoFar: InitAnswers) =>
    broadcastAddress(lans(), flags).pipe(Effect.map((address) => ({ ...answersSoFar, broadcastAddress: address })))
  // Discovery asks every network of this machine (or the one --broadcast names); any other source has its devices.
  const beforeDevices = { ...answers, broadcastAddress: flags.broadcast }
  const { devices, found } = yield* devicesFrom(source, beforeDevices, flags, lans, () => suggestedModbusRange(lans()))
  // A BACnet device without an address is found by broadcast at run time, so the config needs the right network:
  // the one discovery found it on, or for a points list's device the one picked.
  const discovered = found === undefined || flags.broadcast !== undefined ? undefined : broadcastToSave(devices, found)
  if (discovered?.warning !== undefined) yield* Console.error(`  ${discovered.warning}`)
  const networked =
    beforeDevices.broadcastAddress !== undefined
      ? beforeDevices
      : discovered !== undefined
        ? { ...beforeDevices, broadcastAddress: discovered.broadcast }
        : !devices.every(located)
          ? yield* network(beforeDevices)
          : beforeDevices
  // The names are in every topic, after the layout's version: shown before they are asked, and with them after.
  const asksNames = !yes && (flags.site === undefined || flags.building === undefined)
  if (asksNames) yield* Console.error(`topics: ${topicPattern("<site>", "<building>")}`)
  const site = yield* slug("site", flags.site, yes, "What is the site called?", "my-site")
  const building = yield* slug("building", flags.building, yes, "What is the building called?", "main", "my-building")
  if (asksNames) yield* Console.error(`topics: ${topicPattern(site, building)}`)
  const withNetwork = { ...networked, site, building }
  const text = `${JSON.stringify(initConfig(withNetwork, devices, { history: flags.history, statusPort: flags.statusPort }), null, 2)}\n`
  const config = yield* parseConfig(text)
  const kept = yield* keptPassword(path, config)
  if ((yield* ThroughMcp) && kept !== "none") {
    return yield* new InitError({
      message: `${envFileName} next to ${path} holds a password for another broker than ${flags.broker ?? "this one"}: an agent does not move it. The person runs init in a terminal, or takes the password out of the file first`
    })
  }
  if (flags.dryRun === true) return config
  // Made only now, so a cancelled init leaves no empty folder behind.
  yield* fs.makeDirectory(dirname(path), { recursive: true })
  const variable = config.mqtt.passwordEnv
  // Renamed over the name, so a link planted there (config/ is the container's too) is replaced, not followed.
  const write = Effect.gen(function* () {
    yield* (yield* fs.exists(path)) ? replaceConfig(path, text) : writeAtomically(path, text)
  })
  if (kept !== "moved" || variable === undefined) {
    yield* write
    return config
  }
  // Emptied before the config names the new broker: the gateway never starts with that one and this password.
  const file = join(dirname(path), envFileName)
  const asItWas = Effect.mapError(
    (error: { readonly message: string }) => new InitError({ message: `${path} is as it was: ${error.message}` })
  )
  const before = yield* readEnvFile(file).pipe(asItWas)
  yield* writeEnvVariable(file, variable, "").pipe(asItWas)
  const emptied = yield* readEnvFile(file).pipe(asItWas)
  yield* write.pipe(
    Effect.onError(() =>
      putBack(file, before ?? "", emptied).pipe(
        Effect.catch((error) =>
          Console.error(`  ${variable} in ${file} is empty now and could not be put back: ${error.message}`)
        )
      )
    )
  )
  const command = `${yield* invocation} secret set broker-password --config ${shellArgument(path)}`
  yield* Console.error(
    `  ${variable} in ${file} was for the broker before and is empty now: set the new one with ${command}`
  )
  return config
})

/** Where a point's values go, for the site and building given: `v1/plant-3/hall-a/<device>/<point>`. */
export const topicPattern = (site: string, building: string) =>
  `${resolveTopicPrefix(defaultTopicPrefix, site, building)}/<device>/<point>`

/** The folder `init` creates when it is given none and asks nothing, as create-next-app's `my-app`. */
export const defaultFolder = "ot-gateway"

/** Whether init may ask: not with --yes, and not without a terminal on stdin (an AI agent, a script, CI). */
export const isInteractive = (yes: boolean, stdinIsTTY: boolean | undefined) => !yes && stdinIsTTY === true

/**
 * Where init writes, from its argument: a folder (`.` for this one), created when missing; or, as before folders, a
 * path ending in `.json`, which is the config itself. Without one, the first question, as create-next-app and
 * create-turbo ask it: the folder, `.` (this one) by default; with `--yes`, `ot-gateway` (scripts rely on where that
 * is).
 */
export const initTarget = Effect.fn("initTarget")(function* (argument: string | undefined, yes: boolean) {
  if (argument?.endsWith(".json") === true) return argument
  const folder =
    argument ??
    (yes
      ? defaultFolder
      : yield* textInput({ message: "Where should the gateway's files go?", placeholder: ".", validate: validFolder }))
  return folderConfigPath(folder.trim())
})

const validFolder = (value: string) =>
  value.trim() === "" ? Effect.fail(". for this folder, or the name of a new one") : Effect.succeed(value)

/**
 * The question init ends with when the gateway can start right away, or undefined when it cannot: no devices to
 * read yet, or a broker password whose variable is not set (it goes in ot-gateway.env first).
 */
export const startNowQuestion = (
  config: GatewayConfig,
  env: Readonly<Record<string, string | undefined>>
): string | undefined => {
  if (config.devices.length === 0) return undefined
  const passwordEnv = config.mqtt.passwordEnv
  if (passwordEnv !== undefined && (env[passwordEnv] ?? "") === "") return undefined
  return "Start the gateway now, in this terminal? (Ctrl-C stops it)"
}

/** The SSH session the CLI runs in, so next steps can say how to reach the status page from the other end. */
export interface SshSession {
  /** The address the client connected to, or undefined when the environment does not say. */
  readonly host: string | undefined
  readonly user: string | undefined
}

/** The variables `sshSession` reads; the Docker wrapper passes them into the container. */
export interface SshEnvironment {
  readonly SSH_CONNECTION?: string | undefined
  readonly SSH_CLIENT?: string | undefined
  readonly USER?: string | undefined
  readonly LOGNAME?: string | undefined
}

/** Only what is safe in a printed command line: a host name or an address, a login name. */
const shellSafe = /^[\w.:%-]{1,253}$/

const safe = (value: string | undefined) =>
  value !== undefined && shellSafe.test(value) && !value.startsWith("-") ? value : undefined

/**
 * The SSH session from the environment, or undefined when the CLI does not run over SSH. `SSH_CONNECTION` is
 * "client-address client-port server-address server-port"; `SSH_CLIENT` has no server address.
 */
export const sshSession = (env: SshEnvironment): SshSession | undefined => {
  const connection = env.SSH_CONNECTION?.trim()
  const client = env.SSH_CLIENT?.trim()
  if ((connection === undefined || connection === "") && (client === undefined || client === "")) return undefined
  const host = safe(connection?.split(/\s+/)[2])
  const user = safe(env.USER) ?? safe(env.LOGNAME)
  return { host, user }
}

/** The tunnel that opens a status page on `port` from the laptop the SSH session came from, as localhost:8080. */
export const sshTunnel = (session: SshSession, port: number): NextStep => ({
  command: `ssh -L 8080:127.0.0.1:${port} ${session.user ?? "<user>"}@${session.host ?? "<host>"}`,
  description: "on your laptop, then open http://localhost:8080 for the status page"
})

/** One thing to do after `init`: a command and what it is for. */
export interface NextStep {
  readonly command: string
  readonly description: string
}

const step = (command: string, description: string): NextStep => ({ command, description })

/**
 * What `init` prints after the config: the files, notes, the next commands, and the status page, as text and in
 * `--json`. The status page is not a command, so it is not in `next`: `url` is its address and `page` the sentence
 * that says what to do there, which the text prints after the command that starts the gateway (`startedBy`).
 */
export interface InitNext {
  readonly notes: ReadonlyArray<string>
  readonly next: ReadonlyArray<NextStep>
  readonly url: string
  readonly page: string
  /** How many of `next` come before the status page: up to the command that starts the gateway. */
  readonly startedBy: number
  /** The command that starts the gateway in the foreground, `ot-gateway run` with the config when it needs naming. */
  readonly run: string
  /** The command that starts it in Docker, when compose.yaml is the way here. */
  readonly compose?: string | undefined
  /** The command that starts it in the background, on macOS, where Docker Desktop reaches no device on the LAN. */
  readonly background?: string | undefined
}

/** Where `init` runs, for its next steps: over SSH or not, the operating system, the working directory. */
export interface InitContext {
  /** Adds the tunnel to the status page. */
  readonly ssh?: SshSession | undefined
  /** `process.platform`; on macOS and Windows, Docker Desktop cannot reach the building network (`dockerDesktopNote`). */
  readonly platform?: string | undefined
  /** The working directory the commands run from; the process's when undefined. */
  readonly cwd?: string | undefined
  /** How the CLI was run (`cliCommand`): `pnpm ot-gateway` in a checkout; `ot-gateway` when undefined. */
  readonly command?: string | undefined
}

/**
 * Why `compose.yaml` is not the way to run the gateway on macOS and Windows: Docker Desktop runs containers in a VM,
 * so host networking does not put the gateway on the building network and BACnet broadcasts never reach it.
 */
export const dockerDesktopNote =
  "Docker Desktop on macOS and Windows cannot reach devices on the LAN through host networking, and BACnet broadcasts do not reach its VM: run the gateway with ot-gateway run here, or use compose.yaml on a Linux machine"

/** Bytes per stored read and per point and minute of the history, measured on its SQLite tables. */
const historyBytesPerRead = 50
const historyBytesPerPointMinute = 70

/**
 * About how much disk the history of `config` takes once full: a day of every read plus `retentionDays` of
 * per-minute rows, each point read every `pollIntervalMs` (a BACnet point by change of value may notify more often).
 */
export const historyDiskBytes = (config: GatewayConfig) => {
  const retentionDays = config.history?.retentionDays ?? 7
  const points = config.devices.reduce((total, device) => total + device.points.length, 0)
  const readsPerDay = config.devices.reduce(
    (total, device) => total + (device.points.length * 86_400_000) / device.pollIntervalMs,
    0
  )
  return readsPerDay * historyBytesPerRead + points * 1440 * retentionDays * historyBytesPerPointMinute
}

const megabytes = (bytes: number) => (bytes < 1_000_000 ? "under 1 MB" : `about ${Math.round(bytes / 1_000_000)} MB`)

/** What the history costs on disk, for the notes after `init`; nothing when the config has none. */
export const historyNote = (config: GatewayConfig) => {
  if (config.history === undefined) return []
  const keeps = `the history keeps every read for a day and per-minute values for ${config.history.retentionDays} days for the status page's charts`
  const leaveOut = "--no-history leaves it out"
  if (config.devices.length === 0) {
    return [
      `${keeps}: about ${historyBytesPerRead} B per read and ${historyBytesPerPointMinute} B per point and minute on disk (100 points read every 10 s: about 115 MB); ${leaveOut}`
    ]
  }
  return [`${keeps}: ${megabytes(historyDiskBytes(config))} on disk for these points; ${leaveOut}`]
}

/**
 * What to do after `init`, for the config it wrote to `path`. Commands name the config when its folder is not the
 * working directory, so they work from where `init` ran (a checkout's root with `pnpm ot-gateway`) without a `cd`.
 */
export const initNext = (
  path: string,
  config: GatewayConfig,
  folder: FolderFiles = { written: [], kept: [] },
  context: InitContext = {}
): InitNext => {
  const { ssh, platform } = context
  const cli = context.command ?? "ot-gateway"
  const passwordEnv = config.mqtt.passwordEnv
  const envFile = [...folder.written, ...folder.kept].find((file) => file.endsWith("ot-gateway.env"))
  const compose =
    folder.noCompose === undefined && [...folder.written, ...folder.kept].some((file) => file.endsWith("compose.yaml"))
  const dockerDesktop = compose && (platform === "darwin" || platform === "win32")
  const port = config.status?.port ?? 8080
  const password =
    passwordEnv === undefined
      ? []
      : envFile === undefined
        ? [`set ${passwordEnv} to the broker password before you start the gateway`]
        : [`put the broker password after ${passwordEnv}= in ${envFile}`]
  // The gateway's folder: the one above config/, where compose.yaml and points.csv are.
  const folderPath = isComposeConfig(path) ? dirname(dirname(path)) : dirname(path)
  const here = resolve(folderPath) === resolve(context.cwd ?? ".")
  // In the gateway's folder, the config's default place needs no argument; anywhere else every command names it.
  const argument = here
    ? basename(path) === folderConfigName
      ? ""
      : ` ${shellArgument(relative(folderPath, path))}`
    : ` ${shellArgument(path)}`
  const inFolder = (file: string) => (here ? file : shellArgument(join(folderPath, file)))
  const pointsList = inFolder("points.csv")
  const manual = config.devices.length === 0
  const url = `http://127.0.0.1:${port}`
  const run = `${cli} run${argument}`
  const composeUp =
    compose && !dockerDesktop
      ? here
        ? "docker compose up -d"
        : `docker compose -f ${inFolder("compose.yaml")} up -d`
      : undefined
  // On macOS the gateway runs on the machine itself: in the background, so an agent's command returns.
  const background = platform === "darwin" ? `${cli} start${argument}` : undefined
  const start =
    composeUp === undefined
      ? [
          background === undefined
            ? step(run, "start the gateway")
            : step(
                background,
                `start it in the background and wait for values (${cli} stop stops it; ${run}: in this terminal)`
              )
        ]
      : [
          step(composeUp, "start it in Docker, restarted after a crash or a reboot"),
          step(`${cli} status${argument}`, "one line per device")
        ]
  // As the work goes: the broker answers, the points go in and pass the check, then the gateway starts. A wrong URL,
  // port or password shows first, not later as a stale gateway.
  const points = manual
    ? [
        step(
          `${cli} points template > ${pointsList}`,
          "fill in a points list (discover --points-list drafts one for BACnet), or add devices on the status page instead"
        ),
        step(`${cli} import ${pointsList}${argument}`, "add its devices to the config")
      ]
    : []
  const before = [
    step(`${cli} broker${argument}`, `check that ${config.mqtt.url} answers, with a message there and back`),
    ...points,
    step(`${cli} check${argument}`, "validate the config without connecting, again after every edit"),
    ...start
  ]
  // Without devices, the status page is where they are added; a points list is the way from the terminal.
  const page = manual
    ? `then open ${url} for the status page, where devices can be added too (or a points list uploaded)`
    : `then open ${url} for the status page: devices, values, charts`
  const next = [
    ...before,
    // Over SSH, 127.0.0.1 is the gateway's machine, not the laptop with the browser.
    ...(ssh === undefined ? [] : [sshTunnel(ssh, port)]),
    // Bounded, so an agent that runs the line as printed gets its answer and its prompt back.
    step(`${cli} watch${argument} --seconds 10`, `ten seconds of what arrives at ${config.mqtt.url}`)
  ]
  return {
    notes: [...password, ...historyNote(config), ...(dockerDesktop ? [dockerDesktopNote] : [])],
    next,
    url,
    page: ssh === undefined ? page : `${page}; ${url} is this machine, so from your laptop use the tunnel below`,
    startedBy: before.length,
    run,
    compose: composeUp,
    background
  }
}

/** What a device of the config is, in a few words, for the summary a person reads. */
const deviceLine = (device: GatewayConfig["devices"][number]) => {
  const writable = device.points.filter((point) => point.writable).length
  const routed =
    "network" in device && device.network !== undefined ? ` (network ${device.network}, mac ${device.mac ?? "?"})` : ""
  const where = "address" in device && device.address !== undefined ? ` at ${device.address}${routed}` : ""
  const points = `${device.points.length} point${device.points.length === 1 ? "" : "s"}`
  return `${device.id}${where}: ${points}${writable === 0 ? "" : `, ${writable} writable`}`
}

/**
 * What init prints for a person at the terminal: a few lines to scan, what was written and found, and what is left
 * before it runs. The full account (every file, the history's disk, the next commands) is what scripts and agents
 * get, and `ot-gateway check` prints for a person too.
 */
export const initSummary = (
  path: string,
  config: GatewayConfig,
  folder: FolderFiles = { written: [], kept: [] },
  context: InitContext = {},
  env: Readonly<Record<string, string | undefined>> = {},
  ui: Ui = plainUi
) => {
  const { run, url, compose, background } = initNext(path, config, folder, context)
  const cli = context.command ?? "ot-gateway"
  const files = folder.written.map((file) => basename(file))
  const passwordEnv = config.mqtt.passwordEnv
  const envFile = [...folder.written, ...folder.kept].find((file) => file.endsWith("ot-gateway.env"))
  const devices = config.devices.map((device) => ui.done(deviceLine(device)))
  // The config named as `run` names it: nothing in its folder, the path from elsewhere.
  const argument = run.slice(`${cli} run`.length)
  return {
    lines: [
      ui.done(
        `Wrote ${files.join(", ")}${folder.written.length > 0 && dirname(path) !== "." ? ` in ${dirname(path)}` : ""}`
      ),
      ...devices,
      ...(passwordEnv === undefined || (env[passwordEnv] ?? "") !== ""
        ? []
        : [
            ui.todo(`Put the broker password after ${passwordEnv}= in ${envFile ?? "the environment"} before you start`)
          ])
    ],
    /** Said when the gateway is not started now. */
    later:
      config.devices.length === 0
        ? [ui.rows([["Next", ui.command(`${cli} discover${argument}`), "find BACnet/IP or Modbus TCP devices"]])]
        : [
            ui.rows([
              [
                "Start it",
                ui.command(run),
                compose !== undefined
                  ? `or in Docker: ${compose}`
                  : background !== undefined
                    ? `or in the background: ${background}`
                    : ""
              ],
              ["Read once", ui.command(`${cli} read${argument}`)],
              ["Status page", ui.command(url)],
              ["All commands", ui.command(`${cli} --help`)]
            ])
          ]
  }
}

/**
 * Steps as text, each description on its own line under its command: an absolute path makes a command long, and
 * padding every command to the longest one pushes the descriptions off a terminal.
 */
const stepLines = (steps: ReadonlyArray<NextStep>) =>
  steps.flatMap(({ command, description }) => [`  ${command}`, `      ${description}`])

/** What to do after `init` as text, for the config it wrote to `path`. */
export const nextSteps = (
  path: string,
  config: GatewayConfig,
  folder: FolderFiles = { written: [], kept: [] },
  context: InitContext = {}
) => {
  const { notes, next, page, startedBy } = initNext(path, config, folder, context)
  return [
    ...folder.written.map((file) => `wrote ${file}`),
    ...folder.kept.map((file) => `kept ${file} as it is`),
    ...(folder.noCompose === undefined ? [] : [`no compose.yaml: ${folder.noCompose}`]),
    ...notes.map((note) => `  ${note}`),
    "next:",
    ...stepLines(next.slice(0, startedBy)),
    `  ${page}`,
    ...stepLines(next.slice(startedBy))
  ].join("\n")
}
