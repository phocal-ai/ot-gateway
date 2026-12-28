/**
 * `ot-gateway debug export <folder>`: a copy of a debug recording (`DebugRecording.ts`) that can leave the building,
 * for an issue, a developer or an agent elsewhere. The recording stays as it is; the copy goes beside it as
 * `<folder>-shared`, and the key from placeholders back to the site's own names stays in the recording
 * (`export-map.json`), so a finding about `device-2` can be looked up on this machine.
 *
 * What the copy changes, in every file:
 *
 *   names      the site, the building, the gateway's id, the broker's host and login, every device's and point's id,
 *              name, host and MAC, from the config and those applied while it recorded: `site-1`, `device-2`, `point-7`, `name-3` (whole words in any case, in values, never in a
 *              record's keys)
 *   addresses  every IPv4 address, to 198.18.0.0/15 (RFC 2544) with its last byte kept: one /24 of the site
 *              becomes one /24 of the copy, so which devices share a subnet still shows (0.0.0.0, broadcast,
 *              loopback, link-local and masks stay); in bacnet.pcap, in the hex of frames.ndjson and in a routed
 *              device's MAC too, where a BVLC or NPDU carries one
 *   text       every character string in a BACnet frame (object names, descriptions, locations, a vendor's name,
 *              text under a service's own context tag), as `*` of the same length, so the frames still decode; a
 *              segment of a segmented answer whole; and all of a datagram the layout cannot follow
 *   host       the machine's name and IPv6 addresses, and in a path under a home folder the user's name and
 *              every folder but the last (`/Users/user/…/data/history.sqlite`)
 *   secrets    what the recording redacted already (the config's, a URL's login), once more
 *
 * What it cannot know stays: a value a device sent as text in a log line, a name typed into a note. Read the copy
 * before it goes; the command ends by looking for every name and address it replaced in what it wrote (any case,
 * keys too, and the pcap's headers), and fails when one is left.
 */
import { topicPrefixOf } from "@ot-gateway/core"
import { Effect, FileSystem } from "effect"
import { randomBytes } from "node:crypto"
import { basename, join } from "node:path"
import { apduLayout, BLANK, blankCharacterStrings, frameLayout, fromHex, toHex } from "./DebugFrames.ts"
import { DebugFailed, parseLines, readManifest } from "./DebugAnalyze.ts"
import { localIsoTime } from "./Output.ts"
import { appendOwnFile, ownFilesOnly } from "./SafeFile.ts"
import { redactText } from "./Support.ts"
import { writeAtomically } from "./TempFile.ts"

const IPV4 = /(?<![\d.])(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?![\d]|\.\d)/g

/** Addresses that say nothing about a site: unspecified, broadcast, loopback, link-local, and netmasks. */
const keepsAddress = (octets: ReadonlyArray<number>) => {
  const [a = 0, b = 0] = octets
  return a === 0 || a === 255 || a === 127 || (a === 169 && b === 254) || octets.every((octet) => octet === 255)
}

/** The `at`th /24 of 198.18.0.0/15. */
const benchmarkPrefix = (at: number) => `198.${18 + ((at >> 8) & 1)}.${at & 0xff}`

/**
 * A consistent pseudonym for each IPv4 address: each /24 the site uses becomes the next 198.18.x (RFC 2544's range), its last byte kept,
 * so the copy shows which devices share a subnet and which are the broadcast address.
 */
export const makeAddressMap = () => {
  const prefixes = new Map<string, string>()
  const used = new Map<string, string>()
  let next = 0
  const map = (octets: ReadonlyArray<number>): ReadonlyArray<number> => {
    if (octets.length !== 4 || octets.some((octet) => octet > 255) || keepsAddress(octets)) return octets
    const prefix = octets.slice(0, 3).join(".")
    let mapped = prefixes.get(prefix)
    if (mapped === undefined) {
      // RFC 2544's benchmarking range (198.18.0.0/15), which no building network uses, so a placeholder is never an
      // address of the site; and never one of the site's own prefixes even so.
      do mapped = benchmarkPrefix(next++)
      while (prefixes.has(mapped) && next < 512)
      prefixes.set(prefix, mapped)
    }
    const result = [...mapped.split(".").map(Number), octets[3] ?? 0]
    used.set(octets.join("."), result.join("."))
    return result
  }
  const text = (value: string) =>
    value.replace(IPV4, (match, a: string, b: string, c: string, d: string) => {
      const octets = [a, b, c, d].map(Number)
      return octets.some((octet) => octet > 255) ? match : map(octets).join(".")
    })
  return { map, text, used: () => new Map(used) }
}

