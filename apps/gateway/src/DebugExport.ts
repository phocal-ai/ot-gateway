/**
 * `ot-gateway debug export <folder>`: a copy of a debug recording (`DebugRecording.ts`) that can leave the building,
 * for an issue, a developer or an agent elsewhere. The recording stays as it is; the copy goes beside it as
 * `<folder>-shared`, and the key from placeholders back to the site's own names stays in the recording
 * (`export-map.json`), so a finding about `device-2` can be looked up on this machine.
 *
 * What the copy changes, in every file:
 *
 *   names      the site, the building, every device's and point's id and name from the config: `site-1`,
 *              `device-2`, `point-7`, `name-3` (whole words only, in values, never in a record's keys)
 *   addresses  every IPv4 address, to 10.x.y.z with its last byte kept: one /24 of the site becomes one /24 of the
 *              copy, so which devices share a subnet still shows (0.0.0.0, broadcast, loopback, link-local and
 *              masks stay); in bacnet.pcap and in the hex of frames.ndjson too, where a BVLC or NPDU carries one
 *   text       every character string in a BACnet answer (object names, descriptions, locations, a vendor's name),
 *              as `*` of the same length, so the frames still decode
 *   host       the machine's name, and a home folder in a path (`/Users/<user>`)
 *   secrets    what the recording redacted already (the config's, a URL's login), once more
 *
 * What it cannot know stays: a value a device sent as text in a log line, a name typed into a note. Read the copy
 * before it goes; the command ends by looking for every name and address it replaced in what it wrote, and fails
 * when one is left.
 */
import { Effect, FileSystem } from "effect"
import { basename, join } from "node:path"
import { apduLayout, blankCharacterStrings, frameLayout, fromHex, toHex } from "./DebugFrames.ts"
import { DebugFailed, parseLines, readManifest } from "./DebugAnalyze.ts"
import { localIsoTime } from "./Output.ts"
import { redactText } from "./Support.ts"

const IPV4 = /(?<![\d.])(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?![\d]|\.\d)/g

/** Addresses that say nothing about a site: unspecified, broadcast, loopback, link-local, and netmasks. */
const keepsAddress = (octets: ReadonlyArray<number>) => {
  const [a = 0, b = 0] = octets
  return a === 0 || a === 255 || a === 127 || (a === 169 && b === 254) || octets.every((octet) => octet === 255)
}

/**
 * A consistent pseudonym for each IPv4 address: each /24 the site uses becomes the next 10.x.y, its last byte kept,
 * so the copy shows which devices share a subnet and which are the broadcast address.
 */
