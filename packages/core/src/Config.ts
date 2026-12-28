/**
 * Gateway configuration. One JSON document describes the whole gateway, so it
 * can live in a file, in a database, or be edited by a web app.
 */
import { Effect, Schema, SchemaIssue, SchemaTransformation } from "effect"
import { jsonErrorMessage } from "./Text.ts"
import { BacnetPoint, Equipment, isPresentValue, ModbusPoint, Semantics, SimulatedPoint, Slug } from "./Point.ts"
import { maxTopicPrefixLength, TopicPrefix, topicPrefixOf } from "./Topic.ts"
import { Publish, publishOf, readIntervalMs, takesChangeOfValue, windowIntervalMs } from "./Publish.ts"

const pollIntervalMs = Schema.Int.pipe(
  Schema.check(Schema.isBetween({ minimum: 100, maximum: 86_400_000 })),
  Schema.withDecodingDefaultKey(Effect.succeed(5_000))
)

/**
 * Ids are topic segments, so two devices (or two points of one device) with
 * the same id would publish to the same topic. Each duplicate is reported at
 * its own path, naming the id.
 */
const uniqueIds = (what: "device" | "point" | "equipment") =>
  Schema.makeFilter<ReadonlyArray<{ readonly id: string }>>((items) => {
    const seen = new Set<string>()
    const duplicates: Array<Schema.FilterIssue> = []
    items.forEach((item, index) => {
      if (seen.has(item.id)) duplicates.push({ path: [index, "id"], issue: `duplicate ${what} id "${item.id}"` })
      seen.add(item.id)
    })
    return duplicates
  })

/** `deadband` is the short form of change mode, so a point that also has `publish` would say two things. */
const oneWayToPublish = Schema.makeFilter<ReadonlyArray<{ readonly deadband?: number; readonly publish?: Publish }>>(
  (points) =>
    points.flatMap((point, index) =>
      point.deadband !== undefined && point.publish !== undefined
        ? [
            {
              path: [index, "deadband"],
              issue: 'set the deadband inside publish ({ "mode": "change", "deadband": … }), not next to it'
            }
          ]
        : []
    )
)

/** A device's points: at least one, with unique ids. */
const pointsOf = <
  S extends Schema.Top & {
    readonly Type: { readonly id: string; readonly deadband?: number; readonly publish?: Publish }
  }
>(
  point: S
) => Schema.Array(point).pipe(Schema.check(Schema.isMinLength(1), uniqueIds("point"), oneWayToPublish))

/** How the device's points go out, unless a point says otherwise (default: every read). */
const devicePublish = Schema.optionalKey(Publish)

/**
 * A window shorter than the poll interval would close without a read in it, or send one value several times:
 * every publish interval, the device's and each point's, is at least the poll interval.
 */
const publishNotFasterThanPolling = Schema.makeFilter<{
  readonly pollIntervalMs: number
  readonly publish?: Publish
  readonly points: ReadonlyArray<{ readonly deadband?: number; readonly publish?: Publish }>
}>((device) => {
  const tooFast = (publish: Publish | undefined) => {
    const interval = publish === undefined ? undefined : windowIntervalMs(publish)
    return interval !== undefined && interval < device.pollIntervalMs
  }
  const issue = `is shorter than the device's pollIntervalMs (${device.pollIntervalMs}); read more often or send less often`
  return [
    ...(tooFast(device.publish) ? [{ path: ["publish", "intervalMs"], issue }] : []),
    ...device.points.flatMap((point, index) =>
      point.publish !== undefined && tooFast(publishOf(device.publish, point))
        ? [{ path: ["points", index, "publish", "intervalMs"], issue }]
        : []
    )
  ]
})

/**
 * What the device is, when it is one piece of equipment (a heat pump, a meter): its Brick class and Haystack tags. A
 * device with an `equipment` list describes each piece there instead. Never defaults for its points' own classes.
 */
const deviceSemantics = Schema.optionalKey(Semantics)

/** The equipment a device runs (two air handlers on one controller), each with an id unique within the device. */
const equipmentList = Schema.optionalKey(
  Schema.Array(Equipment).pipe(Schema.check(Schema.isMinLength(1), uniqueIds("equipment")))
)

/**
 * A device with an `equipment` list puts every point in one of them (`equip`); a device without one is itself the
 * equipment, so its points name none. Each point that breaks this is named at its own `equip`.
 */
const pointsInEquipment = Schema.makeFilter<{
  readonly equipment?: ReadonlyArray<{ readonly id: string }>
  readonly points: ReadonlyArray<{ readonly equip?: string }>
}>((device) => {
  const listed = device.equipment?.map((piece) => piece.id)
  const ids = listed?.join(", ") ?? ""
  return device.points.flatMap((point, index): ReadonlyArray<Schema.FilterIssue> => {
    const path = ["points", index, "equip"]
    if (listed === undefined) {
      return point.equip === undefined
        ? []
        : [{ path, issue: `names equipment "${point.equip}", but the device has no equipment list` }]
    }
    if (point.equip === undefined) {
      return [{ path, issue: `the device lists equipment, so every point names one of it (${ids})` }]
    }
    return listed.includes(point.equip)
      ? []
      : [{ path, issue: `"${point.equip}" is not in the device's equipment (${ids})` }]
  })
})

