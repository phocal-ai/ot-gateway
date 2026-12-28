/**
 * Debug mode's recording (`ot-gateway run --debug`): everything a field test produced, in a folder on this machine,
 * so it works in a building whose network reaches no Grafana and can be read afterwards by a person or an agent.
 *
 *   manifest.json   the version, the host, the networks, the config (secrets redacted), when it started and ended,
 *                   and how much was recorded or left out
 *   bacnet.pcap     every BACnet/IP datagram in and out, as IPv4/UDP packets Wireshark opens (link type 228)
 *   frames.ndjson   the same datagrams as hex with what the gateway's own codec made of them, side by side
 *   log.ndjson      every log line, at debug level
 *   spans.ndjson    every span when it ends (cycles, BACnet requests, discoveries) with its attributes
 *   metrics.ndjson  the gateway's metrics every 10 s
 *
 * Writing never holds up the gateway: records are queued in memory and appended once a second. A write that fails
 * (disk full, the folder removed) stops the recording with one warning, and the gateway runs on. The folder has a
 * size limit (`maxBytes`); past it nothing more is written and the manifest says so.
 *
 * The folder holds the site's data as it is (addresses, names, values): it stays on this machine.
 */
import { isLink } from "./SafeFile.ts"
import { writeAtomically } from "./TempFile.ts"
import {
  BvlcFunction,
  ConfirmedService,
  decodeBvlc,
  decodeFrame,
  decodeNpdu,
  nameOf,
  UnconfirmedService
} from "@ot-gateway/bacnet"
import { DatagramTap, type DatagramRecord, type GatewayConfig } from "@ot-gateway/core"
import {
  Context,
  Effect,
  Exit,
  FileSystem,
  Logger,
  Metric,
  Option,
  PlatformError,
  Redacted,
  Result,
  Schedule,
  Tracer
} from "effect"
import * as NetAddress from "effect/net/NetAddress"
import { arch, homedir, hostname, networkInterfaces, platform, release } from "node:os"
import { readdirSync, statfsSync, statSync } from "node:fs"
import { join } from "node:path"
import { localIsoTime } from "./Output.ts"
import { kindsOf, type NameOfKind } from "./DebugExport.ts"
import { GatewayLogs, knownSecrets } from "./LogRing.ts"
import { redactJson, redactText } from "./Support.ts"

/** 500 MB: hours of a busy BACnet network, and still a file a laptop can hand on. */
export const DEFAULT_MAX_BYTES = 500 * 1024 * 1024
/** What all the recordings in debug/ may take together: past it, a new one records nothing and says so. */
export const DEFAULT_TOTAL_BYTES = 2 * 1024 * 1024 * 1024

/** How often queued records are appended to their files. */
const FLUSH_EVERY = "1 second"
/** How often the metrics are written. */
const METRICS_EVERY = "10 seconds"

/** The folder's name for a recording started at `at`, in this machine's time: `2026-12-15-062059`. */
export const recordingName = (at: number) => {
  const iso = localIsoTime(at)
  return `${iso.slice(0, 10)}-${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}`
}

// ---------------------------------------------------------------------------------------------------------------
// pcap (https://www.ietf.org/archive/id/draft-ietf-opsawg-pcap-04.html): a global header, then one record per packet.

/** LINKTYPE_IPV4: each packet starts with its IPv4 header. */
const LINKTYPE_IPV4 = 228
const SNAPLEN = 65_535

/** The pcap file header: magic, version 2.4, no time zone offset, the snapshot length and the link type. */
export const pcapHeader = (): Uint8Array => {
  const header = new DataView(new ArrayBuffer(24))
  header.setUint32(0, 0xa1b2c3d4, true)
  header.setUint16(4, 2, true)
  header.setUint16(6, 4, true)
  header.setUint32(16, SNAPLEN, true)
  header.setUint32(20, LINKTYPE_IPV4, true)
  return new Uint8Array(header.buffer)
}

