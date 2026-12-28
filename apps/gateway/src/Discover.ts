/**
 * `main.ts --discover`: find the BACnet devices on the network and draft
 * their config, so nobody types object instances off a commissioning sheet.
 *
 * It broadcasts Who-Is through the config's `bacnet` settings, reads each
 * device's name and pollable objects (`describeDevice`), and prints
 * `{ "devices": [...] }` in the config's own shape on stdout: ids are slugs
 * of the object names, units QUDT where known, and nothing writable (a
 * write is a decision, not a default). Progress and failures go to stderr.
 *
 * When more than one address answers for the same device instance (two
 * devices commissioned with one instance number, or one device answering on
 * several addresses), the instance does not say which host is meant. Its
 * draft entry then has no `address` and no points, and a warning on stderr
 * names every address that answered, so that the operator takes the address
 * from a source they trust. One device on several networks of this machine
 * (a cable and Wi-Fi) is not that: see `oneDeviceOnSeveralNetworks`.
 *
 * A device already in the config with a fixed `address` is read at that
 * address, and its draft entry, under its config id, holds only the objects
 * it has no point for yet. One without an address is left out.
 */
import {
  type BacnetClient as LinkBacnetClient,
  type BacnetRequestError,
  type DiscoverOptions as ClientDiscoverOptions,
  type DescribedDevice,
  type DescribedObject,
  type DeviceAddress as LinkDeviceAddress,
  describeDevice,
  formatMac,
  type ForeignDeviceState,
  type FoundDevice as LinkFoundDevice,
  makeBacnetNetwork,
  makeDiscoveryCollector,
  MAX_CONFLICTS,
  MAX_DEVICES,
  MAX_OBJECTS,
  ObjectType,
  objectTypeNumber,
  parseDeviceAddress,
  parseMac,
  PropertyId
} from "@ot-gateway/bacnet"
import { monotonicMillis, parseConfig } from "@ot-gateway/core"
import type { BacnetDevice, BacnetScDevice, GatewayConfig, Network } from "@ot-gateway/core"
import { Console, Context, Effect, FileSystem, Result, Schema } from "effect"
import * as NetAddress from "effect/net/NetAddress"
import { writeAtomically } from "./TempFile.ts"
import { toCsv } from "./Csv.ts"
import { isEde } from "./Ede.ts"
import { printJson, shellArgument } from "./Output.ts"
import {
  alsoLimitedBroadcast,
  broadcastHost,
  broadcastsOf,
  type LanInterface,
  inSubnet,
  LIMITED_BROADCAST,
  networkOf,
  whoIsNetworks
} from "./Networks.ts"
import { appendToPointsList } from "./PointsListAppend.ts"
import { DRAFT_POLL_INTERVAL_MS, DRAFT_PUBLISH_INTERVAL_MS, draftPublishFor } from "./PublishDefaults.ts"
import { slugify } from "./Slug.ts"
import { plural } from "./Words.ts"
import { defaultConfigPath } from "./Import.ts"

/** Discovery here is BACnet/IP's: every address is an IP address and port. */
type BacnetClient = LinkBacnetClient<NetAddress.InetAddress>
type DeviceAddress = LinkDeviceAddress<NetAddress.InetAddress>
type FoundDevice = LinkFoundDevice<NetAddress.InetAddress>

export { slugify }

/**
 * How long Who-Is answers are collected at least, in seconds (`discover --wait`). Devices on one network answer
 * within a second; past this, discovery keeps listening while new devices still answer, a second at a time, so a
 * large site behind routers is not cut off, and stops after `MAX_LISTEN` whatever comes.
 */
export const LISTEN_SECONDS = 3
const QUIET = "1 second"
const MAX_LISTEN = "30 seconds"

/** Waiting for Who-Is answers, shown: a line on stderr by default, a spinner for a person (Ui.ts). */
export type WhoIsShown = (
  target: string,
  seconds: number
) => <E, R>(listen: Effect.Effect<ReadonlyArray<FoundDevice>, E, R>) => Effect.Effect<ReadonlyArray<FoundDevice>, E, R>

export const WhoIsProgress = Context.Reference<WhoIsShown>("@ot-gateway/gateway/WhoIsProgress", {
  defaultValue: () => (target, seconds) => (listen) =>
    Console.error(`Who-Is to ${target}, listening for ${seconds} seconds or longer while devices answer…`).pipe(
      Effect.andThen(listen)
    )
})

/** Where the operator should take a device's address from. */
const TRUSTED_SOURCE = "a source you trust (commissioning sheet, device display, DHCP reservation)"

/** Object names often repeat the device's ("Heat pump flow temp" on "Heat pump"); the topic has it already. */
const withoutPrefix = (slug: string, prefix: string) =>
  prefix !== "" && slug.startsWith(`${prefix}-`) ? slug.slice(prefix.length + 1) : slug

/**
 * A point's name without the device's name in front, whole words and any case ("Heat pump flow temperature" on
 * "Heat pump" is "Flow temperature"): the topic and the page name the device already. A symbol between the two
 * goes with it. The name as it is when that would leave nothing, or nothing that starts with a letter or digit.
 */
export const withoutDeviceName = (name: string, deviceName: string) => {
  const device = slugify(deviceName)
  if (device === "") return name
  const words = name.trim().split(/\s+/)
  // The longest prefix first, so a symbol after the device's name ("Heat pump ★ flow") goes with it.
  for (let end = words.length - 1; end >= 1; end--) {
    if (slugify(words.slice(0, end).join(" ")) !== device) continue
    const rest = words.slice(end).join(" ")
    if (/^[\p{L}\p{N}]/u.test(rest)) return capitalized(rest)
  }
  return name
}

/** `wanted`, or `wanted-<suffix>`, or that with a counter: whichever is not taken yet. */
const unique = (taken: Set<string>, wanted: string, suffix: string) => {
  let id = taken.has(wanted) ? `${wanted.slice(0, 63 - suffix.length)}-${suffix}` : wanted
  for (let n = 2; taken.has(id); n++) id = `${wanted.slice(0, 60 - suffix.length)}-${suffix}-${n}`
  taken.add(id)
  return id
}

/** Where a device to draft answered from, and every other source that answered for its instance. */
export type DraftDevice = DeviceAddress & {
  readonly instance: number
  readonly conflicts: ReadonlyArray<DeviceAddress>
}

/** One device for the draft: where it is, what it holds, and its config entry if it has one already. */
export interface DraftInput {
  readonly device: DraftDevice
  readonly described: DescribedDevice
  /** Already in the config: the draft keeps its id and address, and holds only objects it has no point for. */
  readonly configured?: BacnetDevice
}

/**
 * Where a device is, for the config: its address, and behind a router the router's address with the device's
 * network and MAC address there. Only when no other address answered for its instance.
 */
const whereOf = (device: DraftDevice): Pick<BacnetDevice, "address" | "network" | "mac"> => {
  if (device.conflicts.length > 0) return {}
  const host = NetAddress.formatHost(device.address)
  const address = device.address.port === 47808 ? host : `${host}:${device.address.port}`
  // A network number of 0 or 65535 names no network, and an empty MAC address no device: found by Who-Is then.
  if (device.network === undefined) return { address }
  const { network, address: mac } = device.network
  return network >= 1 && network <= 65_534 && mac.length >= 1 && mac.length <= 7
    ? { address, network, mac: formatMac(mac) }
    : {}
}

/** The objects a configured device has no point for; its points may name types by name or number. */
const notConfigured = (configured: Pick<BacnetDevice, "points">, objects: ReadonlyArray<DescribedObject>) =>
  objects.filter(
    (object) =>
      !configured.points.some(
        (point) =>
          point.instance === object.instance && objectTypeNumber(point.objectType) === ObjectType[object.objectType]
      )
  )

/** A BACnet device of the config, on either data link, as far as a draft of its other points needs it. */
type ConfiguredBacnet = Pick<BacnetDevice, "id" | "points" | "publish" | "pollIntervalMs">