/** What a point belongs to, as its `$meta` says (`equip`): the piece of equipment it names, or else its device. */
export interface EquipOf {
  readonly id: string
  readonly name: string
  readonly semantics?: Semantics
}

/**
 * The equipment of each point of a device, by point id: the piece its `equip` names, or the device itself (its id
 * as the name, its own `semantics`) when it lists none.
 */
export const equipOfPoints = (device: {
  readonly id: string
  readonly semantics?: Semantics
  readonly equipment?: ReadonlyArray<Equipment>
  readonly points: ReadonlyArray<{ readonly id: string; readonly equip?: string }>
}): ReadonlyMap<string, EquipOf> => {
  const itself: EquipOf = {
    id: device.id,
    name: device.id,
    ...(device.semantics === undefined ? {} : { semantics: device.semantics })
  }
  const pieces = new Map((device.equipment ?? []).map((piece) => [piece.id, piece] as const))
  return new Map(
    device.points.map((point) => {
      const piece = point.equip === undefined ? undefined : pieces.get(point.equip)
      return [point.id, piece ?? itself] as const
    })
  )
}

/**
 * How long one polling cycle (reading the device, retries included, and
 * publishing its values) may take before it is abandoned as hung. Optional:
 * the default depends on `pollIntervalMs` (see `cycleTimeoutMs`), so it
 * cannot be a decoding default.
 */
const cycleTimeoutMsField = Schema.optionalKey(
  Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 1_000, maximum: 86_400_000 })))
)

/** The default cycle deadline: twice the poll interval, and at least the interval plus 30 s. */
export const defaultCycleTimeoutMs = (intervalMs: number): number => Math.max(2 * intervalMs, intervalMs + 30_000)

/** A device's cycle deadline: its `cycleTimeoutMs`, or the default for its poll interval. */
export const cycleTimeoutMs = (device: { readonly pollIntervalMs: number; readonly cycleTimeoutMs?: number }) =>
  device.cycleTimeoutMs ?? defaultCycleTimeoutMs(device.pollIntervalMs)

export const ModbusDevice = Schema.Struct({
  protocol: Schema.Literal("modbus-tcp"),
  id: Slug,
  host: Schema.NonEmptyString,
  port: Schema.Int.pipe(
    Schema.check(Schema.isBetween({ minimum: 1, maximum: 65_535 })),
    Schema.withDecodingDefaultKey(Effect.succeed(502))
  ),
  /** One byte on the wire (MBAP unit identifier); 255 or 1 for a plain TCP device, the slave id behind a bridge. */
  unitId: Schema.Int.pipe(
    Schema.check(Schema.isBetween({ minimum: 0, maximum: 255 })),
    Schema.withDecodingDefaultKey(Effect.succeed(1))
  ),
  pollIntervalMs,
  cycleTimeoutMs: cycleTimeoutMsField,
  publish: devicePublish,
  /**
   * Minimum pause between the end of one request and the start of the next
   * on this device's connection (default 0). Slow Modbus gateways and serial
   * bridges drop requests that arrive back to back; 50 to 200 ms helps.
   */
  requestGapMs: Schema.Int.pipe(
    Schema.check(Schema.isBetween({ minimum: 0, maximum: 10_000 })),
    Schema.withDecodingDefaultKey(Effect.succeed(0))
  ),
  /** Most registers one read asks for (default 125, the protocol's limit); some devices refuse longer reads. */
  maxRegistersPerRead: Schema.Int.pipe(
    Schema.check(Schema.isBetween({ minimum: 1, maximum: 125 })),
    Schema.withDecodingDefaultKey(Effect.succeed(125))
  ),
  /** Most coils or discrete inputs one read asks for (default 2000, the protocol's limit). */
  maxBitsPerRead: Schema.Int.pipe(
    Schema.check(Schema.isBetween({ minimum: 1, maximum: 2_000 })),
    Schema.withDecodingDefaultKey(Effect.succeed(2_000))
  ),
  semantics: deviceSemantics,
  equipment: equipmentList,
  points: pointsOf(ModbusPoint)
}).check(publishNotFasterThanPolling, pointsInEquipment)
export type ModbusDevice = typeof ModbusDevice.Type

const octet = "(25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)"
const ipv4 = `${octet}(\\.${octet}){3}`

/** A dotted IPv4 address. BACnet/IP is IPv4 only (Annex J). */
const Ipv4Address = Schema.String.pipe(Schema.check(Schema.isPattern(new RegExp(`^${ipv4}$`))))

/** A UDP or TCP port, 1 to 65535. */
const port = "(6553[0-5]|655[0-2]\\d|65[0-4]\\d\\d|6[0-4]\\d{3}|[1-5]\\d{4}|[1-9]\\d{0,3})"

/** An IPv4 address, optionally with a port: `192.168.1.20` or `192.168.1.20:47809`. */
const Ipv4Endpoint = Schema.String.pipe(Schema.check(Schema.isPattern(new RegExp(`^${ipv4}(:${port})?$`))))