export type AddressMap = ReturnType<typeof makeAddressMap>

/**
 * A datagram as the shared copy holds it: its addresses moved, its character strings blanked. What its layout does
 * not reach (not BACnet/IP, a vendor's own message, a reserved PDU type) may hold anything, so it is blanked whole,
 * and `unread` says so.
 */
export const sharePayload = (payload: Uint8Array, addresses: AddressMap) => {
  const copy = Uint8Array.from(payload)
  const blankFrom = (at: number, strings = 0) => {
    const unread = at < copy.length
    copy.fill(BLANK, Math.min(at, copy.length))
    return { payload: copy, strings, unread }
  }
  const layout = frameLayout(copy)
  if (layout === undefined) return blankFrom(0)
  for (const at of layout.addresses) copy.set(addresses.map(Array.from(copy.subarray(at, at + 4))), at)
  if (layout.unknown !== undefined) return blankFrom(layout.unknown)
  if (layout.apdu === undefined) return { payload: copy, strings: 0, unread: false }
  const apdu = apduLayout(copy, layout.apdu)
  if (apdu === undefined) return blankFrom(layout.apdu + 1)
  // The PDUs without values are 3 bytes, a segment's acknowledgement 4.
  if (apdu.tags === undefined) return blankFrom(layout.apdu + (apdu.kind === "SegmentAck" ? 4 : 3))
  return { payload: copy, strings: blankCharacterStrings(copy, apdu.tags, apdu.segmented).strings, unread: false }
}

/**
 * The pcap of a recording made shareable, in place (it can be hundreds of MB: no second copy): each IPv4/UDP packet's
 * addresses moved (with its header checksum, and its UDP checksum set to 0, which IPv4 allows), its payload as
 * `sharePayload` makes it; any other packet, which the recorder never writes, zeroed whole.
 */
export const sharePcap = (pcap: Uint8Array, addresses: AddressMap) => {
  const view = new DataView(pcap.buffer, pcap.byteOffset, pcap.byteLength)
  let at = 24
  while (at + 16 <= pcap.length) {
    const length = view.getUint32(at + 8, true)
    const packet = at + 16
    if (packet + length > pcap.length) {
      // A record cut short (the recording stopped mid-write): left out.
      return pcap.subarray(0, at)
    }
    const header = ((pcap[packet] ?? 0) & 0x0f) * 4
    const ipv4Udp = (pcap[packet] ?? 0) >> 4 === 4 && header >= 20 && pcap[packet + 9] === 17
    if (ipv4Udp && length >= header + 8) {
      pcap.set(addresses.map(Array.from(pcap.subarray(packet + 12, packet + 16))), packet + 12)
      pcap.set(addresses.map(Array.from(pcap.subarray(packet + 16, packet + 20))), packet + 16)
      view.setUint16(packet + 10, 0)
      view.setUint16(packet + 10, ipChecksum(pcap.subarray(packet, packet + header)))
      view.setUint16(packet + header + 6, 0)
      const payload = pcap.subarray(packet + header + 8, packet + length)
      payload.set(sharePayload(payload, addresses).payload)
    } else {
      pcap.fill(0, packet, packet + length)
    }
    at = packet + length
  }
  return pcap
}

/** The site's addresses still in a shared pcap's IP headers: none, unless something went wrong. */
const pcapLeftovers = (pcap: Uint8Array, originals: ReadonlySet<string>) => {
  const view = new DataView(pcap.buffer, pcap.byteOffset, pcap.byteLength)
  const found = new Set<string>()
  for (let at = 24; at + 16 <= pcap.length;) {
    const length = view.getUint32(at + 8, true)
    const packet = at + 16
    if (packet + 20 <= pcap.length) {
      for (const offset of [12, 16]) {
        const address = Array.from(pcap.subarray(packet + offset, packet + offset + 4)).join(".")
        if (originals.has(address)) found.add(`${address} (bacnet.pcap)`)
      }
    }
    at = packet + length
  }
  return found
}