/**
 * The id, interval and points of one device's draft, its id unique against `deviceIds` (which it joins): a device in
 * the config keeps its id and interval and gets only the objects it has no point for.
 */
const draftEntry = (
  instance: number,
  described: DescribedDevice,
  configured: ConfiguredBacnet | undefined,
  deviceIds: Set<string>
) => {
  const deviceSlug = slugify(described.name)
  const id = configured?.id ?? unique(deviceIds, deviceSlug || `device-${instance}`, String(instance))
  const pointIds = new Set(configured?.points.map((point) => point.id))
  const objects = configured === undefined ? described.objects : notConfigured(configured, described.objects)
  // New points of a device in the config are sent as its others are when it says how (its `publish`), or when it is
  // read less often than a drafted window, which may not be shorter than its interval.
  const drafted =
    configured === undefined ||
    (configured.publish === undefined && configured.pollIntervalMs <= DRAFT_PUBLISH_INTERVAL_MS)
  return {
    id,
    // A device in the config keeps its interval; only its new points are added.
    ...(configured === undefined ? { pollIntervalMs: DRAFT_POLL_INTERVAL_MS } : {}),
    points: objects.map((object) => {
      const fallback = `${object.objectType}-${object.instance}`
      return {
        id: unique(pointIds, withoutPrefix(slugify(object.name), deviceSlug) || fallback, String(object.instance)),
        name: object.name === "" ? fallback : printable(withoutDeviceName(object.name, described.name || id)),
        ...(object.description === undefined || printable(object.description).trim() === ""
          ? {}
          : { description: printable(object.description).trim() }),
        ...(object.unit === undefined ? {} : { unit: object.unit }),
        ...(drafted ? { publish: draftPublishFor(object.objectType, object.unit) } : {}),
        objectType: object.objectType,
        instance: object.instance
      }
    })
  }
}

/** The config draft for described devices, ids unique across them and against `existing`. */
export const draftDevices = (found: ReadonlyArray<DraftInput>, existing: ReadonlyArray<string> = []) => {
  const deviceIds = new Set(existing)
  return found.map(({ device, described, configured }) => {
    const where =
      configured === undefined
        ? whereOf(device)
        : {
            ...(configured.address === undefined ? {} : { address: configured.address }),
            ...(configured.network === undefined ? {} : { network: configured.network }),
            ...(configured.mac === undefined ? {} : { mac: configured.mac })
          }
    const { id, ...entry } = draftEntry(device.instance, described, configured, deviceIds)
    return { protocol: "bacnet-ip" as const, id, deviceInstance: device.instance, ...where, ...entry }
  })
}

/** One BACnet/SC device for the draft: its instance and VMAC, what it holds, and its config entry if it has one. */
export interface ScDraftInput {
  readonly instance: number
  readonly described: DescribedDevice
  readonly configured?: BacnetScDevice
}

/**
 * The config draft for BACnet/SC devices found through the hub: found by Who-Is there, as a VMAC may change when a
 * device restarts; one in the config keeps the vmac it has.
 */
export const draftScDevices = (found: ReadonlyArray<ScDraftInput>, existing: ReadonlyArray<string> = []) => {
  const deviceIds = new Set(existing)
  return found.map(({ instance, described, configured }) => {
    const { id, ...entry } = draftEntry(instance, described, configured, deviceIds)
    return {
      protocol: "bacnet-sc" as const,
      id,
      deviceInstance: instance,
      ...(configured?.vmac === undefined ? {} : { vmac: configured.vmac }),
      ...entry
    }
  })
}

/**
 * Text from the network as it may be printed to a terminal: every control and format character (C0, C1,
 * escape sequences, bidi overrides) and line or paragraph separator (U+2028, U+2029) becomes `?`. Also used by
 * `watch` for what the broker sends.
 */
export const withoutControls = (text: string) => text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "?")

/**
 * A device-supplied name as it may be printed to a terminal: anyone on the
 * LAN can answer Who-Is with any name, escape sequences included.
 */
export const printable = (name: string) => withoutControls(name).slice(0, 120)

/** Where an answer came from, as printed: its IP address and port, and its network behind a router. */
const sourceText = (source: DeviceAddress) =>
  printable(
    NetAddress.formatInet(source.address) +
      (source.network === undefined
        ? ""
        : ` (network ${source.network.network}, mac ${formatMac(source.network.address)})`)
  )

/** Name every address that answered for the device's instance, and say where its address must come from. */
const conflictWarning = (device: FoundDevice, configured: BacnetDevice | undefined) => {
  const advice =
    configured === undefined
      ? `Its draft entry has no address and no points. Take its address from ${TRUSTED_SOURCE}`
      : configured.address === undefined
        ? `It is in the config as ${configured.id}: set its address from ${TRUSTED_SOURCE}`
        : `It is in the config as ${configured.id} at ${configured.address}: check that address against ${TRUSTED_SOURCE}`
  return Console.error(
    `  device ${device.instance}: WARNING, more than one address answered for it: ` +
      [device, ...device.conflicts].map(sourceText).join(", ") +
      (device.conflicts.length >= MAX_CONFLICTS ? " and possibly more" : "") +
      `. Two devices may share instance ${device.instance}, or one device answers on several addresses. ` +
      `${advice}; the list only says which hosts to check.`
  )
}

const listedNote = (described: DescribedDevice) =>
  described.listed > MAX_OBJECTS ? ` (only the first ${MAX_OBJECTS} of ${described.listed} objects read)` : ""

/** Nothing read from a device: no name, no objects. */
const NOT_DESCRIBED: DescribedDevice = { name: "", listed: 0, objects: [] }

const skip = (instance: number, why: string) =>
  Console.error(`  device ${instance}: left out, ${why}`).pipe(Effect.as<ReadonlyArray<DraftInput>>([]))

/** Leave a device out, saying why, when reading it fails. */
const skipOnFailure =
  (instance: number) =>
  <R>(effect: Effect.Effect<ReadonlyArray<DraftInput>, BacnetRequestError, R>) =>
    effect.pipe(
      Effect.catchTags({
        BacnetTimeout: (error) => skip(instance, error.message),
        BacnetDeviceError: (error) => skip(instance, error.message),
        BacnetCodecError: (error) => skip(instance, error.message),
        BacnetSocketError: (error) => skip(instance, error.message),
        BacnetEncodeError: (error) => skip(instance, error.message)
      })
    )

/**
 * Describe one device that answered Who-Is, or say on stderr why not and
 * leave it out. One that several addresses answered for is not read from
 * any of them.
 */
const describeFound = (client: BacnetClient, device: FoundDevice, lans: ReadonlyArray<LanInterface>) =>
  Effect.gen(function* () {
    if (device.conflicts.length > 0) return [{ device, described: NOT_DESCRIBED }]
    const described = yield* describeDevice(client, device, device.instance)
    const network = networkOf(NetAddress.formatHost(device.address), lans)
    yield* Console.error(
      `  device ${device.instance} at ${NetAddress.formatInet(device.address)}${network === undefined ? "" : ` on ${network.name}`}: "${printable(described.name)}", ${plural(described.objects.length, "point")}` +
        listedNote(described)
    )
    return [{ device, described }]
  }).pipe(skipOnFailure(device.instance))

/** The client to ask a device at `address` (`ip` or `ip:port`) with: the one bound to its network, if any. */
type ClientFor = (address: string) => BacnetClient

/**
 * A Who-Is to each of `lans` from a socket bound to that network's own address, beside `main`, bound to every
 * interface: sent from `main`, a Who-Is to a link-local broadcast leaves macOS with another network's source address
 * (the Wi-Fi's), and a device on the cable answers there, or not at all. Each bound socket listens for the answers
 * to its own Who-Is; `main` listens for I-Am broadcasts on the BACnet port and sends the limited broadcast
 * (`limited`), and the Who-Is of any network whose socket could not be opened. The answers are merged by instance,
 * as one socket would have collected them, and `clientFor` asks each device from its own network's socket.
 */