const hexByte = "[0-9a-fA-F]{2}"

/**
 * A device's MAC address on a BACnet network behind a router (clause 6.2.2, DADR), as the points list and `discover`
 * write it: one byte in decimal (`12`, an MS/TP station), two to seven bytes in hex with colons (`00:1a:2b:3c:4d:5e`),
 * or `ip:port` for a device on another BACnet/IP network (six bytes).
 */
export const BacnetMac = Schema.String.pipe(
  Schema.check(Schema.isPattern(new RegExp(`^(${octet}|${hexByte}(:${hexByte}){1,6}|${ipv4}:${port})$`)))
)

export const BacnetDevice = Schema.Struct({
  protocol: Schema.Literal("bacnet-ip"),
  id: Slug,
  /** 22 bits on the wire (ASHRAE 135, clause 12.11.1); 4,194,303 means "any device". */
  deviceInstance: Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 0, maximum: 4_194_302 }))),
  /**
   * Fixed IPv4 address, with the port if it is not 47808. Without it the
   * device is found by broadcasting Who-Is; with it, Who-Is goes to that
   * address only (to learn the largest request the device accepts).
   */
  address: Schema.optionalKey(Ipv4Endpoint),
  /**
   * For a device behind a BACnet router (an MS/TP controller, a device on
   * another BACnet network): the number of its network, 1 to 65534, with
   * `mac`. `address` is then the router's. Without the two, a device at an
   * `address` is on the gateway's own BACnet/IP network.
   */
  network: Schema.optionalKey(Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 1, maximum: 65_534 })))),
  /** The device's MAC address on `network`: `12` (an MS/TP station, decimal), hex bytes with colons, or `ip:port`. */
  mac: Schema.optionalKey(BacnetMac),
  /** Use change-of-value subscriptions where the device supports them. */
  cov: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
  pollIntervalMs,
  cycleTimeoutMs: cycleTimeoutMsField,
  publish: devicePublish,
  semantics: deviceSemantics,
  equipment: equipmentList,
  points: pointsOf(BacnetPoint)
}).check(
  publishNotFasterThanPolling,
  pointsInEquipment,
  // Found by broadcast, a device is wherever an I-Am says it is, and anyone on the LAN can send one.
  // Reads from the wrong host are wrong values; writes to it are commands to someone else's equipment.
  Schema.makeFilter(
    (device) =>
      device.address !== undefined ||
      !device.points.some((point) => point.writable) || {
        path: ["address"],
        issue: "a device with writable points needs a fixed address, so a spoofed I-Am cannot redirect its writes"
      }
  ),
  // A network number alone names no device, a MAC alone no network, and the two reach nothing without their router.
  Schema.makeFilter(
    (device) =>
      (device.network === undefined) === (device.mac === undefined) || {
        path: [device.network === undefined ? "network" : "mac"],
        issue:
          "a device behind a BACnet router needs both: network (the number of its network) and mac (its address there)"
      }
  ),
  Schema.makeFilter(
    (device) =>
      device.network === undefined ||
      device.address !== undefined || {
        path: ["address"],
        issue: "a device behind a BACnet router (network and mac) needs address: the router's IP address"
      }
  )
)
export type BacnetDevice = typeof BacnetDevice.Type

/** A BACnet/SC VMAC (Annex AB.1.5.2): six bytes in hex with colons, `02:4f:a1:00:13:9c`. */
export const BacnetScVmac = Schema.String.pipe(
  Schema.check(
    Schema.isPattern(new RegExp(`^${hexByte}(:${hexByte}){5}$`)),
    // AB.1.5.2: all ones is the Local Broadcast VMAC, all zeros the unknown one; neither names a node.
    Schema.makeFilter(
      (vmac) =>
        !/^(ff:){5}ff$|^(00:){5}00$/i.test(vmac) ||
        "is the broadcast or the unknown VMAC, which name no node: give the node's own"
    )
  )
)

/**
 * A device on BACnet/SC (Annex AB): reached through the hub of `bacnet.sc`, by its VMAC. Above the data link it is
 * the same as a `bacnet-ip` device: the same points, objects, properties and change of value.
 */
export const BacnetScDevice = Schema.Struct({
  protocol: Schema.Literal("bacnet-sc"),
  id: Slug,
  /** 22 bits on the wire (ASHRAE 135, clause 12.11.1); 4,194,303 means "any device". */
  deviceInstance: Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 0, maximum: 4_194_302 }))),
  /**
   * The device's VMAC on the hub, when it keeps a fixed one. Without it the device is found by Who-Is through the
   * hub. Required when any point is writable: an I-Am through the hub may come from behind a BACnet router on it,
   * from a network without certificates, and would then take the writes.
   */
  vmac: Schema.optionalKey(BacnetScVmac),
  /** Use change-of-value subscriptions where the device supports them. */
  cov: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
  pollIntervalMs,
  cycleTimeoutMs: cycleTimeoutMsField,
  publish: devicePublish,
  semantics: deviceSemantics,
  equipment: equipmentList,
  points: pointsOf(BacnetPoint)
}).check(
  publishNotFasterThanPolling,
  pointsInEquipment,
  Schema.makeFilter(
    (device) =>
      device.vmac !== undefined ||
      !device.points.some((point) => point.writable) || {
        path: ["vmac"],
        issue:
          "a device with writable points needs a fixed vmac, so an I-Am relayed by a router on the hub cannot redirect its writes"
      }
  )
)
export type BacnetScDevice = typeof BacnetScDevice.Type