/** The ones' complement sum of 16-bit words (RFC 791's header checksum). */
const checksum = (bytes: Uint8Array) => {
  let sum = 0
  for (let index = 0; index < bytes.length; index += 2) sum += ((bytes[index] ?? 0) << 8) | (bytes[index + 1] ?? 0)
  while (sum > 0xffff) sum = (sum & 0xffff) + (sum >>> 16)
  return ~sum & 0xffff
}

/**
 * One datagram as a pcap record: an IPv4 header and a UDP header (checksum 0, which UDP over IPv4 allows) around the
 * payload, from the gateway's end to the peer or back. `undefined` for an IPv6 address, which BACnet/IP never uses.
 */
export const pcapRecord = (record: DatagramRecord, wallMs: number): Uint8Array | undefined => {
  if (record.peer._tag !== "InetAddressV4" || record.local._tag !== "InetAddressV4") return undefined
  const [from, to] = record.direction === "in" ? [record.peer, record.local] : [record.local, record.peer]
  const length = 20 + 8 + record.payload.length
  if (length > SNAPLEN) return undefined
  const packet = new Uint8Array(16 + length)
  const view = new DataView(packet.buffer)
  view.setUint32(0, Math.floor(wallMs / 1000), true)
  view.setUint32(4, Math.round((wallMs % 1000) * 1000), true)
  view.setUint32(8, length, true)
  view.setUint32(12, length, true)
  const ip = packet.subarray(16, 36)
  const ipView = new DataView(ip.buffer, ip.byteOffset, 20)
  ipView.setUint8(0, 0x45)
  ipView.setUint16(2, length)
  ipView.setUint8(8, 64)
  ipView.setUint8(9, 17)
  ip.set(Uint8Array.from(NetAddress.ipv4ToOctets(from.address)), 12)
  ip.set(Uint8Array.from(NetAddress.ipv4ToOctets(to.address)), 16)
  ipView.setUint16(10, checksum(ip))
  view.setUint16(36, from.port)
  view.setUint16(38, to.port)
  view.setUint16(40, 8 + record.payload.length)
  packet.set(record.payload, 44)
  return packet
}

// ---------------------------------------------------------------------------------------------------------------
// frames.ndjson

const hex = (bytes: Uint8Array) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")

const service = (table: Readonly<Record<string, number>>, value: number) => ({ service: nameOf(table, value) })

/** Network layer messages (clause 6.2.4), which routers send: worth seeing when a device behind one is not found. */
const NetworkMessage: Readonly<Record<string, number>> = {
  "Who-Is-Router-To-Network": 0x00,
  "I-Am-Router-To-Network": 0x01,
  "I-Could-Be-Router-To-Network": 0x02,
  "Reject-Message-To-Network": 0x03,
  "Router-Busy-To-Network": 0x04,
  "Router-Available-To-Network": 0x05,
  "Initialize-Routing-Table": 0x06,
  "Initialize-Routing-Table-Ack": 0x07,
  "Establish-Connection-To-Network": 0x08,
  "Disconnect-Connection-To-Network": 0x09,
  "What-Is-Network-Number": 0x12,
  "Network-Number-Is": 0x13
}

/** A datagram with no APDU: a network layer message, or a BVLC message of its own (a foreign device registration). */
const networkLayerSummary = (payload: Uint8Array): Record<string, string | number> => {
  const bvlc = decodeBvlc(payload)
  if (bvlc instanceof Error) return { unreadable: bvlc.message }
  const name = nameOf(BvlcFunction, bvlc.fn)
  if (bvlc.fn !== BvlcFunction.OriginalUnicastNpdu && bvlc.fn !== BvlcFunction.OriginalBroadcastNpdu) {
    return { bvlc: name }
  }
  const npdu = decodeNpdu(bvlc.payload)
  if (Result.isFailure(npdu)) return { bvlc: name, unreadable: npdu.failure.message }
  const message = npdu.success.networkMessage
  return message === undefined ? { bvlc: name } : { bvlc: name, networkMessage: nameOf(NetworkMessage, message.type) }
}