export const makeAddressMap = () => {
  const prefixes = new Map<string, string>()
  const used = new Map<string, string>()
  const map = (octets: ReadonlyArray<number>): ReadonlyArray<number> => {
    if (octets.length !== 4 || octets.some((octet) => octet > 255) || keepsAddress(octets)) return octets
    const prefix = octets.slice(0, 3).join(".")
    let mapped = prefixes.get(prefix)
    if (mapped === undefined) {
      const index = prefixes.size + 1
      mapped = `10.${index >> 8}.${index & 0xff}`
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

/** A datagram as the shared copy holds it: its addresses moved, its character strings blanked. */
export const sharePayload = (payload: Uint8Array, addresses: AddressMap) => {
  const copy = Uint8Array.from(payload)
  const layout = frameLayout(copy)
  if (layout === undefined) return { payload: copy, strings: 0 }
  for (const at of layout.addresses) copy.set(addresses.map(Array.from(copy.subarray(at, at + 4))), at)
  const apdu = layout.apdu === undefined ? undefined : apduLayout(copy, layout.apdu)
  if (apdu?.tags === undefined) return { payload: copy, strings: 0 }
  return { payload: copy, strings: blankCharacterStrings(copy, apdu.tags).strings }
}

/** pcap with every packet's IPv4 addresses (and its checksum) and payload as `sharePayload` makes them. */
export const sharePcap = (pcap: Uint8Array, addresses: AddressMap) => {
  const copy = Uint8Array.from(pcap)
  const view = new DataView(copy.buffer)
  let at = 24
  while (at + 16 <= copy.length) {
    const length = view.getUint32(at + 8, true)
    const packet = at + 16
    if (packet + length > copy.length) {
      copy.fill(0, at)
      return copy.subarray(0, at)
    }
    if (length >= 28 && copy[packet] === 0x45) {
      copy.set(addresses.map(Array.from(copy.subarray(packet + 12, packet + 16))), packet + 12)
      copy.set(addresses.map(Array.from(copy.subarray(packet + 16, packet + 20))), packet + 16)
      view.setUint16(packet + 10, 0)
      view.setUint16(packet + 10, ipChecksum(copy.subarray(packet, packet + 20)))
      const payload = copy.subarray(packet + 28, packet + length)
      copy.set(sharePayload(payload, addresses).payload, packet + 28)
    }
    at = packet + length
  }
  return copy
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
  objectName: "name"
}

/** A term worth replacing: long enough not to hit ordinary words by chance, and not a number. */
const worthReplacing = (term: string) => term.length >= 3 && !/^[\d.:]+$/.test(term)

/**
 * The site's own names in a (redacted) config, each with its placeholder: the site and the building, every device's
 * and point's id, and every name, description and location.
 */
export const namesOf = (config: unknown) => {
  const names = new Map<string, string>()
  const counts: Record<string, number> = {}
  const add = (term: unknown, kind: string) => {
    if (typeof term !== "string" || !worthReplacing(term) || names.has(term)) return
    counts[kind] = (counts[kind] ?? 0) + 1
    names.set(term, `${kind}-${counts[kind]}`)
  }
  const walk = (value: unknown, kind: string | undefined) => {
    if (Array.isArray(value)) {
      for (const item of value) walk(item, kind)
      return
    }
    if (typeof value !== "object" || value === null) return
    for (const [key, item] of Object.entries(value)) {
      if (key === "id" && kind !== undefined) add(item, kind)
      const named = NAMED[key]
      if (named !== undefined) add(item, named)
      walk(item, key === "devices" ? "device" : key === "points" ? "point" : kind)
    }
  }
  walk(config, undefined)
  return names
}

const escape = (term: string) => term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/** A replacer for whole terms: a term counts only between characters that cannot be part of an id. */
export const makeNameReplacer = (names: ReadonlyMap<string, string>) => {
  if (names.size === 0) return (text: string) => text
  const terms = [...names.keys()].toSorted((a, b) => b.length - a.length).map(escape)
  const pattern = new RegExp(`(?<![A-Za-z0-9_.-])(${terms.join("|")})(?![A-Za-z0-9_-]|\\.[A-Za-z0-9])`, "g")
  return (text: string) => text.replace(pattern, (term) => names.get(term) ?? term)
}

const HOME = /(\/Users\/|\/home\/|[A-Za-z]:\\\\?Users\\\\?)([^/\\\s"']+)/g

/** Every string in `value` through `text`; keys stay as they are, and so does a frame's `hex`, which has its own. */
const mapStrings = (value: unknown, text: (value: string) => string, key?: string): unknown => {
  if (typeof value === "string") return key === "hex" ? value : text(value)
  if (Array.isArray(value)) return value.map((item) => mapStrings(item, text))
  if (typeof value !== "object" || value === null) return value
  return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, mapStrings(item, text, name)]))
}

export interface ExportReport {
  readonly folder: string
  readonly shared: string
  readonly map: string
  readonly names: number
  readonly addresses: number
  readonly strings: number
  readonly files: ReadonlyArray<string>
  /** Original names or addresses still found in the copy: it is not ready to share while there are any. */
  readonly leftovers: ReadonlyArray<string>
}

const NDJSON = ["frames.ndjson", "log.ndjson", "spans.ndjson", "metrics.ndjson", "notes.ndjson"] as const

/** The shared copy of the recording in `folder`, at `output` (`<folder>-shared` by default). */
export const exportRecording = Effect.fn("exportRecording")(function* (folder: string, output?: string) {
  const fs = yield* FileSystem.FileSystem
  const manifest = yield* readManifest(folder)
  const shared = output ?? `${folder.replace(/[/\\]+$/, "")}-shared`
  if (yield* fs.exists(shared)) {
    return yield* new DebugFailed({
      message: `${shared} is there already: nothing was written`,
      code: "debug-export-exists",
      hint: `remove it, or name another folder with --output`
    })
  }

  const names = namesOf(manifest["config"])
  const host = manifest["host"]
  const hostName = typeof host === "object" && host !== null && "hostname" in host ? host.hostname : undefined
  if (typeof hostName === "string" && worthReplacing(hostName)) names.set(hostName, "host")
  const replaceNames = makeNameReplacer(names)
  const addresses = makeAddressMap()
  const text = (value: string) =>
    redactText(addresses.text(replaceNames(value)), []).replace(HOME, (_match, prefix: string) => `${prefix}user`)

  yield* fs.makeDirectory(shared, { recursive: true })
  let strings = 0
  const files: Array<string> = []

  const sharedManifest = mapStrings(
    {
      ...manifest,
      ...(typeof manifest["configPath"] === "string" ? { configPath: basename(manifest["configPath"]) } : {}),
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
              return { hex: toHex(copy.payload) }
            })()
      const mapped = Object.fromEntries(
        Object.entries(line).map(([name, item]) => [name, mapStrings(item, text, name)])
      )
      return `${JSON.stringify({ ...mapped, ...hex })}\n`
    })
    yield* fs.writeFileString(join(shared, file), lines.join(""))
    files.push(file)
  }

  const pcap = yield* fs.readFile(join(folder, "bacnet.pcap")).pipe(Effect.option)
  if (pcap._tag === "Some") {
    yield* fs.writeFile(join(shared, "bacnet.pcap"), sharePcap(pcap.value, addresses))
    files.push("bacnet.pcap")
  }

  // The key back, in the recording: placeholders to the site's names and addresses. It never goes in the copy.
  const map = join(folder, "export-map.json")
  const key = {
    shared,
    exportedAt: localIsoTime(Date.now()),
    names: Object.fromEntries([...names].map(([original, placeholder]) => [placeholder, original])),
    addresses: Object.fromEntries([...addresses.used()].map(([original, placeholder]) => [placeholder, original]))
  }
  yield* fs.writeFileString(map, `${JSON.stringify(key, null, 2)}\n`)

  const leftovers = yield* findLeftovers(shared, files, [...names.keys(), ...addresses.used().keys()])
  return {
    folder,
    shared,
    map,
    names: names.size,
    addresses: addresses.used().size,
    strings,
    files,
    leftovers
  } satisfies ExportReport
})

