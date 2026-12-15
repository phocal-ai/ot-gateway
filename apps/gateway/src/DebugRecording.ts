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
import { BvlcFunction, ConfirmedService, decodeFrame, nameOf, UnconfirmedService } from "@ot-gateway/bacnet"
import { DatagramTap, type DatagramRecord, type GatewayConfig } from "@ot-gateway/core"
import { Effect, Exit, FileSystem, Logger, Metric, Option, Result, Schedule, Tracer } from "effect"
import * as NetAddress from "effect/net/NetAddress"
import { arch, hostname, networkInterfaces, platform, release } from "node:os"
import { join } from "node:path"
import { localIsoTime } from "./Output.ts"
import { redactJson } from "./Support.ts"

/** 500 MB: hours of a busy BACnet network, and still a file a laptop can hand on. */
export const DEFAULT_MAX_BYTES = 500 * 1024 * 1024

/** How often queued records are appended to their files. */
const FLUSH_EVERY = "1 second"
/** How often the metrics are written. */
const METRICS_EVERY = "10 seconds"

/** The folder's name for a recording started at `at`, in this machine's time: `2026-12-15-0620`. */
export const recordingName = (at: number) => {
  const iso = localIsoTime(at)
  return `${iso.slice(0, 10)}-${iso.slice(11, 13)}${iso.slice(14, 16)}`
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

/** What the gateway's codec made of a datagram: the APDU's kind, service and invoke ID, or why it could not read it. */
export const frameSummary = (payload: Uint8Array): Record<string, string | number | boolean> => {
  const decoded = decodeFrame(payload)
  if (Result.isFailure(decoded)) return { unreadable: decoded.failure.message }
  const frame = decoded.success
  if (frame === undefined) return { bvlc: nameOf(BvlcFunction, payload[1] ?? -1) }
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
  readonly folder: string
  readonly config: GatewayConfig
  readonly configPath: string | undefined
  readonly version: string
  readonly hours: number
  readonly maxBytes?: number
  /** The environment, for the names of the variables that are set (never their values). */
  readonly env: Readonly<Record<string, string | undefined>>
}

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

/**
 * Start a recording in `options.folder` for as long as `scope` lasts: the folder and its manifest now, the files as
 * records come, and the manifest again with the totals when the scope closes. Fails only when the folder cannot be
 * made, before the gateway starts; a write that fails later stops the recording, not the gateway.
 */
export const makeDebugRecording = Effect.fn("makeDebugRecording")(function* (options: RecordingOptions) {
  const fs = yield* FileSystem.FileSystem
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES
  yield* fs.makeDirectory(options.folder, { recursive: true })
  const path = (file: string) => join(options.folder, file)
  const startedAt = Date.now()
  const pending = new Map<string, Array<Uint8Array>>()
  const totals = { bytes: 0, datagrams: 0, logLines: 0, spans: 0, metricSnapshots: 0, leftOut: 0 }
  const state: { stopped: string | undefined; full: boolean } = { stopped: undefined, full: false }

  const queue = (file: string, bytes: Uint8Array) => {
    if (state.stopped !== undefined || state.full) {
      totals.leftOut++
      return false
    }
    if (totals.bytes + bytes.length > maxBytes) {
      state.full = true
      totals.leftOut++
      return false
    }
    totals.bytes += bytes.length
    const chunks = pending.get(file)
    if (chunks === undefined) pending.set(file, [bytes])
    else chunks.push(bytes)
    return true
  }
  const queueLine = (file: string, value: unknown) => queue(file, encoder.encode(jsonLine(value)))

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
    environment: Object.keys(options.env)
      .filter((name) => /^(OT_GATEWAY_|OTEL_)/.test(name) && (options.env[name] ?? "") !== "")
      .toSorted(),
    files: ["bacnet.pcap", "frames.ndjson", "log.ndjson", "spans.ndjson", "metrics.ndjson"],
    totals: { ...totals },
    ...(state.full ? { full: `stopped at ${maxBytes} bytes; ${totals.leftOut} records left out` } : {}),
    ...(state.stopped === undefined ? {} : { stopped: state.stopped })
  })
  const writeManifest = (ended: number | undefined) =>
    fs.writeFileString(path("manifest.json"), `${JSON.stringify(manifest(ended), null, 2)}\n`)

  yield* writeManifest(undefined)
  queue("bacnet.pcap", pcapHeader())

  const flush = Effect.gen(function* () {
    if (state.stopped !== undefined) return
    for (const [file, chunks] of pending) {
      if (chunks.length === 0) continue
      pending.set(file, [])
      const bytes = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0))
      let at = 0
      for (const chunk of chunks) {
        bytes.set(chunk, at)
        at += chunk.length
      }
      yield* fs.writeFile(path(file), bytes, { flag: "a" })
    }
  }).pipe(
    Effect.catchTag("PlatformError", (error) =>
      Effect.gen(function* () {
        state.stopped = error.message
        pending.clear()
        yield* Effect.logWarning("debug recording stopped: could not write to its folder; the gateway runs on").pipe(
          Effect.annotateLogs({ folder: options.folder, error: error.message })
        )
      })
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
  })

  const tap = (record: DatagramRecord) => {
    const wallMs = Date.now()
    totals.datagrams++
    const packet = pcapRecord(record, wallMs)
    if (packet !== undefined) queue("bacnet.pcap", packet)
    queueLine("frames.ndjson", frameLine(record, wallMs))
  }

  const logger = Logger.make((log) => {
    const structured = Logger.formatStructured.log(log)
    totals.logLines++
    queueLine("log.ndjson", {
      t: localIsoTime(log.date.getTime()),
      level: structured.level,
      message: structured.message,
      ...(Object.keys(structured.annotations).length === 0 ? {} : { annotations: structured.annotations }),
      ...(structured.cause === undefined ? {} : { cause: structured.cause })
    })
  })

  const ended = (span: Tracer.Span) => {
    const line = spanLine(span)
    if (line === undefined) return
    totals.spans++
    queueLine("spans.ndjson", line)
  }

  yield* Effect.addFinalizer(() =>
    writeMetrics.pipe(
      Effect.andThen(flush),
      Effect.andThen(writeManifest(Date.now())),
      Effect.catchTag("PlatformError", () => Effect.void)
    )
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

  return { folder: options.folder, record, totals: () => ({ ...totals }) } as const
})

export type DebugRecording = Effect.Success<ReturnType<typeof makeDebugRecording>>