export const whoIsOnEachNetwork = Effect.fn("Discover.whoIsOnEachNetwork")(function* (
  main: BacnetClient,
  settings: GatewayConfig["bacnet"],
  lans: ReadonlyArray<LanInterface>,
  limited: boolean,
  options: Omit<ClientDiscoverOptions, "broadcastAddresses" | "target">,
  network?: Pick<Network, "udp">
) {
  // A bindAddress the operator set keeps BACnet on that interface: every Who-Is goes from it, as before.
  const own = settings.bindAddress === "0.0.0.0" ? lans : []
  // One socket per interface and subnet: two addresses of one interface on one network share its broadcast, while two
  // interfaces with a link-local address each (169.254.255.255) are two networks.
  const subnets = own.filter(
    (lan, index) => own.findIndex((other) => other.name === lan.name && other.broadcast === lan.broadcast) === index
  )
  const opened = yield* Effect.forEach(subnets, (lan) =>
    Effect.map(
      // Only `main` registers with a BBMD as a foreign device: one registration, from the BACnet port.
      Effect.result(
        makeBacnetNetwork({ ...settings, bindAddress: lan.address, port: 0, foreignDevice: false }, network)
      ),
      (client) => ({ lan, client })
    )
  )
  const bound = opened.flatMap(({ lan, client }) => (Result.isSuccess(client) ? [{ lan, client: client.success }] : []))
  const unbound = [
    ...opened.flatMap(({ lan, client }) => (Result.isFailure(client) ? [lan] : [])),
    ...(own.length === 0 ? lans : [])
  ]
  yield* Effect.forEach(
    opened,
    ({ lan, client }) =>
      Result.isFailure(client)
        ? Console.error(`  ${lan.name}: no socket of its own (${client.failure.message}); asked from the BACnet port`)
        : Effect.void,
    { discard: true }
  )
  const asks = [
    {
      name: "the BACnet port",
      ask: main.discover({ ...options, broadcastAddresses: broadcastEndpoints(settings, unbound, limited) })
    },
    ...bound.map(({ lan, client }) => ({
      name: lan.name,
      ask: client.discover({ ...options, broadcastAddresses: broadcastEndpoints(settings, [lan], false) })
    }))
  ]
  const results = yield* Effect.all(
    asks.map(({ ask }) => Effect.result(ask)),
    { concurrency: "unbounded" }
  )
  // One network that cannot be asked (no route to the limited broadcast on a cable-only machine) does not lose the
  // others' answers; the discovery fails only when none could be asked.
  const failures = results.flatMap((result, index) =>
    Result.isFailure(result) ? [{ error: result.failure, name: asks[index]?.name ?? "" }] : []
  )
  const [first] = failures
  if (first !== undefined && failures.length === results.length) return yield* first.error
  yield* Effect.forEach(
    failures,
    ({ error, name }) =>
      Console.error(`  ${name}: the Who-Is could not be sent: ${error.message}; the others were asked`),
    { discard: true }
  )
  const collector = makeDiscoveryCollector<NetAddress.InetAddress>()
  for (const device of results.flatMap((result) => (Result.isSuccess(result) ? result.success : []))) {
    collector.add(device)
    for (const other of device.conflicts) {
      const { network: _, ...rest } = device
      collector.add(other.network === undefined ? { ...rest, address: other.address } : { ...rest, ...other })
    }
  }
  const clientFor: ClientFor = (address) => {
    const host = address.split(":")[0] ?? address
    return bound.find(({ lan }) => inSubnet(host, lan))?.client ?? main
  }
  return { devices: collector.devices(), clientFor }
})

/**
 * What a device says it is at one address: its name, vendor and model, or none when its device object does not answer
 * there or gives no name. The same at two addresses is one device; an empty name says nothing.
 */
const identityAt = (client: BacnetClient, target: DeviceAddress, instance: number) =>
  Effect.gen(function* () {
    const object = { objectType: ObjectType.device, instance }
    const read = (property: number) => Effect.result(client.readProperty(target, { object, property }))
    const name = yield* read(PropertyId["object-name"])
    if (Result.isFailure(name)) return undefined
    const [first] = name.success
    if (first?.type !== "character-string" || first.value === "") return undefined
    const vendor = yield* read(PropertyId["vendor-identifier"])
    const model = yield* read(PropertyId["model-name"])
    return {
      name: first.value,
      key: JSON.stringify([
        first.value,
        Result.isSuccess(vendor) ? vendor.success : null,
        Result.isSuccess(model) ? model.success : null
      ])
    }
  })

/**
 * `device` with the one address to read it at, when every address that answered for its instance is the same
 * device on another of this machine's networks: a Pi on a cable and on Wi-Fi answers a Who-Is on each. That holds
 * when each address is on a network of this machine and no two are on one (two devices on one network can share an instance by mistake, one device
 * has one address there), none is behind a router, and the device object of the instance answers at each address
 * with the same name (not empty), vendor and model. The address kept is the one on the network listed first
 * (`lanInterfaces`: wired before Wi-Fi by the interface's name, which macOS does not tell apart). Otherwise
 * `device` as it is, its conflicts for the operator to settle.
 */
export const oneDeviceOnSeveralNetworks = (
  clientFor: ClientFor,
  device: FoundDevice,
  lans: ReadonlyArray<LanInterface>
): Effect.Effect<FoundDevice> =>
  Effect.gen(function* () {
    if (device.conflicts.length === 0 || device.conflicts.length >= MAX_CONFLICTS) return device
    const all: ReadonlyArray<DeviceAddress> = [device, ...device.conflicts]
    if (all.some((each) => each.network !== undefined)) return device
    const on = all.map((each) => networkOf(NetAddress.formatHost(each.address), lans))
    // One on none of them came over a router: it is no second cable of a device here.
    if (on.includes(undefined) || new Set(on.map((lan) => lan?.name)).size !== all.length) return device
    const identities = yield* Effect.forEach(
      all,
      (each) => identityAt(clientFor(NetAddress.formatHost(each.address)), each, device.instance),
      { concurrency: 4 }
    )
    const keys = new Set(identities.map((identity) => identity?.key))
    if (identities.some((identity) => identity === undefined) || keys.size !== 1) return device
    const rank = (index: number) => {
      const lan = on[index]
      return lan === undefined ? lans.length : lans.indexOf(lan)
    }
    const best = all.reduce((kept, _, index) => (rank(index) < rank(kept) ? index : kept), 0)
    const chosen = all[best] ?? device
    const others = all.filter((each) => each !== chosen).map(sourceText)
    yield* Console.error(
      `  device ${device.instance}: answered at ${sourceText(chosen)} and ${others.join(", ")}, as "${printable(identities[0]?.name ?? "")}" with the same vendor and model at each: taken for one device on several networks of this machine, read at ${sourceText(chosen)}. Two devices with one instance and one name would look the same: ask each with --address when that may be so`
    )
    return { ...device, address: chosen.address, conflicts: [] }
  })

/** Describe a configured device at `address`, for the objects it has no point for yet; fails when it does not answer. */
const describeConfiguredAt = (client: BacnetClient, configured: BacnetDevice, address: string) =>
  Effect.gen(function* () {
    const instance = configured.deviceInstance
    const at = parseDeviceAddress(address)
    if (Result.isFailure(at)) return yield* skip(instance, at.failure)
    // One behind a router is asked through it, at its network and MAC address there.
    const mac = configured.mac === undefined ? undefined : parseMac(configured.mac)
    if (mac !== undefined && Result.isFailure(mac)) return yield* skip(instance, mac.failure)
    const device: DraftDevice = {
      address: at.success,
      ...(configured.network === undefined || mac === undefined
        ? {}
        : { network: { network: configured.network, address: mac.success } }),
      instance,
      conflicts: []
    }
    const described = yield* describeDevice(client, device, instance)
    const missing = notConfigured(configured, described.objects).length
    yield* Console.error(
      `  device ${instance}: in the config as ${configured.id}, read at ${address}: ` +
        (missing === 0
          ? "every object it lists has a point already"
          : `${plural(missing, "point")} not in the config yet, drafted under its id to merge into its points`) +
        listedNote(described)
    )
    return missing === 0 ? [] : [{ device, described, configured }]
  })