/** The originals still in the copy's text files (bacnet.pcap is checked through frames.ndjson, which holds the same). */
const findLeftovers = Effect.fn("findLeftovers")(function* (
  shared: string,
  files: ReadonlyArray<string>,
  originals: ReadonlyArray<string>
) {
  const fs = yield* FileSystem.FileSystem
  const found = new Set<string>()
  for (const file of files) {
    if (file === "bacnet.pcap") continue
    const content = yield* fs.readFileString(join(shared, file))
    for (const original of originals) {
      const pattern = new RegExp(`(?<![A-Za-z0-9_.-])${escape(original)}(?![A-Za-z0-9_-]|\\.[A-Za-z0-9])`)
      if (pattern.test(content)) found.add(`${original} (${file})`)
    }
  }
  return [...found]
})

/** The export as a person reads it. */
export const formatExport = (report: ExportReport) => {
  const lines = [
    `Shared copy: ${report.shared}`,
    `  ${report.names} names and ${report.addresses} addresses replaced, ${report.strings} BACnet text values blanked (${report.files.join(", ")})`,
    `  The key back to this site's names stays here: ${report.map}`
  ]
  if (report.leftovers.length > 0) {
    lines.push(
      "",
      `Not ready to share: ${report.leftovers.length} names or addresses are still in it:`,
      ...report.leftovers.slice(0, 20).map((leftover) => `  ${leftover}`),
      "Replace them by hand, or leave the file out."
    )
  } else {
    lines.push(
      "",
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
  const fs = yield* FileSystem.FileSystem
  const target = yield* pickRecording(parent, folder)
  yield* readManifest(target)
  const note = { t: localIsoTime(Date.now()), text }
  yield* fs.writeFileString(join(target, "notes.ndjson"), `${JSON.stringify(note)}\n`, { flag: "a" })
  return { folder: target, ...note }
})