/** A device read over BACnet, on BACnet/IP or BACnet/SC. */
export type AnyBacnetDevice = BacnetDevice | BacnetScDevice

/** Whether a device is read over BACnet, on either data link. */
export const isBacnetDevice = (device: { readonly protocol: string }): device is AnyBacnetDevice =>
  device.protocol === "bacnet-ip" || device.protocol === "bacnet-sc"

export const SimulatorDevice = Schema.Struct({
  protocol: Schema.Literal("simulator"),
  id: Slug,
  pollIntervalMs,
  cycleTimeoutMs: cycleTimeoutMsField,
  publish: devicePublish,
  semantics: deviceSemantics,
  equipment: equipmentList,
  points: pointsOf(SimulatedPoint)
}).check(publishNotFasterThanPolling, pointsInEquipment)
export type SimulatorDevice = typeof SimulatorDevice.Type

export const Device = Schema.Union([ModbusDevice, BacnetDevice, BacnetScDevice, SimulatorDevice])
export type Device = typeof Device.Type

/**
 * The points the config asks to receive by change of value: a BACnet device's
 * present-value points while its `cov` is on, except those that publish on a
 * timer (`takesChangeOfValue`). Whether they do depends on the device, which
 * only the running gateway finds out; the others, and these while the device
 * does not notify, are polled every `pollIntervalMs`.
 */
export const covPointIds = (device: Device): ReadonlyArray<string> =>
  isBacnetDevice(device) && device.cov
    ? device.points
        .filter((point) => isPresentValue(point) && takesChangeOfValue(device.publish, point))
        .map((point) => point.id)
    : []

const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b))

/**
 * How often a device is read: its `pollIntervalMs`, or, when every point of it is sent as its value once per a
 * longer interval (a device of meters read for their reading at the minute, `readIntervalMs`), the longest tick
 * that still lands on the close of each of their windows. Its points are then all due on every tick it reads.
 */
export const deviceReadIntervalMs = (device: Device): number =>
  device.points.length === 0
    ? device.pollIntervalMs
    : device.points.map((point) => readIntervalMs(publishOf(device.publish, point), device.pollIntervalMs)).reduce(gcd)

/** Strings in the MQTT CONNECT packet are length-prefixed: keep them well inside the 65,535-byte limit. */
const ConnectString = Schema.NonEmptyString.pipe(Schema.check(Schema.isMaxLength(1_024)))

/** A file path in the config: whitespace around it is refused rather than trimmed, as for `mqtt.url`. */
const FilePath = Schema.NonEmptyString.pipe(
  Schema.check(Schema.makeFilter((path) => path.trim() === path || "must not start or end with whitespace"))
)

/**
 * TLS for an `mqtts://` broker beyond the defaults: a private CA to trust, and a client certificate for a broker
 * that asks for one (mutual TLS). Files, never inline PEM: a key in the config would be printed and saved with it.
 * Relative paths are resolved against the config's folder.
 */
export const MqttTls = Schema.Struct({
  /** PEM file with the CA certificates the broker's certificate is checked against, instead of the system's. */
  caFile: Schema.optionalKey(FilePath),
  /** PEM file with the gateway's client certificate (and its chain), for a broker that asks for one. */
  certFile: Schema.optionalKey(FilePath),
  /**
   * PEM file with the client certificate's private key, not encrypted. Left out, the key is read from `certFile`
   * (one file with both), which also lets the two be set one after the other.
   */
  keyFile: Schema.optionalKey(FilePath),
  /** The name the broker's certificate is checked against, when `mqtt.url` names the broker another way (an IP). */
  serverName: Schema.optionalKey(
    Schema.NonEmptyString.pipe(
      Schema.check(
        Schema.isMaxLength(253),
        // A name, not an address: an address is never sent as the server name (RFC 6066 §3) and needs no override.
        Schema.makeFilter(
          (name) =>
            (/^[A-Za-z0-9.-]+$/.test(name) && !/^[0-9.]+$/.test(name)) ||
            "must be a host name, such as broker.example.com"
        )
      )
    )
  )
}).check(
  Schema.makeFilter(
    (tls) =>
      tls.keyFile === undefined ||
      tls.certFile !== undefined || {
        path: ["keyFile"],
        issue: "needs certFile, the client certificate the key belongs to: set certFile first"
      }
  )
)
export type MqttTls = typeof MqttTls.Type