/** Describe a configured device at its fixed address, for the objects it has no point for yet. */
const describeConfigured = (client: BacnetClient, configured: BacnetDevice, address: string) =>
  describeConfiguredAt(client, configured, address).pipe(skipOnFailure(configured.deviceInstance))

/**
 * A configured device that answered Who-Is from another address than its own: asked at its own first, since a
 * device on two networks may answer a broadcast on the other one. Only when it does not answer there has it moved.
 * It has moved only when it answers a read there, not on its word alone. One whose points take commands is not read at
 * the new address: a person checks that address first.
 */
const describeMoved = (clientFor: ClientFor, configured: BacnetDevice, address: string, candidate: MovedDevice) =>
  Effect.gen(function* () {
    const there = yield* Effect.result(describeConfiguredAt(clientFor(address), configured, address))
    if (Result.isSuccess(there)) return { inputs: there.success, moved: [] }
    if (candidate.writable) {
      yield* Console.error(movedLine(candidate))
      return { inputs: [], moved: [candidate] }
    }
    const moved = yield* Effect.result(describeConfiguredAt(clientFor(candidate.to), configured, candidate.to))
    if (Result.isFailure(moved)) {
      yield* Console.error(
        `  device ${candidate.deviceInstance}: left out, ${candidate.id} answers neither at ${candidate.from}, its address in the config, nor at ${candidate.to}, where a Who-Is was answered for it`
      )
      return { inputs: [], moved: [] }
    }
    yield* Console.error(movedLine(candidate))
    return { inputs: moved.success, moved: [candidate] }
  })

/** Discovery could not run or find anything; `code` and `hint` (Codes.ts) where a known cause has them. */
export class DiscoverError extends Schema.TaggedError<DiscoverError>()("DiscoverError", {
  message: Schema.String,
  code: Schema.optionalKey(Schema.String),
  hint: Schema.optionalKey(Schema.String)
}) {}

export interface DiscoverOptions {
  /**
   * Ask the device at this `ip` or `ip:port` only, with a Who-Is sent to it rather than broadcast: for a device
   * on another subnet without a BBMD, or on a port other than 47808, whose address a device list gives.
   */
  readonly address?: string | undefined
  /** The config discover read: for an error that names the key to change there, and the import command it names. */
  readonly configPath?: string | undefined
  /** There was no config: the BACnet defaults were used, and the next step is `init --points`, not `import`. */
  readonly noConfig?: boolean | undefined
  /** How long to listen for answers at least, in seconds (`LISTEN_SECONDS` when undefined). */
  readonly wait?: number | undefined
  /**
   * This machine's networks (`lanInterfaces`). They name the network each device answered on, and with the config's
   * default broadcast (255.255.255.255) and no `address`, Who-Is goes to each one's broadcast instead: the limited
   * broadcast leaves through the default route's network only. None: the config's broadcast, as it is.
   */
  readonly lans?: ReadonlyArray<LanInterface> | undefined
  /** Ask only the network of this interface (`discover --interface eth0.20`); one `lans` does not have fails. */
  readonly interface?: string | undefined
  /** How the CLI was run, for the command an error names. */
  readonly command?: string | undefined
  /**
   * Register with the BBMD at this `ip` or `ip:port` as a foreign device for this discovery (`discover --bbmd`), as
   * `bacnet.bbmdAddress` with `bacnet.foreignDevice` does: for a machine on a subnet whose broadcast reaches no device.
   */
  readonly bbmd?: string | undefined
}

/** What stderr says about the foreign device registration a discovery asked with. */
export const foreignDeviceLine = (state: ForeignDeviceState, cli = "ot-gateway"): string | undefined => {
  switch (state._tag) {
    case "Off":
      return undefined
    case "Registered":
      return `  registered with the BBMD at ${state.bbmd} as a foreign device: Who-Is also went to its networks`
    case "Refused":
      return `  the BBMD at ${state.bbmd} refused the foreign device registration (${cli} explain bbmd-refused): it takes no foreign devices, or its table is full. Allow foreign devices in its settings, or give each device's address: discover --address ip[:port]`
    case "NoAnswer":
      return `  the BBMD at ${state.bbmd} did not answer the foreign device registration (${cli} explain bbmd-no-answer)${state.error === undefined ? "" : `: ${state.error}`}. Check that it is a BBMD, its address and port (47808 unless it says), and that no firewall drops UDP to it`
  }
}

/**
 * What `discover` asks with when there is no config yet: the BACnet/IP defaults (UDP 47808, broadcast to
 * 255.255.255.255), no devices. Site, building and broker are placeholders it never uses.
 */
export const discoveryDefaults = parseConfig(
  JSON.stringify({ site: "site", building: "building", mqtt: { url: "mqtt://localhost:1883" }, devices: [] })
)

/**
 * The BACnet/IP endpoint discovery asks from. When another program (a running gateway, the demo, a BACnet tool)
 * holds the configured port, a Who-Is sent to one address (`unicast`) goes out from a free port instead: the device
 * answers to the port the request came from. A broadcast cannot: devices may answer it on 47808 itself, so the error
 * says what to do.
 */
const openEndpoint = (
  config: GatewayConfig,
  network: Pick<Network, "udp"> | undefined,
  unicast: boolean,
  configPath: string | undefined,
  noConfig = false
) =>
  makeBacnetNetwork(config.bacnet, network).pipe(
    Effect.catchTag("BacnetSocketError", (error) =>
      Effect.gen(function* () {
        if (error.addressInUse !== true) return yield* error
        const port = `${config.bacnet.bindAddress}:${config.bacnet.port}`
        if (unicast) {
          yield* Console.error(`UDP ${port} is in use by another program; asking from a free port instead`)
          return yield* makeBacnetNetwork({ ...config.bacnet, port: 0 }, network)
        }
        return yield* new DiscoverError({
          message: noConfig
            ? `the BACnet/IP port ${port} is in use by another program (a running gateway, the demo, a BACnet tool). Stop it and discover again, or ask one device from a free port with --address ip[:port]`
            : `the BACnet/IP port ${port} is in use by another program (a running gateway, the demo, a BACnet tool). Stop it and discover again, or set "bacnet.port" in ${configPath ?? "the config"} to a free port (devices that answer a broadcast on 47808 are then only found with --address ip[:port])`
        })
      })
    )
  )

/**
 * The broadcast of each of `lans`, once each, on the port the config's broadcast names (47808 unless it says), and the
 * limited broadcast after them with `limited` (`alsoLimitedBroadcast`).
 */
export const broadcastEndpoints = (
  bacnet: Pick<GatewayConfig["bacnet"], "broadcastAddress">,
  lans: ReadonlyArray<LanInterface>,
  limited = false
): ReadonlyArray<NetAddress.InetAddress> => {
  const port = Result.match(parseDeviceAddress(bacnet.broadcastAddress), {
    onSuccess: (address) => address.port,
    onFailure: () => 47_808
  })
  const broadcasts = broadcastsOf(lans)
  return (limited && !broadcasts.includes(LIMITED_BROADCAST) ? [...broadcasts, LIMITED_BROADCAST] : broadcasts).flatMap(
    (broadcast) => {
      const parsed = parseDeviceAddress(`${broadcast}:${port}`)
      return Result.isSuccess(parsed) ? [parsed.success] : []
    }
  )
}

/** Where a Who-Is to `asked` went, for a person: `192.168.20.255 (eth0.20), 255.255.255.255 (the default route)`. */
export const whereAskedText = (asked: ReadonlyArray<LanInterface>, limited: boolean) =>
  [
    ...asked.map((lan) => `${lan.broadcast} (${lan.name})`),
    ...(limited ? [`${LIMITED_BROADCAST} (the default route)`] : [])
  ].join(", ")

