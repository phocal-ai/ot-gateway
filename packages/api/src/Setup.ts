/**
 * Setting devices up from the status page: test the broker and a device with settings that are not saved yet, and
 * add the devices of a points list or EDE file.
 *
 * The tests take the page's candidate config as text, the same text a save would send, so the gateway checks it
 * with the one schema (`parseConfig`) and the page needs no second copy of the device model. They only read: a
 * broker test connects with a client id of its own and sends one message to itself; a device test reads the chosen
 * points once over a connection of its own. One test runs at a time, each within a short deadline, and the same
 * device or broker is not asked again within a moment, so a page cannot hammer a device. The broker password comes
 * from the variable the config names, as for the gateway, or from the request when the form has a new one typed in.
 *
 * BACnet discovery (`/api/discover/devices`, then `/api/discover/objects` for the device picked) sends Who-Is and
 * reads a device's object list, names, units and present values, as `ot-gateway discover` does, from a UDP socket of
 * its own, under the same one-at-a-time rule and a deadline, and bounded in devices and objects.
 *
 * The Modbus scan (`/api/discover/modbus`) asks the addresses of a range for one register and for what each device
 * says it is, as `ot-gateway discover modbus` does: read-only, rate-limited, under the same one-at-a-time rule and
 * a deadline, and bounded in addresses and unit ids.
 *
 * The test write (`/api/test/write`) sends one value to one point that takes commands, through the gateway's
 * command guard like a command from MQTT: within the point's limits, logged, and answered on its `$set/result`
 * topic too.
 *
 * Every one of these is a POST, so it passes the edit guard (same origin, `X-OT-Gateway: 1`, loopback or the token).
 */
import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api"
import {
  BrokerPassword,
  ConfigApplyFailed,
  ConfigChange,
  ConfigConflict,
  ConfigInvalid,
  ConfigIssue,
  ConfigUnreadable,
  ConfigWriteFailed,
  EditingDisabled
} from "./Editor.ts"

/** The largest points list or EDE file the page may send: a building's list is a few hundred KiB at most. */
export const MAX_IMPORT_BYTES = 2 * 1024 * 1024

/** The most points one device test reads. */
export const MAX_TEST_POINTS = 25

/** A candidate config's text, at most as large as a points list: the request body is bounded too. */
const CandidateText = Schema.String.pipe(Schema.check(Schema.isMaxLength(MAX_IMPORT_BYTES)))

/** Why a device or a point could not be read: the driver's failure class and its words. */
export const ReadFailure = Schema.Struct({
  /** `connection`, `timeout`, `protocol`, `invalid-response`, `configuration`, `not-implemented` (DriverError). */
  reason: Schema.String,
  message: Schema.String
})
export type ReadFailure = typeof ReadFailure.Type

/** One point's test read: the value as the gateway would publish it (scaled), with its unit, or why not. */
export const PointTest = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  value: Schema.optionalKey(Schema.Union([Schema.Number, Schema.Boolean, Schema.String])),
  /** What the number stands for, in the device's words: the name of a multi-state point's state. */
  text: Schema.optionalKey(Schema.String),
  /** What the device says is off about the value (fault, overridden, out-of-service); absent when nothing is. */
  quality: Schema.optionalKey(Schema.Array(Schema.String)),
  /** What the device sent, before scaling, when scaling changed it. */
  raw: Schema.optionalKey(Schema.Union([Schema.Number, Schema.Boolean])),
  unit: Schema.optionalKey(Schema.String),
  error: Schema.optionalKey(ReadFailure)
})
export type PointTest = typeof PointTest.Type

/** A device's test read. `ok` when it answered and every point asked for was read. */
export const ReadTest = Schema.Struct({
  device: Schema.String,
  protocol: Schema.Literals(["modbus-tcp", "bacnet-ip", "bacnet-sc", "simulator"]),
  /** Where it was asked: `192.168.1.30:502, unit 1`, `device 2001 at 192.168.1.40`. */
  target: Schema.String,
  ok: Schema.Boolean,
  /** The device could not be reached at all: no point was read. */
  error: Schema.optionalKey(ReadFailure),
  /**
   * What to know about this result, in a sentence: the device refused this test's connection while the gateway
   * holds one to it (many Modbus devices take one or two clients; the gateway's was not touched), or the test could
   * not hear a BACnet broadcast answer.
   */
  note: Schema.optionalKey(Schema.String),
  points: Schema.Array(PointTest),
  durationMs: Schema.Number
})
export type ReadTest = typeof ReadTest.Type