export const MqttSettings = Schema.Struct({
  /**
   * `mqtts://host:port` (TLS) or `mqtt://host:port`, without credentials (they
   * would be printed and logged with it). Whitespace around it is refused
   * rather than trimmed, so the URL that is checked is the one that is used.
   */
  url: Schema.NonEmptyString.pipe(
    Schema.check(
      Schema.makeFilter((url) => url.trim() === url || "must not start or end with whitespace"),
      Schema.makeFilter((url) => {
        const parsed = URL.parse(url)
        if (parsed === null) return "must be a URL, such as mqtts://broker.local:8883"
        if (parsed.protocol !== "mqtt:" && parsed.protocol !== "mqtts:") return "must start with mqtts:// or mqtt://"
        if (parsed.hostname === "") return "must name the broker's host, such as mqtts://broker.local:8883"
        return (
          (parsed.username === "" && parsed.password === "") ||
          "must not contain credentials; use mqtt.username and mqtt.passwordEnv"
        )
      })
    )
  ),
  clientId: Schema.optionalKey(ConnectString),
  username: Schema.optionalKey(ConnectString),
  /** Name of the environment variable holding the password. Never inline secrets. */
  passwordEnv: Schema.optionalKey(Schema.String),
  /**
   * The MQTT spoken: `auto` dials with MQTT 5 and falls back to 3.1.1 for a
   * broker that refuses it; `5` or `3.1.1` speak only that.
   */
  version: Schema.Literals(["auto", "5", "3.1.1"]).pipe(Schema.withDecodingDefaultKey(Effect.succeed("auto" as const))),
  /** A private CA and a client certificate for an `mqtts://` broker; see `MqttTls`. */
  tls: Schema.optionalKey(MqttTls)
}).check(
  // Certificates over mqtt:// would be read and never used: the connection they are meant to protect is not there.
  Schema.makeFilter(
    (mqtt) =>
      mqtt.tls === undefined ||
      URL.parse(mqtt.url)?.protocol !== "mqtt:" || {
        path: ["tls"],
        issue: "needs an mqtts:// url: mqtt:// has no TLS, so the certificates would not be used"
      }
  )
)
export type MqttSettings = typeof MqttSettings.Type

const loopbackIpv4 = new RegExp(`^127(\\.${octet}){3}$`)

/**
 * Hosts on this machine: `localhost`, 127.0.0.0/8 and `::1`. `URL` leaves the
 * host of an `mqtt:` URL as written (case included), except IPv6, which it
 * normalizes and keeps in brackets. Any other host is treated as remote.
 */
const isLoopbackHost = (hostname: string): boolean => {
  const host = hostname.toLowerCase()
  return host === "localhost" || host === "[::1]" || loopbackIpv4.test(host)
}

/**
 * The warning for a broker password that is sent without TLS: `passwordEnv`
 * set and an `mqtt://` URL to a host that is not this machine. MQTT carries
 * the password in the CONNECT packet, so only `mqtts://` keeps it encrypted
 * on the network. `undefined` when there is nothing to warn about.
 */
export const mqttPasswordWarning = (
  settings: Pick<MqttSettings, "url" | "username" | "passwordEnv">
): string | undefined => {
  if (settings.passwordEnv === undefined) return undefined
  const url = URL.parse(settings.url)
  if (url === null || url.protocol !== "mqtt:" || isLoopbackHost(url.hostname)) return undefined
  return "the MQTT password is sent unencrypted over mqtt://; use mqtts:// to encrypt it"
}

export const BufferSettings = Schema.Struct({
  /** SQLite file used for store-and-forward. */
  path: Schema.String,
  /** Rows kept before the oldest are dropped (default 1,000,000). */
  maxRows: Schema.Int.pipe(
    Schema.check(Schema.isGreaterThanOrEqualTo(1)),
    Schema.withDecodingDefaultKey(Effect.succeed(1_000_000))
  )
})
export type BufferSettings = typeof BufferSettings.Type

/** The on-device history of every read: raw for the last day, per minute for `retentionDays`. */
export const HistorySettings = Schema.Struct({
  /** SQLite file of the history; its own file, apart from the outbox. */
  path: Schema.String,
  /** Days of per-minute minimum, maximum and average kept (default 7). */
  retentionDays: Schema.Int.pipe(
    Schema.check(Schema.isBetween({ minimum: 1, maximum: 30 })),
    Schema.withDecodingDefaultKey(Effect.succeed(7))
  )
})
export type HistorySettings = typeof HistorySettings.Type