/** What to try when no device answered: by where Who-Is went (one address, the networks of this machine, a broadcast). */
const nothingAnswered = (
  config: GatewayConfig,
  options: DiscoverOptions,
  asked: ReadonlyArray<LanInterface>,
  whereAsked: string
) => {
  const cli = options.command ?? "ot-gateway"
  if (options.address !== undefined) {
    return `No device answered at ${options.address}. Check the address and port, that BACnet/IP is on for the device, and that no firewall drops UDP to it or from it.`
  }
  if (asked.length > 0) {
    return `No device answered on ${asked.map((lan) => lan.name).join(", ")} (Who-Is to ${whereAsked}). Check that UDP ${config.bacnet.port} is not taken by another BACnet program on this machine, that the devices are on one of these networks (${cli} doctor network lists them and asks each), and that devices on other subnets have a BBMD (on a subnet without one, register with theirs: discover --bbmd ip[:port]). With a device's address from a device list: discover --address ip[:port].`
  }
  return options.noConfig === true
    ? `No device answered a broadcast to ${whereAsked}. Without a config, discover asks with the defaults: ${cli} doctor network shows this machine's networks, or ask one device: discover --address ip[:port].`
    : `No device answered the broadcast to ${whereAsked}. Check bacnet.broadcastAddress (${cli} doctor network says whether it is one of this machine's networks), that UDP ${config.bacnet.port} is not taken by another BACnet program on this machine, and that devices on other subnets have a BBMD (on a subnet without one, register with theirs: discover --bbmd ip[:port]). With a device's address from a device list: discover --address ip[:port].`
}

/**
 * A device the config has at a fixed address that answered from another one: its address changed (DHCP, or a
 * link-local address picked again after a reboot on a direct cable). `command` sets the new one.
 */
export interface MovedDevice {
  readonly id: string
  readonly deviceInstance: number
  /** The address in the config, where it no longer answers. */
  readonly from: string
  /** Where it answered now. */
  readonly to: string
  /**
   * Its points take commands: anyone on the LAN can answer for an instance, so a person checks `to` first, and
   * `config set` refuses to move it until its points are read-only (`points read-only`, then `allow-commands` again).
   */
  readonly writable: boolean
  /** `config set devices.<id>.address <to>`. */
  readonly command: string
}

/** `ip` and `ip:47808` are the same place. */
const endpointText = (address: string) => address.replace(/:47808$/, "")

/**
 * The devices in `configured` with a fixed address that answered alone, on this network, from another address. One
 * that several addresses answered for is left to the conflict warning, and one behind a router is not compared: the
 * address is its router's.
 */
export const movedDevices = (
  found: ReadonlyArray<DraftDevice>,
  configured: ReadonlyMap<number, BacnetDevice>,
  configPath?: string,
  command = "ot-gateway"
): ReadonlyArray<MovedDevice> =>
  found.flatMap((device) => {
    const known = configured.get(device.instance)
    // Behind a router the address is the router's: one that answers from another is left to its own read there.
    if (device.network !== undefined || known?.network !== undefined) return []
    const to = whereOf(device).address
    if (known?.address === undefined || to === undefined || endpointText(known.address) === endpointText(to)) return []
    const config =
      configPath === undefined || configPath === defaultConfigPath ? "" : ` --config=${shellArgument(configPath)}`
    return [
      {
        id: known.id,
        deviceInstance: device.instance,
        from: known.address,
        to,
        writable: known.points.some((point) => point.writable),
        command: `${command} config set devices.${known.id}.address ${to}${config}`
      }
    ]
  })

/** What stderr says about a device that moved: where it was, where it is, and the command that updates the config. */
const movedLine = (device: MovedDevice) =>
  `  device ${device.deviceInstance}: in the config as ${device.id} at ${device.from}, answered at ${device.to}: ` +
  `its address may have changed (DHCP, or a reboot on a direct cable). ${device.command} updates it` +
  (device.writable
    ? `, once its points are read-only: they take commands, so check that ${device.to} is that device against ${TRUSTED_SOURCE}, make them read-only (points read-only), set the address, and allow commands again`
    : `. Check first that ${device.to} is that device against ${TRUSTED_SOURCE}`)

/** How long one discovery goes on starting to read devices; each one has a limit of its own (`describeDevice`). */
export const READ_WITHIN_MS = 30 * 60_000

/** What reading one device that answered gave. */
interface ReadDevice {
  readonly inputs: ReadonlyArray<DraftInput>
  readonly moved: ReadonlyArray<MovedDevice>
}
const NOT_READ: ReadDevice = { inputs: [], moved: [] }

/**
 * The BACnet devices that answer: their draft `devices` entries and the name each gave, by instance, with progress
 * and warnings on stderr; through `network` instead of Node's in a simulation.
 */
export const discoverFound = (given: GatewayConfig, network?: Pick<Network, "udp">, options: DiscoverOptions = {}) =>
  Effect.gen(function* () {
    const bbmd = options.bbmd === undefined ? undefined : parseDeviceAddress(options.bbmd)
    if (bbmd !== undefined && Result.isFailure(bbmd)) {
      return yield* new DiscoverError({ message: `--bbmd takes ip or ip:port: ${bbmd.failure}` })
    }
    const config: GatewayConfig =
      options.bbmd === undefined
        ? given
        : { ...given, bacnet: { ...given.bacnet, bbmdAddress: options.bbmd, foreignDevice: true } }
    const target = options.address === undefined ? undefined : parseDeviceAddress(options.address)
    if (target !== undefined && Result.isFailure(target)) {
      return yield* new DiscoverError({ message: `--address takes ip or ip:port: ${target.failure}` })
    }
    if (options.interface !== undefined && options.address !== undefined) {
      return yield* new DiscoverError({
        message: `--interface asks every device on one network and --address one device: give one of them, not both`
      })
    }
    const lans = options.lans ?? []
    const asked = whoIsNetworks(config.bacnet, lans, options, options.command)
    if (Result.isFailure(asked)) return yield* asked.failure
    const limited = alsoLimitedBroadcast(asked.success, options)
    const broadcasts = broadcastEndpoints(config.bacnet, asked.success, limited)
    const client = yield* openEndpoint(
      config,
      network,
      target !== undefined,
      options.configPath,
      options.noConfig === true
    )
    const seconds = options.wait ?? LISTEN_SECONDS
    const shown = yield* WhoIsProgress
    const whereAsked =
      options.address ??
      (asked.success.length === 0 ? config.bacnet.broadcastAddress : whereAskedText(asked.success, limited))
    const window = { within: `${seconds} seconds`, quiet: QUIET, atMost: MAX_LISTEN } as const
    // Each network asked from its own address; one device asked, or the config's own broadcast, from the BACnet port.
    let clientFor: ClientFor = () => client
    const answered = yield* (
      target === undefined && asked.success.length > 0
        ? Effect.map(whoIsOnEachNetwork(client, config.bacnet, asked.success, limited, window, network), (each) => {
            clientFor = each.clientFor
            return each.devices
          })
        : client.discover({
            ...window,
            // To every network behind the address too: asked at a router, the devices behind it answer.
            ...(target === undefined ? {} : { target: { address: target.success }, everyNetworkBehind: true }),
            ...(broadcasts.length === 0 ? {} : { broadcastAddresses: broadcasts })
          })
    ).pipe(shown(whereAsked, seconds))
    const registration =
      target === undefined ? foreignDeviceLine(yield* client.foreignDevice, options.command) : undefined
    if (registration !== undefined) yield* Console.error(registration)
    // One device on two of this machine's networks (a cable and Wi-Fi) answers from each: one device, not two.
    const devices = yield* Effect.forEach(answered, (device) => oneDeviceOnSeveralNetworks(clientFor, device, lans), {
      concurrency: 4
    })
    if (devices.length === 0) yield* Console.error(nothingAnswered(config, options, asked.success, whereAsked))
    if (devices.length >= MAX_DEVICES) {
      yield* Console.error(
        `  only the first ${MAX_DEVICES} devices that answered are listed, and possibly more answered`
      )
    }
    const configured = new Map(
      config.devices.flatMap((device) => (device.protocol === "bacnet-ip" ? [[device.deviceInstance, device]] : []))
    )
    yield* Effect.forEach(
      devices.filter((device) => device.conflicts.length > 0),
      (device) => conflictWarning(device, configured.get(device.instance)),
      { discard: true }
    )
    const candidates = new Map(
      movedDevices(devices, configured, options.configPath, options.command).map((device) => [
        device.deviceInstance,
        device
      ])
    )
    const fresh = yield* Effect.filter(devices, (device) => {
      const known = configured.get(device.instance)
      if (known === undefined) return Effect.succeed(true)
      // One with a fixed address is read there, below.
      if (known.address !== undefined) return Effect.succeed(false)
      return Console.error(
        `  device ${device.instance}: already in the config as ${known.id}; with an address it is read there and its other points drafted`
      ).pipe(Effect.as(false))
    })
    const startedAt = yield* monotonicMillis
    /** Reads a device only while there is time left, so that many slow or made-up ones do not hold the command. */
    const inTime = <A, E, R>(instance: number, none: A, read: Effect.Effect<A, E, R>) =>
      Effect.gen(function* () {
        if ((yield* monotonicMillis) - startedAt < READ_WITHIN_MS) return yield* read
        yield* skip(
          instance,
          `the devices before it took ${READ_WITHIN_MS / 60_000} minutes: ask it alone with --address`
        )
        return none
      })
    const atAddress = [...configured.values()].flatMap((device) => {
      if (device.address === undefined) return []
      const candidate = candidates.get(device.deviceInstance)
      return [
        candidate === undefined
          ? inTime(
              device.deviceInstance,
              NOT_READ,
              Effect.map(describeConfigured(clientFor(device.address), device, device.address), (inputs) => ({
                inputs,
                moved: []
              }))
            )
          : inTime(device.deviceInstance, NOT_READ, describeMoved(clientFor, device, device.address, candidate))
      ]
    })
    const freshly = fresh.map((device) =>
      inTime(
        device.instance,
        NOT_READ,
        Effect.map(describeFound(clientFor(NetAddress.formatHost(device.address)), device, lans), (inputs) => ({
          inputs,
          moved: []
        }))
      )
    )
    // A few devices at once; the client keeps the requests within its invoke IDs and deadlines.
    const described: ReadonlyArray<ReadDevice> = yield* Effect.all([...freshly, ...atAddress], { concurrency: 4 })
    const moved = described.flatMap((each) => each.moved)
    const existing = config.devices.map((device) => device.id)
    const inputs = described.flatMap((each) => each.inputs)
    const drafts = draftDevices(inputs, existing)
    // The name each device gave, by instance, for the overview: the draft keeps only its slug as the id.
    const names = new Map(inputs.map(({ device, described: about }) => [device.instance, printable(about.name)]))
    // The network each device answered on, where its address is in one of this machine's subnets.
    const networks = new Map(
      inputs.flatMap(({ device }) => {
        const lan = networkOf(NetAddress.formatHost(device.address), lans)
        return lan === undefined ? [] : [[device.instance, lan] as const]
      })
    )
    return { drafts, names, networks, asked: asked.success, moved }
  }).pipe(Effect.scoped)