/** What the gateway's codec made of a datagram: the APDU's kind, service and invoke ID, or why it could not read it. */
export const frameSummary = (payload: Uint8Array): Record<string, string | number | boolean> => {
  const decoded = decodeFrame(payload)
  if (Result.isFailure(decoded)) return { unreadable: decoded.failure.message }
  const frame = decoded.success
  if (frame === undefined) return networkLayerSummary(payload)
  const apdu = frame.apdu
  const via = {
    ...(frame.forwardedFrom === undefined ? {} : { forwardedFrom: NetAddress.formatInet(frame.forwardedFrom) }),
    ...(frame.source === undefined
      ? {}
      : { sourceNetwork: frame.source.network, sourceAddress: hex(frame.source.address) }),
    ...(frame.destination === undefined ? {} : { destinationNetwork: frame.destination.network })
  }
  switch (apdu._tag) {
    case "ConfirmedRequest":
      return {
        apdu: apdu._tag,
        invokeId: apdu.invokeId,
        ...service(ConfirmedService, apdu.service),
        maxApdu: apdu.maxApdu,
        ...via
      }
    case "UnconfirmedRequest":
      return { apdu: apdu._tag, ...service(UnconfirmedService, apdu.service), ...via }
    case "SimpleAck":
    case "Error":
      return { apdu: apdu._tag, invokeId: apdu.invokeId, ...service(ConfirmedService, apdu.service), ...via }
    case "ComplexAck":
      return {
        apdu: apdu._tag,
        invokeId: apdu.invokeId,
        ...service(ConfirmedService, apdu.service),
        ...(apdu.segment === undefined
          ? {}
          : { segment: apdu.segment.sequenceNumber, moreFollows: apdu.segment.moreFollows }),
        ...via
      }
    case "SegmentAck":
      return { apdu: apdu._tag, invokeId: apdu.invokeId, negative: apdu.negative, segment: apdu.sequenceNumber, ...via }
    case "Reject":
    case "Abort":
      return { apdu: apdu._tag, invokeId: apdu.invokeId, reason: apdu.reason, ...via }
  }
}

/** One line of frames.ndjson. */
export const frameLine = (record: DatagramRecord, wallMs: number) => ({
  t: localIsoTime(wallMs),
  direction: record.direction,
  peer: NetAddress.formatInet(record.peer),
  bytes: record.payload.length,
  hex: hex(record.payload),
  ...frameSummary(record.payload)
})

// ---------------------------------------------------------------------------------------------------------------
// spans.ndjson

const nanosToMs = (nanos: bigint) => Number(nanos / 1_000_000n)

/** A span as spans.ndjson holds it, once it ended. */
export const spanLine = (span: Tracer.Span) => {
  if (span.status._tag !== "Ended") return undefined
  const { startTime, endTime, exit } = span.status
  const parent = Option.getOrUndefined(span.parent)
  return {
    t: localIsoTime(nanosToMs(startTime)),
    name: span.name,
    traceId: span.traceId,
    spanId: span.spanId,
    ...(parent === undefined ? {} : { parentSpanId: parent.spanId }),
    ms: Number(endTime - startTime) / 1_000_000,
    outcome: Exit.isSuccess(exit) ? "ok" : Exit.hasInterrupts(exit) ? "interrupted" : "failed",
    sampled: span.sampled,
    attributes: Object.fromEntries(span.attributes)
  }
}