const ipChecksum = (bytes: Uint8Array) => {
  let sum = 0
  for (let index = 0; index < bytes.length; index += 2) sum += ((bytes[index] ?? 0) << 8) | (bytes[index + 1] ?? 0)
  while (sum > 0xffff) sum = (sum & 0xffff) + (sum >>> 16)
  return ~sum & 0xffff
}

/** Keys of the config whose text values name something on the site, and the placeholder each kind gets. */
const NAMED: Readonly<Record<string, string>> = {
  site: "site",
  building: "building",
  name: "name",
  description: "name",
  location: "name",
  objectName: "name",
  mac: "mac",
  // A BACnet/SC node's address and its device's UUID.
  vmac: "mac",
  uuid: "mac",
  // `init` builds it from the site and the building (`ot-gateway-<site>-<building>`), so it is replaced whole.
  clientId: "client",
  username: "login",
  // A Modbus device's, the name a broker's certificate is checked against, and the status page's own.
  host: "host",
  serverName: "host",
  hostNames: "host"
}

/**
 * Host names, logins and client ids that name no site: the host name the Raspberry Pi install suggests, the defaults of
 * the usual images and brokers. They are also words of the gateway's own (`/var/lib/ot-gateway`), which replacing them
 * would break.
 */
const GENERIC_NAMES = new Set([
  "ot-gateway",
  "gateway",
  "raspberrypi",
  "localhost",
  "ubuntu",
  "debian",
  "main",
  "mqtt",
  "modbus",
  "bacnet",
  "broker",
  "admin",
  "user",
  "guest"
])
/** The kinds a generic word may be of: a site, a device or a point called `gateway` is still replaced. */
const GENERIC_KINDS = new Set(["host", "client", "login", "gateway", "prefix"])

/** A term worth replacing: long enough not to hit ordinary words by chance, and not a number. */
const worthReplacing = (term: string) => term.length >= 3 && !/^[\d.]+$/.test(term)
const isIpv4 = (term: string) => /^\d{1,3}(\.\d{1,3}){3}$/.test(term)

/** The host name of a URL, when it names a machine of the site: not an IPv4 address (those move), not this machine. */
const urlHost = (url: string) => {
  try {
    const host = new URL(url).hostname
    return host === "localhost" || host === "[::1]" || isIpv4(host) ? undefined : host.replace(/^\[|\]$/g, "")
  } catch {
    return undefined
  }
}

/** A name of the site and what it names (`device`, `host`): how a recording keeps those of a config applied later. */
export interface NameOfKind {
  readonly kind: string
  readonly name: string
}

/** The names of `config` with their kinds. */
export const kindsOf = (config: unknown): ReadonlyArray<NameOfKind> => {
  const { names, short } = siteNamesOf(config)
  return [...names, ...short].map(([name, placeholder]) => ({ kind: placeholder.replace(/-\d+$/, ""), name }))
}

/** `appliedNames` of a manifest: what it holds that is a name with its kind. */
const laterNames = (value: unknown): ReadonlyArray<NameOfKind> =>
  Array.isArray(value)
    ? value.flatMap((each: unknown) =>
        typeof each === "object" && each !== null && "kind" in each && "name" in each
          ? typeof each.kind === "string" && typeof each.name === "string"
            ? [{ kind: each.kind, name: each.name }]
            : []
          : []
      )
    : []

/**
 * The site's own names in one (redacted) config or several, each with its placeholder: the site and the building,
 * the gateway's id, the topic prefix's levels, every device's, piece of equipment's and point's id, every name,
 * description and location, host names, the broker's login. Report.ts' `identifiersOf` is the same list for a public
 * report; a test holds the two together. `short` are the ids and names too short, or too much a number, to look for
 * in a sentence: they are replaced where they stand alone (`makeNameReplacer`).
 */