/** A broker test: connected (with what the broker allows), and whether a message came back, or why not. */
export const BrokerTest = Schema.Struct({
  ok: Schema.Boolean,
  broker: Schema.String,
  protocolVersion: Schema.optionalKey(Schema.String),
  roundTripMs: Schema.optionalKey(Schema.Number),
  warnings: Schema.Array(Schema.String),
  /** Why it did not connect, or did not take the message. */
  error: Schema.optionalKey(Schema.String)
})
export type BrokerTest = typeof BrokerTest.Type

/** One device of an uploaded points list: what it would add, or what is wrong with it. */
export const ImportDevice = Schema.Struct({
  /** As the list names it. */
  name: Schema.String,
  /** Its id in the config (a slug of the name); empty when the name has no letters or digits. */
  id: Schema.String,
  protocol: Schema.optionalKey(Schema.Literals(["modbus-tcp", "bacnet-ip", "bacnet-sc"])),
  /** Where it is: `host:port, unit n` or `device n`. */
  address: Schema.optionalKey(Schema.String),
  /** The lines of the file its rows are on (of the translated list, for an EDE file). */
  lines: Schema.Array(Schema.Number),
  points: Schema.Number,
  /** What keeps it out, naming the line; it is not added. */
  error: Schema.optionalKey(Schema.String)
})
export type ImportDevice = typeof ImportDevice.Type

/** What an uploaded file would add, device by device, as `ot-gateway import --dry-run` checks it. */
export const ImportCheck = Schema.Struct({
  format: Schema.Literals(["points-list", "ede"]),
  /** What was translated or ignored (an EDE file's skipped objects, unknown columns). */
  notes: Schema.Array(Schema.String),
  /** A mistake in the file as a whole (its header, a quote never closed): nothing can be added. */
  error: Schema.optionalKey(Schema.String),
  devices: Schema.Array(ImportDevice),
  /** What "Add" adds: the devices without an error and their points. */
  adds: Schema.Struct({ devices: Schema.Number, points: Schema.Number })
})
export type ImportCheck = typeof ImportCheck.Type

/** Added and applied: the config file's new ETag, what changed, and how many devices were left out. */
export const ImportApplied = Schema.Struct({
  etag: Schema.String,
  applied: ConfigChange,
  devices: Schema.Number,
  points: Schema.Number,
  skipped: Schema.Number
})
export type ImportApplied = typeof ImportApplied.Type

/** The most devices a discovery lists for the page. */
export const MAX_DISCOVERED_DEVICES = 200
/** The most objects a discovery reads from one device for the page: a draft beyond that is a points list's job. */
export const MAX_DISCOVERED_OBJECTS = 300
/** How long a discovery listens for answers to Who-Is, in seconds: 3 by default, at most 10. */
export const DISCOVER_SECONDS = { default: 3, max: 10 } as const

/** A BACnet device that answered Who-Is. */
export const FoundBacnetDevice = Schema.Struct({
  instance: Schema.Number,
  /**
   * Where it answered from, as the config's `address` takes it (`ip` or `ip:port`). Left out for a device behind a
   * router, and for one that more than one address answered for: then the instance does not say which host it is.
   */
  address: Schema.optionalKey(Schema.String),
  /** Its object-name, when it gave one in time; printable characters only, at most 120. */
  name: Schema.optionalKey(Schema.String),
  /** Every other address that answered for the same instance: two devices may share it. */
  conflicts: Schema.Array(Schema.String),
  /** The id of the device in the running config with this instance, if there is one. */
  configured: Schema.optionalKey(Schema.String)
})
export type FoundBacnetDevice = typeof FoundBacnetDevice.Type

/** What a Who-Is found: the devices, whether more answered than are listed, and what to know. */
export const DiscoveredDevices = Schema.Struct({
  /** Where Who-Is went: the broadcast address, or the one address asked. */
  asked: Schema.String,
  devices: Schema.Array(FoundBacnetDevice),
  /** More devices answered than `MAX_DISCOVERED_DEVICES`. */
  more: Schema.Boolean,
  /** Why none answered, or why a broadcast may not have been heard (another program holds the BACnet port). */
  note: Schema.optionalKey(Schema.String),
  durationMs: Schema.Number
})
export type DiscoveredDevices = typeof DiscoveredDevices.Type