/** A span that is `inner` in every way, and also hands itself to `ended` when it ends. */
class RecordedSpan implements Tracer.Span {
  readonly _tag = "Span"
  readonly #inner: Tracer.Span
  readonly #ended: (span: Tracer.Span) => void
  constructor(inner: Tracer.Span, ended: (span: Tracer.Span) => void) {
    this.#inner = inner
    this.#ended = ended
  }
  get name() {
    return this.#inner.name
  }
  get spanId() {
    return this.#inner.spanId
  }
  get traceId() {
    return this.#inner.traceId
  }
  get parent() {
    return this.#inner.parent
  }
  get annotations() {
    return this.#inner.annotations
  }
  get status() {
    return this.#inner.status
  }
  get attributes() {
    return this.#inner.attributes
  }
  get links() {
    return this.#inner.links
  }
  get sampled() {
    return this.#inner.sampled
  }
  get kind() {
    return this.#inner.kind
  }
  end(endTime: bigint, exit: Exit.Exit<unknown, unknown>) {
    this.#inner.end(endTime, exit)
    this.#ended(this.#inner)
  }
  attribute(key: string, value: unknown) {
    this.#inner.attribute(key, value)
  }
  event(name: string, startTime: bigint, attributes?: Record<string, unknown>) {
    this.#inner.event(name, startTime, attributes)
  }
  addLinks(links: ReadonlyArray<Tracer.SpanLink>) {
    this.#inner.addLinks(links)
  }
}

/** `inner` (telemetry's tracer, or Effect's own) with every span also handed to `ended` when it ends. */
export const recordingTracer = (inner: Tracer.Tracer, ended: (span: Tracer.Span) => void): Tracer.Tracer =>
  Tracer.make({
    span: (options) => new RecordedSpan(inner.span(options), ended),
    ...(inner.context === undefined ? {} : { context: inner.context })
  })

// ---------------------------------------------------------------------------------------------------------------
// The recording

/** `JSON.stringify` that writes a bigint as a number and never throws (a value it cannot write is a string). */
const jsonLine = (value: unknown) => {
  try {
    return `${JSON.stringify(value, (_key, item: unknown) => (typeof item === "bigint" ? Number(item) : item))}\n`
  } catch {
    return `${JSON.stringify({ unwritable: String(value) })}\n`
  }
}

const encoder = new TextEncoder()

export interface RecordingOptions {
  /** Where recordings go: each run gets a folder of its own in it (`recordingName`). */
  readonly parent: string
  readonly config: GatewayConfig
  readonly configPath: string | undefined
  readonly version: string
  /** How long debug mode lasts: the recording ends with it. */
  readonly hours: number
  readonly maxBytes?: number
  /** The environment, for the names of the variables that are set (never their values). */
  readonly env: Readonly<Record<string, string | undefined>>
}

/**
 * A folder as the log names it: under the home folder as `~/…`, so the person's account name does not travel with
 * the log to a telemetry backend.
 */
export const homeRelative = (folder: string, home = homedir()) =>
  home !== "" && (folder === home || folder.startsWith(`${home}/`)) ? `~${folder.slice(home.length)}` : folder

/**
 * The share of the size limit the datagrams (bacnet.pcap and frames.ndjson) may take: a busy or hostile network can
 * end their recording, never the log's, the spans' and the metrics'.
 */
const DATAGRAM_SHARE = 0.8

const nameKey = ({ kind, name }: NameOfKind) => `${kind} ${name}`

/** At most this much waits in memory for the disk: past it, records are left out rather than piling up on the heap. */
const MAX_PENDING_BYTES = 16 * 1024 * 1024
/** How long each step of closing the recording may take, so a stalled disk cannot hold up a stop. */
const CLOSE_DEADLINE = "5 seconds"
/** The manifest is written again this often (in metric snapshots), so a crash or a power cut leaves its totals. */
const MANIFEST_EVERY_SNAPSHOTS = 6

/** The networks of this machine for the manifest: name, address, netmask, whether it is internal. */
const networks = () =>
  Object.entries(networkInterfaces()).flatMap(([name, addresses]) =>
    (addresses ?? []).map((address) => ({
      name,
      family: address.family,
      address: address.address,
      netmask: address.netmask,
      internal: address.internal
    }))
  )