export const siteNamesOf = (config: unknown, later: ReadonlyArray<NameOfKind> = []) => {
  const names = new Map<string, string>()
  const short = new Map<string, string>()
  const counts: Record<string, number> = {}
  const add = (term: unknown, kind: string) => {
    if (typeof term !== "string" || term === "" || isIpv4(term) || names.has(term) || short.has(term)) return
    if (GENERIC_KINDS.has(kind) && GENERIC_NAMES.has(term.toLowerCase())) return
    const worth = worthReplacing(term)
    // A station number on an MS/TP line says nothing about the site.
    if (!worth && kind === "mac") return
    counts[kind] = (counts[kind] ?? 0) + 1
    ;(worth ? names : short).set(term, `${kind}-${counts[kind]}`)
  }
  const walk = (value: unknown, kind: string | undefined) => {
    if (Array.isArray(value)) {
      for (const item of value) walk(item, kind)
      return
    }
    if (typeof value !== "object" || value === null) return
    for (const [key, item] of Object.entries(value)) {
      if (key === "id") add(item, kind ?? "gateway")
      // The broker's url, and the BACnet/SC hubs (bacnet.sc.primaryHubUri, failoverHubUri), name hosts of the site.
      if ((key === "url" || key.endsWith("HubUri")) && typeof item === "string") add(urlHost(item), "host")
      const named = NAMED[key]
      if (named !== undefined) for (const each of Array.isArray(item) ? item : [item]) add(each, named)
      walk(item, key === "devices" ? "device" : key === "points" ? "point" : kind)
    }
    // After the site and the building, which a level may be or hold (`{site}-{building}`): the level goes whole.
    if (kind === undefined && "topicPrefix" in value && typeof value.topicPrefix === "string") {
      const site = "site" in value && typeof value.site === "string" ? value.site : ""
      const building = "building" in value && typeof value.building === "string" ? value.building : ""
      const prefix = topicPrefixOf({ site, building, topicPrefix: value.topicPrefix })
      for (const level of prefix.split("/")) if (level !== "v1") add(level, "prefix")
    }
  }
  walk(config, undefined)
  for (const { kind, name } of later) add(name, kind)
  return { names, short }
}

/** The names of `siteNamesOf` that are replaced anywhere in a text. */
export const namesOf = (config: unknown) => siteNamesOf(config).names

const escape = (term: string) => term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/** Keys whose whole value may be an id or a name of the config: in a log line's annotations, a span or a metric. */
const NAME_KEY =
  /(?:^|[._])(?:id|site|building|device|point|name|description|location|objectName|equip|equipment|gateway)$/i