/** One object of a device, as a point to add: the id and name the config would get, its unit and its value now. */
export const DiscoveredObject = Schema.Struct({
  objectType: Schema.String,
  instance: Schema.Number,
  /** Its object-name, printable characters only; `<type> <instance>` when the device gave none. */
  name: Schema.String,
  /** A point id from the name, unique within the device. */
  id: Schema.String,
  /** Its Description (property 28), printable characters only, when it has one. */
  description: Schema.optionalKey(Schema.String),
  /** QUDT, for an analog object whose units the gateway knows. */
  unit: Schema.optionalKey(Schema.String),
  /** Its present value, when it was read. */
  value: Schema.optionalKey(Schema.Union([Schema.Number, Schema.Boolean])),
  /**
   * How the point would go out, as discover drafts it: a state or a setpoint (an analog value) on change, a
   * measurement once a minute (`aggregate` for an input, `sample` for a counter or an output), `intervalMs` with it.
   */
  publish: Schema.optionalKey(
    Schema.Struct({
      mode: Schema.Literals(["sample", "aggregate", "change"]),
      intervalMs: Schema.optionalKey(Schema.Number)
    })
  ),
  /** The running config's device for this instance has a point for it already. */
  configured: Schema.Boolean
})
export type DiscoveredObject = typeof DiscoveredObject.Type

/** One device's objects, read for the page to pick points from. */
export const DiscoveredObjects = Schema.Struct({
  instance: Schema.Number,
  /** As the config's `address` takes it. */
  address: Schema.String,
  name: Schema.String,
  /** A device id from its name, not taken in the running config. */
  id: Schema.String,
  /** How many objects the device lists; only the first `MAX_DISCOVERED_OBJECTS` are read. */
  listed: Schema.Number,
  /** How often discover would read it, in milliseconds. */
  pollIntervalMs: Schema.optionalKey(Schema.Number),
  objects: Schema.Array(DiscoveredObject),
  durationMs: Schema.Number
})
export type DiscoveredObjects = typeof DiscoveredObjects.Type

/** The most addresses a Modbus scan from the page asks: a /24. `ot-gateway discover modbus` takes more. */
export const MAX_SCAN_ADDRESSES = 256
/** The most unit ids a Modbus scan from the page asks on one address: a silent one costs a second. */
export const MAX_SCAN_UNIT_IDS = 16
/** The most address and unit id pairs one scan asks: 16 unit ids go with at most 32 addresses. */
export const MAX_SCAN_REQUESTS = 512

/** A Modbus unit that answered a scan, with the device a save would add for it. */
export const FoundModbusUnit = Schema.Struct({
  host: Schema.String,
  port: Schema.Number,
  unitId: Schema.Number,
  /** Its model when the library knows it, otherwise where it is; printable characters only. */
  name: Schema.String,
  /** What it says it is (vendor, product, revision), when it says; printable characters only. */
  identity: Schema.optionalKey(Schema.String),
  /** The id of the library profile it was recognized as. */
  profile: Schema.optionalKey(Schema.String),
  /** Register 0 as it read, and in which table: a sign of life, not a named value. */
  table: Schema.optionalKey(Schema.Literals(["holding", "input"])),
  value: Schema.optionalKey(Schema.Number),
  /**
   * The device to add, as the config's `devices` entry, with an id the running config does not have: its profile's
   * points, or one placeholder point to replace. Nothing in it is writable. Left out for a unit that refused every
   * read and has no profile.
   */
  device: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  points: Schema.optionalKey(Schema.Number),
  /** Its points are known (it has a profile); otherwise the draft holds a placeholder. */
  known: Schema.Boolean,
  /** The id of the device in the running config that reads this unit already. */
  configured: Schema.optionalKey(Schema.String)
})
export type FoundModbusUnit = typeof FoundModbusUnit.Type

/** What a Modbus scan found. */
export const ScannedModbus = Schema.Struct({
  /** The range asked, as given or as worked out from this machine's network. */
  asked: Schema.String,
  /** How many addresses were asked. */
  addresses: Schema.Number,
  units: Schema.Array(FoundModbusUnit),
  /** What to know about single addresses: a Modbus gateway, a device that hung up, something that is not Modbus. */
  notes: Schema.Array(Schema.String),
  /** Why none answered and what to check, when none did. */
  nothing: Schema.optionalKey(Schema.String),
  durationMs: Schema.Number
})
export type ScannedModbus = typeof ScannedModbus.Type

/** A device or point id, as the config has them. */
const Id = Schema.String.pipe(Schema.check(Schema.isPattern(/^[a-z0-9][a-z0-9_-]{0,63}$/)))