/**
 * The draft `devices` entries for the BACnet devices that answer, with progress and warnings on stderr; through
 * `network` instead of Node's in a simulation.
 */
export const discoverDrafts = (config: GatewayConfig, network?: Pick<Network, "udp">, options: DiscoverOptions = {}) =>
  Effect.map(discoverFound(config, network, options), (found) => found.drafts)

/** What a discovery found: the drafts, and the network each device answered on, by instance. */
export type Discovered = Effect.Success<ReturnType<typeof discoverFound>>

/** A device picked to save, as far as the broadcast it needs goes. */
interface PickedDevice {
  readonly protocol: string
  readonly deviceInstance?: number
  readonly address?: string | undefined
}

/** The instances of the BACnet devices without an address among `devices`: found by broadcast at run time. */
const unlocatedInstances = (devices: ReadonlyArray<PickedDevice>) =>
  devices.flatMap((device) =>
    device.protocol === "bacnet-ip" && device.address === undefined && device.deviceInstance !== undefined
      ? [device.deviceInstance]
      : []
  )

/**
 * The `bacnet.broadcastAddress` to write with `picked` devices: none when every BACnet device has its address (the
 * gateway asks it there). One without (behind a router, or claimed from several addresses) is found by Who-Is at run
 * time, through that one broadcast: the broadcast of the network it answered on, when every such device answered on
 * the same one, or of the only network asked. Otherwise none is written, and `warning` says why.
 *
 * `config` is the config saved into. Its broadcast is never changed behind its back: when it names its own and the
 * new devices need another, or when it has devices without an address of its own (found through the default route
 * today), nothing is written and `warning` says so.
 */
export const broadcastToSave = (
  picked: ReadonlyArray<PickedDevice>,
  found: { readonly networks: ReadonlyMap<number, LanInterface>; readonly asked: ReadonlyArray<LanInterface> },
  config?: {
    readonly bacnet: Pick<GatewayConfig["bacnet"], "broadcastAddress">
    readonly devices: ReadonlyArray<PickedDevice>
  }
): { readonly broadcast?: string; readonly warning?: string } => {
  const unlocated = unlocatedInstances(picked)
  if (unlocated.length === 0) return {}
  const on = unlocated.map((instance) => found.networks.get(instance))
  const names = new Set(on.map((lan) => lan?.name))
  const [only] = on
  const [asked] = found.asked
  const needed =
    only !== undefined && names.size === 1
      ? only.broadcast
      : asked !== undefined && found.asked.length === 1
        ? asked.broadcast
        : undefined
  const which = `${plural(unlocated.length, "device")} without an address (${unlocated.join(", ")})`
  if (needed === undefined) {
    if (found.asked.length <= 1) return {}
    return {
      warning: `${which} answered on more than one network, or on none of this machine's: at run time the gateway finds a device without an address through bacnet.broadcastAddress only, so set each one's address, or set bacnet.broadcastAddress to the broadcast of their network`
    }
  }
  if (config === undefined) return { broadcast: needed }
  const own = broadcastHost(config.bacnet.broadcastAddress)
  if (own === needed) return {}
  if (own !== LIMITED_BROADCAST) {
    return {
      warning: `${which} saved, but they answered on the network with broadcast ${needed}, and bacnet.broadcastAddress is ${config.bacnet.broadcastAddress}: the gateway will not find them through it, so set each one's address, or change bacnet.broadcastAddress`
    }
  }
  const picks = new Set(unlocated)
  const others = unlocatedInstances(config.devices).filter((instance) => !picks.has(instance))
  if (others.length > 0) {
    return {
      warning: `${which} answered on the network with broadcast ${needed}, and the config has ${plural(others.length, "device")} without an address already (${others.join(", ")}), found through the default route's network: bacnet.broadcastAddress stays as it is, so set the new devices' addresses, or set bacnet.broadcastAddress to ${needed} when every device is on that network`
    }
  }
  return { broadcast: needed }
}

type Draft = ReturnType<typeof draftDevices>[number]

/** One device discovery found, in a line a person reads before choosing: what it is and what it holds. */
export interface FoundOverview {
  /** The id it gets in the config: what `--save` takes, with its instance. */
  readonly id: string
  /** The name the device gave (`""` when it gave none, or was not read). */
  readonly name: string
  readonly deviceInstance: number
  /** Where it answered (behind a router, the router's address); null when more than one address answered for it. */
  readonly address: string | null
  /** Set for a device behind a BACnet router: the number of its network and its MAC address there. */
  readonly routed?: { readonly network: number; readonly mac: string }
  /** The interface of this machine whose network it answered on (`eth0`, `en7`), when its address is in one. */
  readonly network?: string
  /** The points it has that the config does not have yet: all of them for a device new to the config. */
  readonly points: number
  /** Those points by BACnet object type: `{ "analog-input": 4, "binary-value": 2 }`. */
  readonly objectTypes: Readonly<Record<string, number>>
  /** Whether the config has this device already (under this id): saving it adds only `points`. */
  readonly inConfig: boolean
  /** Why saving it adds nothing: every point is in the config, or there are none to read. */
  readonly note?: string
}