/** Text without spaces, quotes and brackets that holds a slash: a topic, a `device/point`, a path. */
const SEGMENTS = /(?<![^\s"'(),:;])[^\s"'(),:;/]*\/[^\s"'(),:;]*/g

/** The placeholders by their term in lower case. */
const byLower = (terms: ReadonlyMap<string, string>) =>
  new Map([...terms].map(([term, placeholder]) => [term.toLowerCase(), placeholder]))

/** A pattern of any of the terms, the longest first. */
const anyOf = (terms: ReadonlyMap<string, string>) =>
  [...terms.keys()]
    .toSorted((a, b) => b.length - a.length)
    .map(escape)
    .join("|")

/**
 * A replacer for whole terms: a term counts only between characters that cannot be part of an id. The `short` ones
 * count only as a level of a topic (`v1/a/b/7/t1`) or as the whole value of a key that holds a name.
 */
export const makeNameReplacer = (
  names: ReadonlyMap<string, string>,
  short: ReadonlyMap<string, string> = new Map()
) => {
  const long = byLower(names)
  const pattern = new RegExp(`(?<![A-Za-z0-9_.-])(${anyOf(names)})(?![A-Za-z0-9_-]|\\.[A-Za-z0-9])`, "gi")
  const replaceLong = (text: string) =>
    names.size === 0 ? text : text.replace(pattern, (term) => long.get(term.toLowerCase()) ?? term)
  if (short.size === 0) return (text: string, _key?: string) => replaceLong(text)
  const brief = byLower(short)
  const known = (segment: string) => brief.has(segment.toLowerCase()) || long.has(segment.toLowerCase())
  // A run of segments is a topic from its third on; `device/point` when it names two, not both numbers (`1/2`).
  const inTopic = (run: string) => {
    const segments = run.split("/")
    const isTopic =
      !run.startsWith("/") &&
      (segments.length > 2 || (segments.every(known) && segments.some((segment) => !/^\d+$/.test(segment)))) &&
      segments.some(known)
    if (!isTopic || /^\d+(?:\.\d+){3}\//.test(run)) return run
    return segments.map((segment) => brief.get(segment.toLowerCase()) ?? segment).join("/")
  }
  return (text: string, key?: string) => {
    if (key !== undefined && NAME_KEY.test(key)) {
      const whole = brief.get(text.toLowerCase())
      if (whole !== undefined) return whole
    }
    return replaceLong(text.replace(SEGMENTS, inTopic))
  }
}

/** A home folder with its user's name: `/Users/<name>`, `/home/<name>`, `C:\Users\<name>`. */
const NAMED_HOME = String.raw`(?:\/Users\/|\/home\/|[A-Za-z]:\\\\?Users\\\\?)`
/** One without a name in it: root's, and `~`, as the recording's own log lines write a folder under home. */
const BARE_HOME = String.raw`(?:\/root|~)(?=[/\\][A-Za-z._])`
const PART = String.raw`[^/\\\s"']+`
const HOME_PARTS = new RegExp(String.raw`^(${NAMED_HOME})[^/\\]+(.*)$|^(\/root|~)([/\\].*)$`, "s")
/** A path under a home folder in a sentence: it ends at the first space or quote. */
const HOME_IN_TEXT = new RegExp(
  String.raw`${NAMED_HOME}${PART}(?:[/\\]+${PART})*|(?<![\w.~\\-]|(?<!file:\/)\/)${BARE_HOME}(?:[/\\]+${PART})+`,
  "g"
)
/** One in quotes: it ends at the closing quote, so its folders may hold spaces. */
const HOME_QUOTED = new RegExp(String.raw`(["'])((?:${NAMED_HOME}|${BARE_HOME})[^"']*)\1`, "g")

/**
 * A path under a home folder as the copy keeps it: the user's name replaced, the first folder below never kept, and
 * of the rest only the last two parts (`/Users/user/…/data/history.sqlite`), since the folders between are where a
 * person keeps a customer's or a site's name. With `cut`, nothing below the home is kept.
 */
const sharePath = (path: string, cut = false) => {
  const match = HOME_PARTS.exec(path)
  if (match === null) return path
  const home = match[1] === undefined ? (match[3] ?? "") : `${match[1]}user`
  const rest = match[2] ?? match[4] ?? ""
  const parts = rest.split(/[/\\]+/).filter((part) => part !== "")
  if (parts.length === 0) return home
  const separator = /[/\\]+/.exec(rest)?.[0] ?? "/"
  // A single name with an extension is a file in the home folder itself, not a folder a person named.
  const file = parts.length === 1 && /\.[A-Za-z0-9]{1,8}$/.test(parts[0] ?? "")
  if (file && !cut) return `${home}${rest}`
  const kept = cut ? [] : parts.length > 2 ? parts.slice(-2) : parts.slice(1)
  return [home, "…", ...kept.filter((part) => part !== "…")].join(separator)
}

/** A key whose value is a path and nothing else: `folder`, `configPath`, `buffer.path`, `cwd`. */
const PATH_KEY = /path|folder|dir|file|cwd|recording/i

/**
 * Every home folder path in `value` through `sharePath`. Under a key that names a path (`PATH_KEY`) the whole
 * string is one, so its folders may hold spaces; so may a path in quotes. One that stands bare in a sentence ends
 * at its first space: when a separator follows that space the path may go on there, so nothing below its home is
 * kept, and a folder name after the space stays: read the copy.
 */
export const shareHomePaths = (value: string, key?: string) => {
  if (key !== undefined && PATH_KEY.test(key) && HOME_PARTS.test(value)) return sharePath(value)
  return value
    .replace(HOME_QUOTED, (_match, quote: string, path: string) => `${quote}${sharePath(path)}${quote}`)
    .replace(HOME_IN_TEXT, (found: string, offset: number) => {
      // What ends a sentence or a clause is not the path's: `…/ot-gateway.json: no such file`, `(in ~/site).`
      const path = found.replace(/[:;,.)]+$/, "")
      const after = value.slice(offset + found.length)
      const goesOn = path === found && /^ [^"']*[/\\]/.test(after)
      return `${sharePath(path, goesOn)}${found.slice(path.length)}`
    })
}

/** Every string in `value` through `text`; keys stay as they are, and so does a frame's `hex`, which has its own. */
const mapStrings = (value: unknown, text: (value: string, key?: string) => string, key?: string): unknown => {
  if (typeof value === "string") return key === "hex" ? value : text(value, key)
  if (Array.isArray(value)) return value.map((item) => mapStrings(item, text, key))
  if (typeof value !== "object" || value === null) return value
  return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, mapStrings(item, text, name)]))
}