/** What became of a test write: the command guard's outcome, as `…/$set/result` carries it. */
export const WriteTest = Schema.Struct({
  /** `device/point`. */
  target: Schema.String,
  /** The `$set` topic a consumer sends the same command on. */
  topic: Schema.String,
  status: Schema.Literals(["written", "rejected", "failed"]),
  /** What was written, in the point's unit. */
  value: Schema.optionalKey(Schema.Union([Schema.Number, Schema.Boolean, Schema.Null])),
  /**
   * The guard's reason (`not-writable`, `out-of-range`, …), the driver's (`timeout`, …), `busy` (too many commands
   * wait), `restarting` (the gateway applies another config) or `no-result`.
   */
  reason: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.String),
  /** Whether the device applied it: false when nothing reached it or it refused, `unknown` when it may have. */
  written: Schema.Union([Schema.Boolean, Schema.Literal("unknown")])
})
export type WriteTest = typeof WriteTest.Type

/** Discovery could not run, or the device did not answer: no UDP port, no answer within the deadline. */
export class DiscoveryFailed extends Schema.TaggedError<DiscoveryFailed>()(
  "DiscoveryFailed",
  { message: Schema.String },
  { httpApiStatus: 502 }
) {}

/** Another test is running, or this one asked the same device or broker a moment ago. */
export class TestBusy extends Schema.TaggedError<TestBusy>()(
  "TestBusy",
  { message: Schema.String },
  { httpApiStatus: 429 }
) {}

/** The test cannot run with this candidate (no such device, a config that does not parse there). */
export class TestInvalid extends Schema.TaggedError<TestInvalid>()(
  "TestInvalid",
  {
    message: Schema.String,
    issues: Schema.Array(ConfigIssue)
  },
  { httpApiStatus: 400 }
) {}

/** The uploaded file adds nothing: a mistake in the whole file, or no device without an error. */
export class ImportInvalid extends Schema.TaggedError<ImportInvalid>()(
  "ImportInvalid",
  { message: Schema.String },
  { httpApiStatus: 400 }
) {}

/**
 * A change the page makes to one device of an uploaded list before it is added, without editing the file: another
 * id (for a device whose id is taken on this gateway), and another host (Modbus TCP) or address (BACnet/IP) for
 * every row of it. `name` is the device as the list names it, as the check reported it.
 */
export const ImportRename = Schema.Struct({
  name: Schema.String.pipe(Schema.check(Schema.isMaxLength(255))),
  id: Schema.optionalKey(Schema.String.pipe(Schema.check(Schema.isMaxLength(64)))),
  host: Schema.optionalKey(Schema.String.pipe(Schema.check(Schema.isMaxLength(255)))),
  address: Schema.optionalKey(Schema.String.pipe(Schema.check(Schema.isMaxLength(64))))
})
export type ImportRename = typeof ImportRename.Type

/** The most renames one upload carries: one per device, and a list has a few hundred devices at most. */
export const MAX_IMPORT_RENAMES = 1000

const ImportUpload = Schema.Struct({
  text: Schema.String.pipe(Schema.check(Schema.isMaxLength(MAX_IMPORT_BYTES))),
  /** The file's name, for the notes. */
  name: Schema.optionalKey(Schema.String.pipe(Schema.check(Schema.isMaxLength(255)))),
  /** Devices to add under another id, host or address than the file gives them. */
  renames: Schema.optionalKey(Schema.Array(ImportRename).pipe(Schema.check(Schema.isMaxLength(MAX_IMPORT_RENAMES))))
})

/**
 * The points list's column names, in the order a template lists them. The gateway's format (`points schema`) has
 * exactly these (a test checks it), so the status page can name the column behind each of its fields.
 */
export const pointsListColumnNames = [
  "device",
  "point",
  "name",
  "description",
  "unit",
  "interval_s",
  "publish",
  "publish_s",
  "deadband",
  "alarm",
  "scale",
  "offset",
  "brick",
  "haystack",
  "equip",
  "equip_name",
  "equip_brick",
  "equip_haystack",
  "host",
  "port",
  "unit_id",
  "profile",
  "register",
  "table",
  "type",
  "byte_order",
  "device_instance",
  "address",
  "network",
  "mac",
  "vmac",
  "object_type",
  "object_instance"
] as const
export type PointsListColumnName = (typeof pointsListColumnNames)[number]

/** One column of the points list, as `ot-gateway points schema` describes it. */
export const PointsListColumn = Schema.Struct({
  name: Schema.String,
  /** The rows it applies to: every row (`any`), or the rows of one protocol. */
  scope: Schema.Literals(["any", "modbus-tcp", "bacnet-ip"]),
  required: Schema.Boolean,
  description: Schema.String,
  default: Schema.optionalKey(Schema.Union([Schema.String, Schema.Number])),
  values: Schema.optionalKey(Schema.Array(Schema.String))
})
export type PointsListColumn = typeof PointsListColumn.Type