/** The overview of `drafts`: one entry per device, for an agent to show and ask which to keep. */
export const foundOverview = (
  drafts: ReadonlyArray<Draft>,
  names: ReadonlyMap<number, string>,
  configured: ReadonlySet<string> = new Set(),
  networks: ReadonlyMap<number, Pick<LanInterface, "name">> = new Map()
): ReadonlyArray<FoundOverview> =>
  drafts.map((draft) => {
    const objectTypes: Record<string, number> = {}
    for (const point of draft.points) objectTypes[point.objectType] = (objectTypes[point.objectType] ?? 0) + 1
    const network = networks.get(draft.deviceInstance)?.name
    return {
      id: draft.id,
      name: names.get(draft.deviceInstance) ?? "",
      deviceInstance: draft.deviceInstance,
      address: draft.address ?? null,
      ...(draft.network === undefined || draft.mac === undefined
        ? {}
        : { routed: { network: draft.network, mac: draft.mac } }),
      ...(network === undefined ? {} : { network }),
      points: draft.points.length,
      objectTypes,
      inConfig: configured.has(draft.id),
      ...(draft.points.length > 0
        ? {}
        : configured.has(draft.id)
          ? { note: "in the config already, with every point it lists" }
          : { note: "no points to read: it lists none, or more than one address answered" })
    }
  })

/** The overview as lines a person scans: one per device, its name, where it is and what it holds. */
export const overviewLines = (found: ReadonlyArray<FoundOverview>) =>
  found.map((device) => {
    const types = Object.entries(device.objectTypes)
      .map(([type, count]) => `${count} ${type}`)
      .join(", ")
    const name = device.name === "" || slugify(device.name) === device.id ? "" : ` "${device.name}"`
    const where =
      (device.address === null ? "" : ` at ${device.address}`) +
      (device.routed === undefined
        ? ""
        : `, behind it on network ${device.routed.network} at mac ${device.routed.mac}`) +
      (device.network === undefined ? "" : ` on ${device.network}`)
    return `${device.id}${name} (instance ${device.deviceInstance}${where}): ${plural(device.points, "point")}${types === "" ? "" : ` (${types})`}${device.note === undefined ? "" : `; ${device.note}`}`
  })

/**
 * The drafts `selection` names: `all` (every one with points), or ids and device instances separated by commas.
 * A device the config has with every point already (`configured`) is `unchanged`, not a mistake, so saving the same
 * selection twice works. Fails naming what matched nothing, with the ids there are, so a mistyped id never saves
 * less than was meant.
 */
export const selectDrafts = <
  D extends { readonly id: string; readonly deviceInstance: number; readonly points: ReadonlyArray<unknown> } = Draft
>(
  drafts: ReadonlyArray<D>,
  selection: string,
  configured: ReadonlySet<string> = new Set()
): Result.Result<{ readonly picked: ReadonlyArray<D>; readonly unchanged: ReadonlyArray<string> }, string> => {
  const saved = (draft: D) => draft.points.length === 0 && configured.has(draft.id)
  const usable = drafts.filter((draft) => draft.points.length > 0)
  const wanted = selection
    .split(",")
    .map((each) => each.trim())
    .filter((each) => each !== "")
  if (wanted.length === 0) {
    return Result.fail("--save takes all, or device ids or instances separated by commas")
  }
  if (wanted.length === 1 && wanted[0] === "all") {
    return Result.succeed({ picked: usable, unchanged: drafts.filter(saved).map((draft) => draft.id) })
  }
  const picked: Array<D> = []
  const unchanged: Array<string> = []
  const unknown: Array<string> = []
  const empty: Array<string> = []
  for (const each of wanted) {
    const draft = drafts.find((one) => one.id === each || String(one.deviceInstance) === each)
    if (draft === undefined) unknown.push(each)
    else if (saved(draft)) {
      if (!unchanged.includes(draft.id)) unchanged.push(draft.id)
    } else if (draft.points.length === 0) empty.push(draft.id)
    else if (!picked.includes(draft)) picked.push(draft)
  }
  const available = usable.map((draft) => `${draft.id} (${draft.deviceInstance})`).join(", ") || "none"
  if (unknown.length > 0) {
    return Result.fail(`no device found as ${unknown.join(", ")}; found: ${available}`)
  }
  if (empty.length > 0) {
    return Result.fail(
      `${empty.join(", ")} has no points to read, so it cannot be saved; found with points: ${available}`
    )
  }
  return Result.succeed({ picked, unchanged })
}

/**
 * What `discover --json` (and a pipe) print: the drafts as `{ "devices": [...] }`, ready to paste into the config,
 * with `found`, one overview entry per device to show before choosing, and `next`, the commands that save them.
 */
export const discoveredJson = (
  drafts: ReadonlyArray<Draft>,
  names: ReadonlyMap<number, string>,
  configured: ReadonlySet<string>,
  options: Pick<DiscoverOptions, "configPath" | "noConfig" | "address" | "interface" | "bbmd"> & {
    readonly command?: string | undefined
  } = {},
  networks: ReadonlyMap<number, Pick<LanInterface, "name">> = new Map(),
  moved: ReadonlyArray<MovedDevice> = []
) => {
  const cli = options.command ?? "ot-gateway"
  // The folder's config needs no naming; one device asked by address is asked the same way again.
  const config =
    (options.configPath === undefined || options.configPath === defaultConfigPath
      ? ""
      : ` ${shellArgument(options.configPath)}`) +
    (options.address === undefined ? "" : ` --address ${shellArgument(options.address)}`) +
    (options.interface === undefined ? "" : ` --interface ${shellArgument(options.interface)}`) +
    // Found through a BBMD, the devices are found again only through it.
    (options.bbmd === undefined ? "" : ` --bbmd ${shellArgument(options.bbmd)}`)
  const usable = drafts.filter((draft) => draft.points.length > 0)
  const save =
    usable.length === 0
      ? []
      : options.noConfig === true
        ? [
            `${cli} init . --site <site> --broker <url> --devices none`,
            `${cli} discover${options.bbmd === undefined ? "" : ` --bbmd ${shellArgument(options.bbmd)}`} --save all`
          ]
        : [
            `${cli} discover${config} --save all`,
            `${cli} discover${config} --save ${usable.map((draft) => draft.id).join(",")}`
          ]
  return {
    ok: true as const,
    devices: drafts,
    found: foundOverview(drafts, names, configured, networks),
    moved,
    next: save
  }
}

/** `ot-gateway discover`: the drafts on stdout, with the overview and the commands that save them. */
export const discover = (
  config: GatewayConfig,
  network?: Pick<Network, "udp">,
  options: DiscoverOptions & { readonly command?: string | undefined } = {}
) =>
  Effect.flatMap(discoverFound(config, network, options), ({ drafts, names, networks, moved }) =>
    printJson(
      discoveredJson(drafts, names, new Set(config.devices.map((device) => device.id)), options, networks, moved)
    )
  )

/** `text` with its first letter upper-cased ("flow temperature" → "Flow temperature"). */
const capitalized = (text: string) => {
  const [first = ""] = text
  return first.toUpperCase() + text.slice(first.length)
}

/**
 * A device-supplied point name as the list's `point` column, readable and with the point's id as its slug,
 * since import makes the id from it: the object name from the word where its id starts, so the device's name
 * in front ("Heat pump flow temperature" with id `flow-temperature`) is dropped as `draftDevices` drops it
 * from the id, first letter upper-cased ("Flow temperature"). Otherwise the id: a name made unique with a
 * suffix, or one whose words do not slug to the id. The name must start with a letter or digit, which keeps
 * out names that a spreadsheet would run as a formula (=, +, -, @, tab, CR): anyone on the LAN can answer Who-Is
 * with any name. A symbol between the device's name and the point's ("Heat pump ★ flow") is dropped with it.
 */