/**
 * A routed device's MAC as frames.ndjson holds it (hex): a BACnet/IP one (6 bytes: address and port, Annex J.1.2)
 * with its address moved, any other as it is (an MS/TP station number says nothing about the site).
 */
const shareMac = (mac: string, addresses: AddressMap) => {
  const bytes = fromHex(mac)
  if (bytes === undefined) return "<mac>"
  if (bytes.length !== 6) return mac
  bytes.set(addresses.map(Array.from(bytes.subarray(0, 4))), 0)
  return toHex(bytes)
}

export interface ExportReport {
  readonly folder: string
  /** Where the copy is: `shareAs` when it is ready to share, `<shareAs>.not-ready` while leftovers hold it back. */
  readonly shared: string
  /** The copy's name once it is ready to share (`<folder>-shared` or --output). */
  readonly shareAs: string
  readonly map: string
  readonly names: number
  readonly addresses: number
  readonly strings: number
  /** Datagrams, or their ends, that the export could not read as BACnet and blanked. */
  readonly unread: number
  /** Names of one or two characters or of digits: replaced in topics and as a whole value, not looked for in text. */
  readonly short: ReadonlyArray<string>
  readonly files: ReadonlyArray<string>
  /** Original names or addresses still found in the copy: it is not ready to share while there are any. */
  readonly leftovers: ReadonlyArray<string>
}

const NDJSON = ["frames.ndjson", "log.ndjson", "spans.ndjson", "metrics.ndjson", "notes.ndjson"] as const

/**
 * The shared copy of the recording in `folder`, at `output` (`<folder>-shared` by default). The copy is written into
 * a folder of its own and gets the shared name only once no original name or address is found in it; otherwise it
 * stays as `<name>.not-ready`, so a copy that still holds the site's names never sits under the name that says it can
 * leave.
 */
export const exportRecording = Effect.fn("exportRecording")(function* (folder: string, output?: string) {
  const fs = yield* FileSystem.FileSystem
  const manifest = pickKeys(yield* readManifest(folder), MANIFEST_KEYS)
  const shareAs = (output ?? `${folder.replace(/[/\\]+$/, "")}-shared`).replace(/[/\\]+$/, "")
  const notReady = `${shareAs}.not-ready`
  for (const taken of [shareAs, notReady]) {
    if (yield* fs.exists(taken)) {
      return yield* new DebugFailed({
        message: `${taken} is there already: nothing was written`,
        code: "debug-export-exists",
        hint: `remove it, or name another folder with --output`
      })
    }
  }
  const shared = `${shareAs}.writing-${randomBytes(4).toString("hex")}`
  return yield* writeCopy(folder, manifest, shared, shareAs, notReady).pipe(
    Effect.onError(() => fs.remove(shared, { recursive: true }).pipe(Effect.ignore))
  )
})

/** What a recording's manifest holds (DebugRecording.ts): a key of any other name is not copied. */
export const MANIFEST_KEYS = [
  "tool",
  "version",
  "startedAt",
  "endedAt",
  "debugHours",
  "maxBytes",
  "host",
  "networks",
  "configPath",
  "config",
  "appliedNames",
  "environment",
  "files",
  "notes",
  "totals",
  "full",
  "datagramsFull",
  "endedWithDebugMode",
  "stopped"
] as const

const pickKeys = (value: Readonly<Record<string, unknown>>, keys: ReadonlyArray<string>): Record<string, unknown> =>
  Object.fromEntries(keys.flatMap((key) => (Object.hasOwn(value, key) ? [[key, value[key]]] : [])))