/**
 * The points list's format, for a page without a terminal: the template `ot-gateway points template` prints (CSV
 * to download and fill in), the same for one protocol (`--protocol`: only its rows and columns), the rules every
 * list follows, and its columns.
 */
export const PointsListFormat = Schema.Struct({
  version: Schema.Number,
  template: Schema.String,
  /** Absent from a gateway older than the page. */
  templates: Schema.optionalKey(Schema.Struct({ modbus: Schema.String, bacnet: Schema.String })),
  rules: Schema.Array(Schema.String),
  columns: Schema.Array(PointsListColumn)
})
export type PointsListFormat = typeof PointsListFormat.Type

export class SetupGroup extends HttpApiGroup.make("setup")
  /** A GET: the format is no secret and changes nothing, so it passes no edit guard. */
  .add(HttpApiEndpoint.get("pointsListFormat", "/api/points/format", { success: PointsListFormat }))
  .add(
    HttpApiEndpoint.post("testBroker", "/api/test/broker", {
      payload: Schema.Struct({
        text: CandidateText,
        /** A password typed into the form and not saved yet: this test logs in with it, and nothing keeps it. */
        password: Schema.optionalKey(BrokerPassword)
      }),
      success: BrokerTest,
      error: [EditingDisabled, TestBusy, TestInvalid]
    })
  )
  .add(
    HttpApiEndpoint.post("testRead", "/api/test/read", {
      payload: Schema.Struct({
        text: CandidateText,
        /** The device's index in the candidate's `devices`: a device being typed may not have a valid id yet. */
        device: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
        /** Indexes of its points to read; all of them (up to MAX_TEST_POINTS) when left out. */
        points: Schema.optionalKey(Schema.Array(Schema.Int))
      }),
      success: ReadTest,
      error: [EditingDisabled, TestBusy, TestInvalid]
    })
  )
  .add(
    HttpApiEndpoint.post("testWrite", "/api/test/write", {
      payload: Schema.Struct({
        device: Id,
        point: Id,
        /** A number in the point's unit, or true or false for an on/off point. */
        value: Schema.Union([Schema.Finite, Schema.Boolean])
      }),
      success: WriteTest,
      error: [EditingDisabled, TestBusy]
    })
  )
  .add(
    HttpApiEndpoint.post("discoverDevices", "/api/discover/devices", {
      payload: Schema.Struct({
        /** Ask this `ip` or `ip:port` only, instead of broadcasting: a device on another subnet or port. */
        address: Schema.optionalKey(Schema.String.pipe(Schema.check(Schema.isMaxLength(64)))),
        seconds: Schema.optionalKey(
          Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 1, maximum: DISCOVER_SECONDS.max })))
        )
      }),
      success: DiscoveredDevices,
      error: [EditingDisabled, TestBusy, TestInvalid, DiscoveryFailed]
    })
  )
  .add(
    HttpApiEndpoint.post("discoverObjects", "/api/discover/objects", {
      payload: Schema.Struct({
        instance: Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 0, maximum: 4_194_302 }))),
        /** Where it answered: `ip` or `ip:port`, as the device list gave it. */
        address: Schema.String.pipe(Schema.check(Schema.isMaxLength(64)))
      }),
      success: DiscoveredObjects,
      error: [EditingDisabled, TestBusy, TestInvalid, DiscoveryFailed]
    })
  )
  .add(
    HttpApiEndpoint.post("discoverModbus", "/api/discover/modbus", {
      payload: Schema.Struct({
        /** An address, a network, first and last, or several with commas; this machine's network when left out. */
        range: Schema.optionalKey(Schema.String.pipe(Schema.check(Schema.isMaxLength(255)))),
        /** `1`, `1,2,5` or `1-16`; 1, then 255 and 0, when left out. */
        unitIds: Schema.optionalKey(Schema.String.pipe(Schema.check(Schema.isMaxLength(64))))
      }),
      success: ScannedModbus,
      error: [EditingDisabled, TestBusy, TestInvalid, DiscoveryFailed]
    })
  )
  .add(
    HttpApiEndpoint.post("importCheck", "/api/import/check", {
      payload: ImportUpload,
      success: ImportCheck,
      error: [EditingDisabled, ConfigUnreadable]
    })
  )
  .add(
    HttpApiEndpoint.post("importApply", "/api/import/apply", {
      payload: Schema.Struct({ ...ImportUpload.fields, etag: Schema.String }),
      success: ImportApplied,
      error: [
        EditingDisabled,
        ImportInvalid,
        ConfigConflict,
        ConfigInvalid,
        ConfigUnreadable,
        ConfigWriteFailed,
        ConfigApplyFailed
      ]
    })
  ) {}