/** Free bytes on the file system of `folder`, or `undefined` when it cannot be told. */
const freeBytes = (folder: string) => {
  try {
    const stats = statfsSync(folder)
    return stats.bavail * stats.bsize
  } catch {
    return undefined
  }
}

/**
 * What the recordings in `parent` take together, `own` left out. A gateway under Compose with debug mode in its
 * command starts a recording at every start (a reboot, a crash), so their sum is what fills a disk. 0 when it cannot
 * be told.
 */
const earlierBytes = (parent: string, own: string) => {
  let sum = 0
  try {
    for (const entry of readdirSync(parent, { withFileTypes: true })) {
      if (!entry.isDirectory() || join(parent, entry.name) === own) continue
      const folder = join(parent, entry.name)
      for (const file of readdirSync(folder, { withFileTypes: true })) {
        if (file.isFile()) sum += statSync(join(folder, file.name)).size
      }
    }
  } catch {
    return sum
  }
  return sum
}

/**
 * The recording's size limit: `wanted`, or half of what is free on its disk when that is less, so the outbox and the
 * history that share the disk keep room, and no more than `total` less what the earlier recordings beside it take.
 */
export const recordingLimit = (wanted: number, free: number | undefined, earlier = 0, total = DEFAULT_TOTAL_BYTES) =>
  Math.max(0, Math.min(wanted, total - earlier, free === undefined ? wanted : Math.floor(free / 2)))

/** What a recording holds beside its manifest. */
const RECORDED_FILES = ["bacnet.pcap", "frames.ndjson", "log.ndjson", "spans.ndjson", "metrics.ndjson"]

/** A secret value as text, whether it is `Redacted` or not. */
const secretText = (secret: Redacted.Redacted | string) =>
  Redacted.isRedacted(secret) ? Redacted.value(secret) : secret

/**
 * Start a recording in a new folder under `options.parent` for as long as the scope lasts and debug mode is on: the
 * folder and its manifest now, the files as records come, the manifest again every minute and when the scope closes.
 * `undefined`, with one warning, when the folder cannot be made (a read-only config folder): the gateway then runs in
 * debug mode without a recording. A write that fails later stops the recording, not the gateway.
 */