export const pointColumn = (point: { readonly id: string; readonly name: string }) => {
  const words = point.name.trim().split(/\s+/)
  for (let start = 0; start < words.length; start++) {
    const name = capitalized(words.slice(start).join(" "))
    if (/^[\p{L}\p{N}]/u.test(name) && slugify(name) === point.id) return name
  }
  return point.id
}

/**
 * The points list columns discover fills (PointsSchema.ts), in the schema's order. How each row is read and sent is
 * written out (`PublishDefaults.ts`: states on change, measurements read every 10 s and sent once a minute), so the
 * list shows it and where to change it.
 */
export const draftColumns = [
  "device",
  "point",
  "unit",
  "interval_s",
  "publish",
  "publish_s",
  "device_instance",
  "address",
  "object_type",
  "object_instance"
]

/** Whether a draft has a point whose object has a Description, which the list then has a column for. */
const anyDescribed = (drafts: ReadonlyArray<Draft>) =>
  drafts.some((draft) => draft.points.some((point) => point.description !== undefined))

/** Whether a draft is of a device behind a BACnet router, which has a network and a MAC address to write. */
const anyRouted = (drafts: ReadonlyArray<Draft>) => drafts.some((draft) => draft.network !== undefined)

/**
 * The columns of a list of `drafts`: `draftColumns`, with `description` after `point` when an object among them has
 * one, and `network` and `mac` after `address` when a device among them is behind a BACnet router. A site without
 * either keeps the shorter list.
 */
export const draftColumnsFor = (drafts: ReadonlyArray<Draft>) => {
  const described = anyDescribed(drafts)
  const routed = anyRouted(drafts)
  return draftColumns.flatMap((column) =>
    column === "point" && described
      ? [column, "description"]
      : column === "address" && routed
        ? [column, "network", "mac"]
        : [column]
  )
}

/** The drafts as points list rows, fields in the order of `draftColumnsFor(drafts)`. */
export const draftRows = (drafts: ReadonlyArray<Draft>) => {
  const described = anyDescribed(drafts)
  const routed = anyRouted(drafts)
  return drafts.flatMap((draft) =>
    draft.points.map((point) => [
      draft.id,
      pointColumn(point),
      ...(described ? [point.description ?? ""] : []),
      point.unit ?? "",
      draft.pollIntervalMs === undefined ? "" : String(draft.pollIntervalMs / 1000),
      point.publish?.mode ?? "",
      point.publish === undefined || point.publish.mode === "change" || point.publish.intervalMs === undefined
        ? ""
        : String(point.publish.intervalMs / 1000),
      String(draft.deviceInstance),
      draft.address ?? "",
      ...(routed ? [draft.network === undefined ? "" : String(draft.network), draft.mac ?? ""] : []),
      point.objectType,
      String(point.instance)
    ])
  )
}

/** The drafts as a points list (PointsSchema.ts): one row per object, to trim and import. */
export const draftPointsList = (drafts: ReadonlyArray<Draft>) => toCsv([draftColumnsFor(drafts), ...draftRows(drafts)])

/**
 * What `discover --points-list` wrote: the file; the devices and points discovery listed; how many of those points
 * were added to the file and how many were in it already (`--append` only, 0 otherwise); whether it appended;
 * and the command that imports the list into the config discover read, when it added rows.
 */
export interface PointsListWritten {
  readonly path: string
  readonly devices: number
  readonly points: number
  readonly added: number
  readonly skipped: number
  readonly appended: boolean
  readonly next?: string
}

/**
 * The command that adds the list at `listPath` to the config at `configPath`, both named, so it runs anywhere; `cli`
 * is how the CLI was run (`cliCommand`).
 */
export const importCommand = (listPath: string, configPath: string | undefined, cli = "ot-gateway") =>
  `${cli} import ${shellArgument(listPath)}${configPath === undefined ? "" : ` ${shellArgument(configPath)}`}`

/** What to run after a list is written: import it into the config, or with no config yet, start one from it. */
export const pointsListNext = (path: string, options: PointsListOptions) =>
  options.noConfig === true
    ? `${options.command ?? "ot-gateway"} init . --points ${shellArgument(path)}`
    : importCommand(path, options.configPath, options.command)

export interface PointsListOptions extends DiscoverOptions {
  /** How the CLI was run (`cliCommand`), for the import command it prints; `ot-gateway` when undefined. */
  readonly command?: string | undefined
  /** Add to the list at the path when there is one, instead of refusing to touch it. */
  readonly append?: boolean | undefined
}

/**
 * `ot-gateway discover --points-list <file>`: the drafts of devices not in the config yet, written as a points
 * list to trim, check and import. An existing file is left alone, unless `append` asks to add to it
 * (PointsListAppend.ts: rows it has already are skipped). None is written when discovery found nothing; that and
 * an existing file without `append` fail, so a script or agent never goes on with a list that is stale or
 * missing. The file is replaced in one step, never left half written.
 */
export const discoverToPointsList = Effect.fn("discoverToPointsList")(function* (
  config: GatewayConfig,
  path: string,
  network?: Pick<Network, "udp">,
  options: PointsListOptions = {}
) {
  const fs = yield* FileSystem.FileSystem
  const append = options.append === true
  // Read before asking the network, so a list that cannot be added to fails without waiting for answers.
  const existing = (yield* fs.exists(path))
    ? append
      ? yield* fs.readFileString(path)
      : yield* new DiscoverError({
          message: `${path} exists; add --append to add the devices found to it, give another file name, or move it away first. Nothing was written.`
        })
    : undefined
  if (existing !== undefined && isEde(existing)) {
    return yield* new DiscoverError({
      message: `${path} is an EDE file; turn it into a points list first (ot-gateway points from-ede ${path} > points.csv) and add to that. Nothing was written.`
    })
  }
  if (existing !== undefined) {
    const check = appendToPointsList(existing, draftColumns, [])
    if (Result.isFailure(check)) {
      return yield* new DiscoverError({ message: `${path}: ${check.failure}. Nothing was written.` })
    }
  }
  const configured = new Set(config.devices.map((device) => device.id))
  const drafts = yield* discoverDrafts(config, network, options)
  const fresh = drafts.filter((draft) => !configured.has(draft.id))
  if (fresh.length < drafts.length) {
    yield* Console.error(
      `  ${plural(drafts.length - fresh.length, "device")} already in the config are left out; discover without --points-list drafts their new objects`
    )
  }
  const points = fresh.reduce((total, draft) => total + draft.points.length, 0)
  if (points === 0) {
    return yield* new DiscoverError({
      message: `no points to list; ${path} was ${existing === undefined ? "not written" : "left as it was"}.`
    })
  }
  const next = pointsListNext(path, options)
  if (existing === undefined) {
    yield* writeAtomically(path, draftPointsList(fresh))
    yield* Console.error(
      `wrote ${plural(points, "point")} of ${plural(fresh.length, "device")} to ${path}. Delete the rows you do not need, then: ${next}`
    )
    const written: PointsListWritten = {
      path,
      devices: fresh.length,
      points,
      added: points,
      skipped: 0,
      appended: false,
      next
    }
    return written
  }
  const merged = appendToPointsList(existing, draftColumnsFor(fresh), draftRows(fresh))
  if (Result.isFailure(merged)) {
    return yield* new DiscoverError({ message: `${path}: ${merged.failure}. Nothing was written.` })
  }
  const { added, skipped } = merged.success
  if (added > 0) yield* writeAtomically(path, merged.success.text)
  yield* Console.error(
    `added ${plural(added, "point")}, skipped ${skipped} already in the list, to ${path}` +
      (added > 0 ? `. Delete the rows you do not need, then: ${next}` : "; it was left as it was")
  )
  const written: PointsListWritten = {
    path,
    devices: fresh.length,
    points,
    added,
    skipped,
    appended: true,
    ...(added > 0 ? { next } : {})
  }
  return written
})