const writeCopy = Effect.fn("writeCopy")(function* (
  folder: string,
  manifest: Record<string, unknown>,
  shared: string,
  shareAs: string,
  notReady: string
) {
  const fs = ownFilesOnly(yield* FileSystem.FileSystem)

  const { names, short } = siteNamesOf(manifest["config"], laterNames(manifest["appliedNames"]))
  const host = manifest["host"]
  const hostName = typeof host === "object" && host !== null && "hostname" in host ? host.hostname : undefined
  if (typeof hostName === "string" && worthReplacing(hostName) && !GENERIC_NAMES.has(hostName.toLowerCase())) {
    names.set(hostName, "host")
  }
  const replaceNames = makeNameReplacer(names, short)
  const addresses = makeAddressMap()
  const text = (value: string, key?: string) =>
    shareHomePaths(redactText(addresses.text(replaceNames(value, key)), []), key)

  yield* fs.makeDirectory(shared, { recursive: true })
  let strings = 0
  let unread = 0
  const files: Array<string> = []

  const sharedManifest = mapStrings(
    {
      ...manifest,
      // Only a list of names, which the copy is to be without.
      appliedNames: undefined,
      ...(typeof manifest["configPath"] === "string" ? { configPath: basename(manifest["configPath"]) } : {}),
      // IPv6 addresses say where the machine was (a prefix is often global): left out, the interface's name kept.
      ...(Array.isArray(manifest["networks"])
        ? {
            networks: manifest["networks"].map((network: unknown) =>
              typeof network === "object" && network !== null && "family" in network && network.family === "IPv6"
                ? { ...network, address: "<ipv6>", netmask: "<ipv6>" }
                : network
            )
          }
        : {}),
      shared: {
        exportedAt: localIsoTime(Date.now()),
        note: "A shared copy (debug export): names, addresses and BACnet text replaced; the key stays with the recording."
      }
    },
    text
  )
  yield* fs.writeFileString(join(shared, "manifest.json"), `${JSON.stringify(sharedManifest, null, 2)}\n`)
  files.push("manifest.json")

  for (const file of NDJSON) {
    const source = yield* fs.readFileString(join(folder, file)).pipe(Effect.option)
    if (source._tag === "None") continue
    const lines = parseLines(source.value).map((line) => {
      const bytes = typeof line["hex"] === "string" ? fromHex(line["hex"]) : undefined
      const hex =
        bytes === undefined
          ? {}
          : (() => {
              const copy = sharePayload(bytes, addresses)
              strings += copy.strings
              if (copy.unread) unread++
              return { hex: toHex(copy.payload) }
            })()
      const mapped = Object.fromEntries(
        Object.entries(line).map(([name, item]) => [
          name,
          name === "sourceAddress" && typeof item === "string"
            ? shareMac(item, addresses)
            : mapStrings(item, text, name)
        ])
      )
      return `${JSON.stringify({ ...mapped, ...hex })}\n`
    })
    yield* fs.writeFileString(join(shared, file), lines.join(""))
    files.push(file)
  }

  const pcap = yield* fs.readFile(join(folder, "bacnet.pcap")).pipe(Effect.option)
  const sharedPcap = pcap._tag === "Some" ? sharePcap(pcap.value, addresses) : undefined
  if (sharedPcap !== undefined) {
    yield* fs.writeFile(join(shared, "bacnet.pcap"), sharedPcap)
    files.push("bacnet.pcap")
  }

  // The key back, in the recording: placeholders to the site's names and addresses. It never goes in the copy.
  const map = join(folder, "export-map.json")
  const key = {
    shared: shareAs,
    exportedAt: localIsoTime(Date.now()),
    names: Object.fromEntries([...names].map(([original, placeholder]) => [placeholder, original])),
    short: Object.fromEntries([...short].map(([original, placeholder]) => [placeholder, original])),
    addresses: Object.fromEntries([...addresses.used()].map(([original, placeholder]) => [placeholder, original]))
  }
  yield* writeAtomically(map, `${JSON.stringify(key, null, 2)}\n`)

  const leftovers = [
    ...(yield* findLeftovers(shared, files, [...names.keys(), ...addresses.used().keys()])),
    ...(sharedPcap === undefined ? [] : pcapLeftovers(sharedPcap, new Set(addresses.used().keys())))
  ]
  const at = leftovers.length === 0 ? shareAs : notReady
  yield* fs.rename(shared, at)
  return {
    folder,
    shared: at,
    shareAs,
    map,
    names: names.size,
    addresses: addresses.used().size,
    strings,
    unread,
    short: [...short.keys()],
    files,
    leftovers
  } satisfies ExportReport
})

/**
 * The originals still in the copy's text files, read whole (keys too) and without regard to case, so a name the
 * replacer did not take (a key, another spelling) is found. bacnet.pcap's headers are checked by `pcapLeftovers`; its
 * payloads are the frames' hex, which is in frames.ndjson.
 */