export const makeDebugRecording = Effect.fn("makeDebugRecording")(function* (options: RecordingOptions) {
  const fs = yield* FileSystem.FileSystem
  const startedAt = Date.now()
  const made = yield* makeRecordingFolder(fs, options.parent, recordingName(startedAt)).pipe(
    // Each file is made once, now, and written through its handle: the folder is one another process may write, and a
    // name in it may stand for another file by the time of the next write.
    Effect.flatMap((folder) =>
      Effect.map(
        Effect.forEach(RECORDED_FILES, (file) =>
          Effect.map(fs.open(join(folder, file), { flag: "wx" }), (handle) => [file, handle] as const)
        ),
        (handles) => ({ folder, handles: new Map<string, FileSystem.File>(handles) })
      )
    ),
    Effect.result
  )
  if (Result.isFailure(made)) {
    yield* Effect.logWarning(
      "debug recording off: could not make its folder; debug mode runs without it (run the gateway from a folder it may write to)"
    ).pipe(
      Effect.annotateLogs({
        folder: homeRelative(options.parent),
        error: made.failure.message,
        code: "debug-recording-off"
      })
    )
    return undefined
  }
  const { folder, handles } = made.success
  const maxBytes = recordingLimit(
    options.maxBytes ?? DEFAULT_MAX_BYTES,
    freeBytes(folder),
    earlierBytes(options.parent, folder)
  )
  const path = (file: string) => join(folder, file)
  // Debug mode's own clock: monotonic, so a clock step at boot neither ends the recording early nor keeps it going.
  const endsAt = performance.now() + options.hours * 3_600_000
  const pending = new Map<string, Array<Uint8Array>>()
  let pendingBytes = 0
  const maxDatagramBytes = Math.floor(maxBytes * DATAGRAM_SHARE)
  let datagramBytes = 0
  const totals = { bytes: 0, datagrams: 0, logLines: 0, spans: 0, metricSnapshots: 0, leftOut: 0 }
  const state: {
    stopped: string | undefined
    full: boolean
    /** The datagrams' own share is used up. */
    datagramsFull: boolean
    /** Names came with a config applied since the manifest was written. */
    manifestDue: boolean
    ended: boolean
    behind: boolean
    /** Said once in the log: `full`, `ended`, `behind`. */
    said: Set<string>
  } = {
    stopped: undefined,
    full: false,
    datagramsFull: false,
    manifestDue: false,
    ended: false,
    behind: false,
    said: new Set()
  }

  // The secrets the gateway knows: the ones of this config now, and the log ring's as it learns more (a broker
  // password set on the status page). Every line is scrubbed of them, and of a URL's login, before it is queued.
  const ownSecrets = (yield* knownSecrets(options.config)).map(secretText).filter((secret) => secret.length >= 4)
  let ringSecrets: ReadonlySet<string> | undefined
  const scrub = (text: string) =>
    redactText(text, ringSecrets === undefined ? ownSecrets : [...ownSecrets, ...ringSecrets])

  // The names in the configs applied since the start: `debug export` replaces them too. Never a config's own problem.
  const knownNames = new Set(kindsOf(redactJson(options.config)).map(nameKey))
  const appliedNames: Array<NameOfKind> = []
  const applied = (config: GatewayConfig) => {
    try {
      for (const each of kindsOf(redactJson(config))) {
        if (knownNames.has(nameKey(each))) continue
        knownNames.add(nameKey(each))
        appliedNames.push(each)
        state.manifestDue = true
      }
    } catch {
      totals.leftOut++
    }
  }

  const queue = (file: string, bytes: Uint8Array) => {
    if (state.stopped !== undefined || state.full || state.ended) return false
    if (performance.now() >= endsAt) {
      state.ended = true
      return false
    }
    if (totals.bytes + bytes.length > maxBytes) {
      state.full = true
      totals.leftOut++
      return false
    }
    if (pendingBytes + bytes.length > MAX_PENDING_BYTES) {
      state.behind = true
      totals.leftOut++
      return false
    }
    totals.bytes += bytes.length
    pendingBytes += bytes.length
    const chunks = pending.get(file)
    if (chunks === undefined) pending.set(file, [bytes])
    else chunks.push(bytes)
    return true
  }
  const queueLine = (file: string, value: unknown) => queue(file, encoder.encode(scrub(jsonLine(value))))

  const manifest = (ended: number | undefined) => ({
    tool: "ot-gateway",
    version: options.version,
    startedAt: localIsoTime(startedAt),
    ...(ended === undefined ? {} : { endedAt: localIsoTime(ended) }),
    debugHours: options.hours,
    maxBytes,
    host: { hostname: hostname(), platform: platform(), release: release(), arch: arch(), node: process.version },
    networks: networks(),
    configPath: options.configPath ?? null,
    config: redactJson(options.config),
    ...(appliedNames.length === 0 ? {} : { appliedNames }),
    environment: Object.keys(options.env)
      .filter((name) => /^(OT_GATEWAY_|OTEL_)/.test(name) && (options.env[name] ?? "") !== "")
      .toSorted(),
    files: RECORDED_FILES,
    notes: [
      "The gateway's own address in bacnet.pcap is the address its BACnet socket is bound to (0.0.0.0 for every address), not the interface's.",
      "A datagram whose send failed is not in bacnet.pcap or frames.ndjson; its request span says so."
    ],
    totals: { ...totals },
    ...(state.full ? { full: `stopped at ${maxBytes} bytes; ${totals.leftOut} records left out` } : {}),
    ...(state.datagramsFull ? { datagramsFull: `datagrams stopped at ${maxDatagramBytes} bytes` } : {}),
    ...(state.ended ? { endedWithDebugMode: true } : {}),
    ...(state.stopped === undefined ? {} : { stopped: state.stopped })
  })
  const writeManifest = (ended: number | undefined) =>
    writeAtomically(path("manifest.json"), scrub(`${JSON.stringify(manifest(ended), null, 2)}\n`)).pipe(
      Effect.provideService(FileSystem.FileSystem, fs)
    )

  yield* writeManifest(undefined)
  queue("bacnet.pcap", pcapHeader())
  yield* Effect.logInfo("debug recording started").pipe(Effect.annotateLogs({ folder: homeRelative(folder), maxBytes }))

  /** Say once in the log what changed: the limit reached, debug mode over, the disk behind. */
  const sayOnce = (key: string, message: string) =>
    state.said.has(key)
      ? Effect.void
      : Effect.andThen(
          Effect.sync(() => state.said.add(key)),
          Effect.logWarning(message).pipe(Effect.annotateLogs({ folder: homeRelative(folder), bytes: totals.bytes }))
        )

  // Uninterruptible: a batch taken out of `pending` is written whole, so a stop never leaves half a pcap record.
  const flush = Effect.uninterruptible(
    Effect.gen(function* () {
      if (state.full)
        yield* sayOnce(
          "full",
          "debug recording full: it stopped growing at its size limit (500 MB, half the free space, or 2 GB for all the recordings in debug/ together: move older ones away)"
        )
      if (state.datagramsFull)
        yield* sayOnce(
          "datagrams",
          "debug recording leaves out further BACnet datagrams: they used up their share of its size limit; the log, spans and metrics go on"
        )
      if (state.behind) yield* sayOnce("behind", "debug recording falls behind the disk: records are left out")
      if (state.ended) yield* sayOnce("ended", "debug recording ended with debug mode")
      if (state.stopped !== undefined) return
      for (const [file, chunks] of pending) {
        if (chunks.length === 0) continue
        pending.set(file, [])
        const bytes = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0))
        pendingBytes -= bytes.length
        let at = 0
        for (const chunk of chunks) {
          bytes.set(chunk, at)
          at += chunk.length
        }
        // A folder moved or deleted meanwhile ends the recording: its files would grow where nobody finds them.
        yield* fs.stat(path(file))
        yield* handles.get(file)?.writeAll(bytes) ?? Effect.void
      }
      if (state.manifestDue) {
        state.manifestDue = false
        yield* writeManifest(undefined)
      }
    }).pipe(
      Effect.catchTag("PlatformError", (error) =>
        Effect.gen(function* () {
          state.stopped = error.message
          pending.clear()
          pendingBytes = 0
          yield* Effect.logWarning("debug recording stopped: could not write to its folder; the gateway runs on").pipe(
            Effect.annotateLogs({ folder: homeRelative(folder), error: error.message })
          )
        })
      )
    )
  )

  const writeMetrics = Effect.gen(function* () {
    const snapshots = yield* Metric.snapshot
    totals.metricSnapshots++
    queueLine("metrics.ndjson", {
      t: localIsoTime(Date.now()),
      metrics: snapshots
        .filter((snapshot) => snapshot.id.startsWith("ot_gateway_"))
        .map(({ id, type, attributes, state: value }) => ({ id, type, attributes: attributes ?? {}, state: value }))
    })
    if (totals.metricSnapshots % MANIFEST_EVERY_SNAPSHOTS === 0 && state.stopped === undefined) {
      yield* writeManifest(undefined).pipe(Effect.catchTag("PlatformError", () => Effect.void))
    }
  })

  // The tap and the logger run on the gateway's own fibers: whatever goes wrong here is left out, never thrown there.
  const tap = (record: DatagramRecord) => {
    try {
      const wallMs = Date.now()
      totals.datagrams++
      if (state.datagramsFull) {
        totals.leftOut++
        return
      }
      const packet = pcapRecord(record, wallMs)
      const line = encoder.encode(scrub(jsonLine(frameLine(record, wallMs))))
      const size = (packet?.length ?? 0) + line.length
      if (datagramBytes + size > maxDatagramBytes) {
        state.datagramsFull = true
        totals.leftOut++
        return
      }
      datagramBytes += size
      if (packet !== undefined) queue("bacnet.pcap", packet)
      queue("frames.ndjson", line)
    } catch {
      totals.leftOut++
    }
  }

  const logger = Logger.make((log) => {
    try {
      if (ringSecrets === undefined) {
        const ring = Context.getOption(log.fiber.context, GatewayLogs)
        if (Option.isSome(ring)) ringSecrets = ring.value.secrets
      }
      const structured = Logger.formatStructured.log(log)
      totals.logLines++
      queueLine("log.ndjson", {
        t: localIsoTime(log.date.getTime()),
        level: structured.level,
        message: structured.message,
        ...(Object.keys(structured.annotations).length === 0 ? {} : { annotations: structured.annotations }),
        ...(structured.cause === undefined ? {} : { cause: structured.cause })
      })
    } catch {
      totals.leftOut++
    }
  })

  const ended = (span: Tracer.Span) => {
    try {
      const line = spanLine(span)
      if (line === undefined) return
      totals.spans++
      queueLine("spans.ndjson", line)
    } catch {
      totals.leftOut++
    }
  }

  yield* Effect.addFinalizer(() =>
    step(writeMetrics).pipe(Effect.andThen(step(flush)), Effect.andThen(step(writeManifest(Date.now()))))
  )
  yield* flush.pipe(Effect.repeat(Schedule.spaced(FLUSH_EVERY)), Effect.forkScoped)
  yield* writeMetrics.pipe(Effect.repeat(Schedule.spaced(METRICS_EVERY)), Effect.forkScoped)

  /** `effect` recorded: its datagrams, its log lines and its spans. */
  const record = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.flatMap(Effect.tracer, (inner) =>
      effect.pipe(
        Effect.withTracer(recordingTracer(inner, ended)),
        Effect.provide(Logger.layer([logger], { mergeWithExisting: true })),
        Effect.provideService(DatagramTap, tap)
      )
    )

  return { folder, record, applied, totals: () => ({ ...totals }) } as const
})