const hubUri = Schema.String.pipe(
  Schema.check(
    Schema.isMaxLength(2_048),
    Schema.makeFilter(
      (uri) =>
        (/^wss:\/\/[^\s/@#?]+(\/[^\s#]*)?$/.test(uri) && URL.canParse(uri)) ||
        "must be a hub's secure WebSocket URI, wss://host:port/path (BACnet/SC is TLS only, AB.7.4)"
    )
  )
)

/**
 * The gateway as a BACnet/SC node (Annex AB): a WebSocket over TLS 1.3 to the site's hub, both sides proving
 * themselves with certificates from the site's CA, shared by every `bacnet-sc` device. Files, never inline PEM;
 * relative paths are resolved against the config's folder.
 */
export const BacnetScSettings = Schema.Struct({
  /** The hub's URI, `wss://host:port/path`, as the site's integrator gives it. */
  primaryHubUri: hubUri,
  /** The failover hub, taken while the primary is gone; the gateway goes back to the primary when it is there. */
  failoverHubUri: Schema.optionalKey(hubUri),
  /** PEM file with the site's CA certificates, the issuer the hub's certificate must chain to. */
  caFile: FilePath,
  /** PEM file with the gateway's operational certificate (and its chain), issued by the site's CA. */
  certFile: FilePath,
  /** PEM file with the certificate's private key, not encrypted. Left out, the key is read from `certFile`. */
  keyFile: Schema.optionalKey(FilePath),
  /**
   * The gateway's device UUID (AB.1.5.3), the same for its whole life: `xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx`.
   * Left out, it is made from the site, building and gateway id, so it stays the same as long as they do.
   */
  uuid: Schema.optionalKey(
    Schema.String.pipe(
      Schema.check(Schema.isPattern(/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/))
    )
  ),
  /** A fixed VMAC for the gateway; a random one (AB.1.5.2) when left out, and always after the hub reports it taken. */
  vmac: Schema.optionalKey(BacnetScVmac),
  /**
   * How long the hub connection may stay quiet before the gateway sends a heartbeat (AB.6.3). The default, 60 s, is
   * the gateway's own choice, so that a hub that is gone is noticed within two minutes: a hub from which nothing
   * arrives for twice this is taken as gone, and the gateway connects again.
   */
  heartbeatTimeoutSeconds: Schema.Int.pipe(
    Schema.check(Schema.isBetween({ minimum: 10, maximum: 3_600 })),
    Schema.withDecodingDefaultKey(Effect.succeed(60))
  )
}).check(
  Schema.makeFilter(
    (sc) =>
      sc.failoverHubUri === undefined ||
      sc.failoverHubUri !== sc.primaryHubUri || {
        path: ["failoverHubUri"],
        issue: "is the primary hub again: name another hub, or leave failoverHubUri out"
      }
  )
)
export type BacnetScSettings = typeof BacnetScSettings.Type

/** The gateway's own BACnet/IP endpoint, shared by every `bacnet-ip` device. */
export const BacnetSettings = Schema.Struct({
  /**
   * Local IPv4 address to bind (default `0.0.0.0`, every interface). On
   * Linux a socket bound to one address does not receive broadcasts, so
   * devices that answer Who-Is with a broadcast I-Am are only found with
   * the default.
   */
  bindAddress: Ipv4Address.pipe(Schema.withDecodingDefaultKey(Effect.succeed("0.0.0.0"))),
  /**
   * This gateway's UDP port (default 47808, `0xBAC0`). Devices broadcast
   * I-Am to 47808, so on another port (to share the host with other BACnet
   * software) the gateway only hears devices that answer it directly.
   */
  port: Schema.Int.pipe(
    Schema.check(Schema.isBetween({ minimum: 1, maximum: 65_535 })),
    Schema.withDecodingDefaultKey(Effect.succeed(47_808))
  ),
  /**
   * Where Who-Is goes: the subnet's broadcast address, e.g. `192.168.1.255`,
   * port 47808 unless given (default `255.255.255.255`, which leaves through
   * the default route's interface only).
   */
  broadcastAddress: Ipv4Endpoint.pipe(Schema.withDecodingDefaultKey(Effect.succeed("255.255.255.255"))),
  /**
   * The BBMD on the gateway's subnet (Annex J.4), port 47808 unless given.
   * Only it may forward BACnet messages from other subnets to the gateway
   * (Forwarded-NPDU); without it, forwarded messages count only when they
   * come from the device they name. Anyone on the LAN can forge one, so a
   * forwarded answer or COV notification from any other host is dropped.
   */
  bbmdAddress: Schema.optionalKey(Ipv4Endpoint),
  /**
   * Register with `bbmdAddress` as a foreign device (Annex J.5.2, default
   * false): for a gateway on a subnet without a BBMD of its own (an isolated
   * VLAN, a VPN), whose broadcasts reach no device. The BBMD then passes the
   * gateway's Who-Is on to its networks and their broadcasts to the gateway.
   * The BBMD must accept foreign devices; one that refuses is logged.
   */
  foreignDevice: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  /**
   * How long the BBMD keeps a registration (default 300 s). The gateway
   * registers again at half of it, so one lost registration costs nothing.
   */
  foreignDeviceTtlSeconds: Schema.Int.pipe(
    Schema.check(Schema.isBetween({ minimum: 30, maximum: 65_535 })),
    Schema.withDecodingDefaultKey(Effect.succeed(300))
  ),
  /** How long to wait for an answer before resending (default 3 s). */
  requestTimeoutMs: Schema.Int.pipe(
    Schema.check(Schema.isBetween({ minimum: 100, maximum: 60_000 })),
    Schema.withDecodingDefaultKey(Effect.succeed(3_000))
  ),
  /** How often a request is resent after a timeout (default 2). */
  retries: Schema.Int.pipe(
    Schema.check(Schema.isBetween({ minimum: 0, maximum: 10 })),
    Schema.withDecodingDefaultKey(Effect.succeed(2))
  ),
  /**
   * Lifetime requested for change-of-value subscriptions (default 300 s,
   * clause 13.14.1.1.4). Each one is renewed at half its lifetime, so a
   * device that restarts and forgets its subscriptions is pushing again
   * within that half. Shorter lifetimes mean more renewal traffic.
   */
  covLifetimeSeconds: Schema.Int.pipe(
    Schema.check(Schema.isBetween({ minimum: 10, maximum: 86_400 })),
    Schema.withDecodingDefaultKey(Effect.succeed(300))
  ),
  /** BACnet/SC: the hub the `bacnet-sc` devices are reached through, and the gateway's certificate. */
  sc: Schema.optionalKey(BacnetScSettings)
}).check(
  Schema.makeFilter(
    (settings) =>
      !settings.foreignDevice ||
      settings.bbmdAddress !== undefined || {
        path: ["bbmdAddress"],
        issue: "foreignDevice needs bbmdAddress: the BBMD to register with"
      }
  )
)
export type BacnetSettings = typeof BacnetSettings.Type

/**
 * TLS for the status page on the network: the page is served over HTTPS on `bindAddress:port` of this block
 * (8443 by default), and plain HTTP stays on `127.0.0.1` at the page's own port, for this machine (the CLI, an
 * SSH tunnel). Files, never inline PEM; relative paths are resolved against the config's folder. A self-signed
 * certificate works: the browser asks once whether to trust it.
 */
export const StatusTls = Schema.Struct({
  /** PEM file with the page's certificate (and its chain). */
  certFile: FilePath,
  /** PEM file with the certificate's private key, not encrypted. */
  keyFile: FilePath,
  /** The HTTPS port. */
  port: Schema.Int.pipe(
    Schema.check(Schema.isBetween({ minimum: 1, maximum: 65_535 })),
    Schema.withDecodingDefaultKey(Effect.succeed(8443))
  )
})
export type StatusTls = typeof StatusTls.Type

/**
 * The local status page and its read-only API (`GET /api/status`). Off unless
 * the block is present. It listens on this machine only by default; set
 * `bindAddress` to `0.0.0.0` to open it to the LAN, where another machine must
 * sign in with the page password (`OT_GATEWAY_PAGE_PASSWORD`). It never takes commands.
 */
export const StatusSettings = Schema.Struct({
  bindAddress: Ipv4Address.pipe(Schema.withDecodingDefaultKey(Effect.succeed("127.0.0.1"))),
  port: Schema.Int.pipe(
    Schema.check(Schema.isBetween({ minimum: 1, maximum: 65_535 })),
    Schema.withDecodingDefaultKey(Effect.succeed(8080))
  ),
  /** The built web app (`apps/web/out`, the default). Without it only the API is served. */
  webRoot: Schema.optionalKey(Schema.NonEmptyString),
  /**
   * DNS names the page is opened by when it listens on the network, besides IP addresses and this machine's own
   * host name: any other name is refused (DNS rebinding). Unused on loopback.
   */
  hostNames: Schema.optionalKey(
    Schema.Array(
      Schema.String.pipe(
        Schema.check(
          Schema.isMaxLength(253),
          Schema.isPattern(/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*\.?$/i)
        )
      )
    ).pipe(Schema.check(Schema.isMaxLength(32)))
  ),
  /** HTTPS for the page on the network (StatusTls); plain HTTP then stays on 127.0.0.1 only. */
  tls: Schema.optionalKey(StatusTls)
}).check(
  Schema.makeFilter(
    (status) =>
      status.tls === undefined ||
      status.tls.port !== status.port || {
        path: ["tls", "port"],
        issue: "must differ from status.port: plain HTTP stays there, on 127.0.0.1"
      }
  )
)
export type StatusSettings = typeof StatusSettings.Type

/**
 * Public test brokers: anyone can subscribe to every topic on them, and publish to any. They are for seeing the
 * gateway work (`ot-gateway demo --public`), so a config that names one may only have devices on this machine,
 * which are simulated; a device in a building would publish its data to the internet and take commands from it.
 */
export const publicTestBrokers: ReadonlySet<string> = new Set([
  "test.mosquitto.org",
  "broker.hivemq.com",
  "broker.emqx.io",
  "mqtt.eclipseprojects.io"
])

/** The public test broker an MQTT URL names, if it does, also as a full name with its final dot (`host.`). */
const publicTestBrokerOf = (url: string): string | undefined => {
  const host = URL.parse(url)?.hostname.toLowerCase().replace(/\.$/, "")
  return host !== undefined && publicTestBrokers.has(host) ? host : undefined
}

/** What the outbox of a public test broker has behind the name of the site's own. */
export const publicBrokerSuffix = "-public-broker"

/**
 * The file the outbox is kept in: `buffer.path`, and beside it `<buffer.path>-public-broker` while the config names a
 * public test broker. What waits for the site's own broker is never sent to a public one, and it stays where the
 * gateway finds it once the config names the own broker again, however the run before ended.
 */
export const outboxPath = (url: string, path: string) => {
  if (publicTestBrokerOf(url) === undefined || path === ":memory:" || path.startsWith("file::memory:")) return path
  // SQLite also takes a `file:` URI, whose parameters follow the name.
  const query = path.startsWith("file:") ? path.indexOf("?") : -1
  const end = query === -1 ? path.length : query
  return `${path.slice(0, end)}${publicBrokerSuffix}${path.slice(end)}`
}

const onThisMachine = (host: string) => host === "localhost" || host === "::1" || loopbackIpv4.test(host)

const isOnThisMachine = (device: Device) =>
  device.protocol === "simulator" ||
  (device.protocol === "modbus-tcp"
    ? onThisMachine(device.host)
    : device.protocol === "bacnet-ip" &&
      device.address !== undefined &&
      onThisMachine(device.address.split(":")[0] ?? ""))

const publicBrokerOnlyForLocalDevices = Schema.makeFilter<{
  readonly mqtt: { readonly url: string }
  readonly devices: ReadonlyArray<Device>
}>((config) => {
  const host = publicTestBrokerOf(config.mqtt.url)
  if (host === undefined) return []
  return config.devices.flatMap((device, index) =>
    isOnThisMachine(device)
      ? []
      : [
          {
            path: ["devices", index],
            issue: `${host} is a public test broker: anyone can read and write there, so it only takes simulated devices on this machine. Use your own broker for "${device.id}".`
          }
        ]
  )
})

/** The prefix with the site and building in it stays as short as the template must be: a long name repeated could not. */
const resolvedPrefixFits = Schema.makeFilter<{
  readonly site: string
  readonly building: string
  readonly topicPrefix?: string
}>((config) =>
  topicPrefixOf(config).length <= maxTopicPrefixLength
    ? []
    : [
        {
          path: ["topicPrefix"],
          issue: `with the site and building in it, the prefix is ${topicPrefixOf(config).length} characters, more than ${maxTopicPrefixLength}`
        }
      ]
)

/** A `bacnet-sc` device is reached through the hub of `bacnet.sc`, so it needs one. */
const scDevicesNeedHub = Schema.makeFilter<{
  readonly bacnet: { readonly sc?: unknown }
  readonly devices: ReadonlyArray<Device>
}>((config) =>
  config.bacnet.sc !== undefined
    ? []
    : config.devices.flatMap((device, index) =>
        device.protocol === "bacnet-sc"
          ? [
              {
                path: ["devices", index, "protocol"],
                issue: `"${device.id}" is on BACnet/SC, which needs bacnet.sc: the hub's URI and the gateway's certificate`
              }
            ]
          : []
      )
)

export const GatewayConfig = Schema.Struct({
  site: Slug,
  building: Slug,
  /**
   * The topic levels before `device/point` (MQTT contract 2.0), a template that may use `{site}` and `{building}`.
   * Absent: `v1/{site}/{building}`. Values, `$meta`, health and commands all sit under it (Topic.ts).
   */
  topicPrefix: Schema.optionalKey(TopicPrefix),
  /** This gateway within the building (default `main`). Its health topic is `{prefix}/$gateway/<id>/health`. */
  id: Slug.pipe(Schema.withDecodingDefaultKey(Effect.succeed("main"))),
  /** How often the retained health message is refreshed (default 60 s). */
  healthIntervalMs: Schema.Int.pipe(
    Schema.check(Schema.isBetween({ minimum: 1_000, maximum: 3_600_000 })),
    Schema.withDecodingDefaultKey(Effect.succeed(60_000))
  ),
  mqtt: MqttSettings,
  buffer: Schema.optionalKey(BufferSettings),
  history: Schema.optionalKey(HistorySettings),
  status: Schema.optionalKey(StatusSettings),
  bacnet: BacnetSettings.pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
  devices: Schema.Array(Device).pipe(Schema.check(uniqueIds("device")))
}).pipe(Schema.check(publicBrokerOnlyForLocalDevices, resolvedPrefixFits, scDevicesNeedHub))
export type GatewayConfig = typeof GatewayConfig.Type

/**
 * JSON text to a value. Unlike `Schema.fromJsonString`, a syntax error says where
 * it is (line and column), and unlike `JSON.parse`, it quotes none of the text.
 */
const JsonText = Schema.String.pipe(
  Schema.decodeTo(
    Schema.Unknown,
    SchemaTransformation.transformEffect({
      decode: (text: string) =>
        Effect.try({
          try: (): unknown => JSON.parse(text),
          catch: () => new SchemaIssue.InvalidValue({ message: jsonErrorMessage(text) })
        }),
      encode: (value: unknown) => Effect.succeed(JSON.stringify(value))
    })
  )
)

/**
 * Decode and validate a config from a JSON string. A key the schema does not
 * know fails decoding, so a typo (`intervall`) is reported instead of
 * silently falling back to the default. Every problem is reported at once,
 * each with its path, so a config with three mistakes takes one fix, not three.
 */
export const parseConfig = Schema.decodeUnknownEffect(JsonText.pipe(Schema.decodeTo(GatewayConfig)), {
  onExcessProperty: "error",
  errors: "all"
})