export const findLeftovers = Effect.fn("findLeftovers")(function* (
  shared: string,
  files: ReadonlyArray<string>,
  originals: ReadonlyArray<string>
) {
  const fs = yield* FileSystem.FileSystem
  const found = new Set<string>()
  const patterns = originals.map(
    (original) => [original, new RegExp(`(?<![A-Za-z0-9_])${escape(original)}(?![A-Za-z0-9_])`, "i")] as const
  )
  for (const file of files) {
    if (file === "bacnet.pcap") continue
    const content = yield* fs.readFileString(join(shared, file))
    // A name that is also one of the recording's own keys (a point called `value`) is looked for in the values only.
    const keys = new Set<string>()
    const values: Array<string> = []
    const collect = (value: unknown) => {
      if (typeof value === "string") values.push(value)
      else if (Array.isArray(value)) for (const item of value) collect(item)
      else if (typeof value === "object" && value !== null) {
        for (const [key, item] of Object.entries(value)) {
          keys.add(key.toLowerCase())
          collect(item)
        }
      }
    }
    const parsed = file === "manifest.json" ? parseLines(content.replaceAll("\n", " ")) : parseLines(content)
    for (const line of parsed) collect(line)
    const valueText = values.join("\n")
    for (const [original, pattern] of patterns) {
      if (pattern.test(keys.has(original.toLowerCase()) ? valueText : content)) found.add(`${original} (${file})`)
    }
  }
  return [...found]
})

/** The export as a person reads it. */
export const formatExport = (report: ExportReport) => {
  const lines = [
    `${report.leftovers.length === 0 ? "Shared copy" : "Copy, not ready to share"}: ${report.shared}`,
    `  ${report.names} names and ${report.addresses} addresses replaced, ${report.strings} BACnet text values blanked${report.unread === 0 ? "" : `, ${report.unread} datagrams that are not BACnet as the export reads it blanked too`} (${report.files.join(", ")})`,
    `  The key back to this site's names stays here: ${report.map}`
  ]
  if (report.leftovers.length > 0) {
    lines.push(
      "",
      `Not ready to share: ${report.leftovers.length} names or addresses are still in it:`,
      ...report.leftovers.slice(0, 20).map((leftover) => `  ${leftover}`),
      `Replace them by hand, or leave the file out, then rename the folder to ${report.shareAs}.`
    )
  } else {
    lines.push(
      "",
      ...(report.short.length === 0
        ? []
        : [
            `Too short to look for in a sentence, so replaced only in topics and as an id: ${report.short.slice(0, 20).join(", ")}${report.short.length > 20 ? ` and ${report.short.length - 20} more` : ""}. Search the log lines for them.`
          ]),
      "Read it once before it leaves: a value a device sent as text, or a name in a note, is not replaced."
    )
  }
  return lines.join("\n")
}

/** The recording folders in `parent`, newest first: their names start with the time they started. */
export const recordingsIn = Effect.fn("recordingsIn")(function* (parent: string) {
  const fs = yield* FileSystem.FileSystem
  const entries = yield* fs.readDirectory(parent).pipe(Effect.catchTag("PlatformError", () => Effect.succeed([])))
  return entries
    .filter((name) => /^\d{4}-\d{2}-\d{2}-\d{6}(-\d+)?$/.test(name))
    .toSorted((a, b) => b.localeCompare(a, undefined, { numeric: true }))
    .map((name) => join(parent, name))
})

/** The recording named, or the newest in `parent` when none is. */
export const pickRecording = Effect.fn("pickRecording")(function* (parent: string, folder: string | undefined) {
  if (folder !== undefined) return folder
  const [newest] = yield* recordingsIn(parent)
  if (newest !== undefined) return newest
  return yield* new DebugFailed({
    message: `no debug recording in ${parent} yet`,
    code: "debug-recording-missing",
    hint: "start the gateway with ot-gateway run --debug, or name a recording's folder"
  })
})

/**
 * A note in the recording (`notes.ndjson`), with this machine's time: what the person did or saw ("unplugged the
 * router", "the AHU display shows 21.5"), so the analysis lines it up with what the gateway saw.
 */
export const addNote = Effect.fn("addNote")(function* (parent: string, text: string, folder?: string) {
  const target = yield* pickRecording(parent, folder)
  yield* readManifest(target)
  const note = { t: localIsoTime(Date.now()), text }
  yield* appendOwnFile(join(target, "notes.ndjson"), `${JSON.stringify(note)}\n`)
  return { folder: target, ...note }
})