/** One step of closing the recording: done within `CLOSE_DEADLINE`, or left, never failing the stop. */
const step = <E>(effect: Effect.Effect<void, E>) =>
  effect.pipe(Effect.timeoutOrElse({ duration: CLOSE_DEADLINE, orElse: () => Effect.void }), Effect.ignore)

/**
 * A new folder `name` under `parent`, never one a run made before: `name-2`, `name-3`… when it is taken (two runs
 * started in the same second).
 */
const makeRecordingFolder = (fs: FileSystem.FileSystem, parent: string, name: string) =>
  Effect.gen(function* () {
    if (yield* isLink(parent)) {
      return yield* PlatformError.systemError({
        _tag: "BadResource",
        module: "FileSystem",
        method: "makeDirectory",
        pathOrDescriptor: parent,
        description: "it is a link: make the folder itself"
      })
    }
    yield* fs.makeDirectory(parent, { recursive: true })
    for (let attempt = 1; ; attempt++) {
      const folder = join(parent, attempt === 1 ? name : `${name}-${attempt}`)
      const made = yield* fs.makeDirectory(folder).pipe(Effect.result)
      if (Result.isSuccess(made)) return folder
      if (made.failure.reason._tag !== "AlreadyExists" || attempt >= 20) return yield* made.failure
    }
  })

export type DebugRecording = NonNullable<Effect.Success<ReturnType<typeof makeDebugRecording>>>
