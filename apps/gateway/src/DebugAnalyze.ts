/**
 * `ot-gateway debug analyze <folder>`: what a debug recording (`DebugRecording.ts`) says went wrong, as findings a
 * person reads in a minute and an agent starts from, instead of reading hundreds of megabytes of lines.
 *
 * It reads the folder's files as they are (a raw recording or a shared copy from `debug export`) and works out:
 *
 *   requests    per device address and service: how many, how many failed and how (timeout, error class and code,
 *               reject, abort), the median and slowest round trip
 *   cycles      per device: how many polling cycles, how many failed, the slowest
 *   frames      datagrams the codec could not read (with the first ones as hex), Rejects and Aborts, segmented
 *               answers, requests sent again on the same invoke ID (a device that needed a resend)
 *   devices     every device that answered Who-Is, with its vendor id, maximum APDU and segmentation
 *   log         warnings and errors by message: how many, first and last time
 *   process     memory at the start and the end, the worst event-loop lag
 *   notes       what the person wrote down during the test (`debug note`), in time order
 *
 * Every finding has a severity, a short title, the detail and where in the folder to look. Nothing here talks to a
 * device or a broker.
 */
import { Effect, FileSystem, Schema } from "effect"
import { basename, dirname, join, resolve } from "node:path"
import { isLink, ownFilesOnly } from "./SafeFile.ts"

/** A debug command that could not do its work: no recording there, a copy in the way, names left in a copy. */
export class DebugFailed extends Schema.TaggedError<DebugFailed>()("DebugFailed", {
  message: Schema.String,
  code: Schema.String,
  hint: Schema.String
}) {}

export type Severity = "problem" | "warning" | "info"

/**
 * What a finding is about, the same word in every recording and every release, so a finding can be told apart from
 * its wording: the field eval (`evals/field/`) matches a person's verdict to a finding by its kind and subject.
 */
export type FindingKind =
  | "requests-failed"
  | "requests-slow"
  | "cycles-failed"
  | "unreadable-datagrams"
  | "requests-resent"
  | "rejects-aborts"
  | "segmented-answers"
  | "log"
  | "memory-growth"
  | "event-loop-lag"
  | "records-left-out"
  | "stopped-early"
  | "no-end"

export interface Finding {
  readonly severity: Severity
  readonly kind: FindingKind
  /** Which one of its kind: the peer and service, the device, the log level and message; empty for the recording as a whole. */
  readonly subject: string
  readonly title: string
  readonly detail: string
  /** The file, and what to look for in it. */
  readonly evidence: string
}

export interface RequestStats {
  readonly peer: string
  readonly service: string
  readonly count: number
  readonly outcomes: Readonly<Record<string, number>>
  readonly errors: Readonly<Record<string, number>>
  /** Over the requests that were answered: a timeout's wait says nothing about the device's speed. */
  readonly medianMs: number
  readonly slowestMs: number
}

export interface CycleStats {
  readonly device: string
  readonly count: number
  readonly failed: number
  readonly slowestMs: number
}

export interface Analysis {
  readonly folder: string
  readonly startedAt: string | undefined
  readonly endedAt: string | undefined
  readonly version: string | undefined
  readonly findings: ReadonlyArray<Finding>
  readonly requests: ReadonlyArray<RequestStats>
  readonly cycles: ReadonlyArray<CycleStats>
  readonly devices: ReadonlyArray<Readonly<Record<string, unknown>>>
  readonly notes: ReadonlyArray<{ readonly t: string; readonly text: string }>
  readonly counts: {
    readonly datagrams: number
    readonly unreadable: number
    readonly rejects: number
    readonly aborts: number
    readonly segmented: number
    readonly resent: number
    readonly logLines: number
    readonly spans: number
  }
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** Lines of an NDJSON file as objects; a line that is not a JSON object is skipped (a cut last line). */
export const parseLines = (text: string): ReadonlyArray<Readonly<Record<string, unknown>>> =>
  text.split("\n").flatMap((line) => {
    if (line.trim() === "") return []
    try {
      const value: unknown = JSON.parse(line)
      return isRecord(value) ? [value] : []
    } catch {
      return []
    }
  })

const text = (value: unknown) => (typeof value === "string" ? value : value === undefined ? "" : JSON.stringify(value))
const number = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : undefined)
const record = (value: unknown): Readonly<Record<string, unknown>> => (isRecord(value) ? value : {})

const median = (values: ReadonlyArray<number>) => {
  if (values.length === 0) return 0
  const sorted = values.toSorted((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? (sorted[middle] ?? 0) : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2
}

const round = (ms: number) => Math.round(ms * 10) / 10

const increment = (counts: Record<string, number>, key: string) => {
  counts[key] = (counts[key] ?? 0) + 1
}

/** Per peer and service, from the `BACnet.request` spans. */
export const requestStats = (spans: ReadonlyArray<Readonly<Record<string, unknown>>>): ReadonlyArray<RequestStats> => {
  const groups = new Map<
    string,
    {
      peer: string
      service: string
      count: number
      ms: Array<number>
      outcomes: Record<string, number>
      errors: Record<string, number>
    }
  >()
  for (const span of spans) {
    if (span["name"] !== "BACnet.request") continue
    const attributes = record(span["attributes"])
    const peer = text(attributes["bacnet.peer"])
    const service = text(attributes["bacnet.service"])
    const key = `${peer} ${service}`
    const group = groups.get(key) ?? { peer, service, count: 0, ms: [], outcomes: {}, errors: {} }
    groups.set(key, group)
    const outcome = text(attributes["bacnet.outcome"]) || text(span["outcome"])
    group.count++
    if (outcome !== "timeout" && outcome !== "interrupted") group.ms.push(number(span["ms"]) ?? 0)
    increment(group.outcomes, outcome)
    const detail = [attributes["bacnet.error_class"], attributes["bacnet.error_code"], attributes["bacnet.reason"]]
      .filter((part) => part !== undefined)
      .map(text)
      .join("/")
    if (detail !== "") increment(group.errors, `${outcome}: ${detail}`)
  }
  return [...groups.values()]
    .map((group) => ({
      peer: group.peer,
      service: group.service,
      count: group.count,
      outcomes: group.outcomes,
      errors: group.errors,
      medianMs: round(median(group.ms)),
      slowestMs: round(Math.max(0, ...group.ms))
    }))
    .toSorted((a, b) => a.peer.localeCompare(b.peer) || a.service.localeCompare(b.service))
}

/** Per device, from the `Device.pollCycle` spans. */
export const cycleStats = (spans: ReadonlyArray<Readonly<Record<string, unknown>>>): ReadonlyArray<CycleStats> => {
  const groups = new Map<string, { count: number; failed: number; slowestMs: number }>()
  for (const span of spans) {
    if (span["name"] !== "Device.pollCycle") continue
    const attributes = record(span["attributes"])
    const device = text(attributes["ot_gateway.device"])
    const group = groups.get(device) ?? { count: 0, failed: 0, slowestMs: 0 }
    groups.set(device, group)
    group.count++
    if (span["outcome"] !== "ok" || attributes["ot_gateway.outcome"] !== undefined) group.failed++
    group.slowestMs = Math.max(group.slowestMs, number(span["ms"]) ?? 0)
  }
  return [...groups.entries()]
    .map(([device, group]) => ({ device, ...group, slowestMs: round(group.slowestMs) }))
    .toSorted((a, b) => a.device.localeCompare(b.device))
}

/** How long two sends of one invoke ID to one peer may be apart to count as a resend: well past any request timeout. */
const RESEND_WINDOW_MS = 30_000

/** What the frames show: unreadable ones, Rejects, Aborts, segmented answers, resends. */
export const frameStats = (frames: ReadonlyArray<Readonly<Record<string, unknown>>>) => {
  const unreadable: Array<Readonly<Record<string, unknown>>> = []
  let rejects = 0
  let aborts = 0
  let segmented = 0
  let resent = 0
  const resentBy: Record<string, number> = {}
  const lastSent = new Map<string, { at: number; hex: string }>()
  for (const frame of frames) {
    if (frame["unreadable"] !== undefined) unreadable.push(frame)
    if (frame["apdu"] === "Reject") rejects++
    if (frame["apdu"] === "Abort") aborts++
    if (frame["segment"] !== undefined) segmented++
    // An answer closes the invoke ID: the same bytes on it later are the next poll (IDs wrap at 256), not a resend.
    if (frame["direction"] === "in" && frame["invokeId"] !== undefined && frame["apdu"] !== "ConfirmedRequest") {
      lastSent.delete(`${text(frame["peer"])} ${text(frame["invokeId"])}`)
    }
    if (frame["direction"] === "out" && frame["apdu"] === "ConfirmedRequest") {
      const key = `${text(frame["peer"])} ${text(frame["invokeId"])}`
      const at = Date.parse(text(frame["t"]))
      const before = lastSent.get(key)
      // The same request again on the same invoke ID, soon after: the device did not answer the first in time.
      if (before !== undefined && before.hex === frame["hex"] && at - before.at < RESEND_WINDOW_MS) {
        resent++
        increment(resentBy, text(frame["peer"]))
      }
      lastSent.set(key, { at, hex: text(frame["hex"]) })
    }
  }
  return { unreadable, rejects, aborts, segmented, resent, resentBy }
}

/** Warnings and errors by message. */
export const logStats = (lines: ReadonlyArray<Readonly<Record<string, unknown>>>) => {
  const groups = new Map<string, { level: string; message: string; count: number; first: string; last: string }>()
  for (const line of lines) {
    const level = text(line["level"])
    if (level !== "WARN" && level !== "ERROR" && level !== "FATAL") continue
    const message = text(line["message"])
    const key = `${level} ${message}`
    const t = text(line["t"])
    const group = groups.get(key) ?? { level, message, count: 0, first: t, last: t }
    groups.set(key, group)
    group.count++
    group.last = t
  }
  return [...groups.values()].toSorted((a, b) => b.count - a.count)
}

/** Devices that answered Who-Is, from the debug lines (one per instance and address). */
export const answeredWhoIs = (lines: ReadonlyArray<Readonly<Record<string, unknown>>>) => {
  const devices = new Map<string, Readonly<Record<string, unknown>>>()
  for (const line of lines) {
    if (line["message"] !== "BACnet device answered Who-Is") continue
    const annotations = record(line["annotations"])
    devices.set(`${text(annotations["instance"])} ${text(annotations["peer"])}`, annotations)
  }
  return [...devices.values()]
}

/**
 * A gauge's value in a metrics line: the series whose attribute `key` is `value` (memory has `kind` rss and heap, the
 * event loop's lag `quantile` p99 and max, and their sum means nothing).
 */
const gauge = (line: Readonly<Record<string, unknown>> | undefined, id: string, key: string, value: string) => {
  const listed: unknown = line?.["metrics"]
  const metrics: ReadonlyArray<unknown> = Array.isArray(listed) ? listed : []
  for (const metric of metrics) {
    const entry = record(metric)
    if (entry["id"] === id && record(entry["attributes"])[key] === value) return number(record(entry["state"])["value"])
  }
  return undefined
}

const MB = 1024 * 1024

/** Everything above as findings, worst first. */
export const analyze = (files: {
  readonly folder: string
  readonly manifest: Readonly<Record<string, unknown>>
  readonly frames: ReadonlyArray<Readonly<Record<string, unknown>>>
  readonly log: ReadonlyArray<Readonly<Record<string, unknown>>>
  readonly spans: ReadonlyArray<Readonly<Record<string, unknown>>>
  readonly metrics: ReadonlyArray<Readonly<Record<string, unknown>>>
  readonly notes: ReadonlyArray<Readonly<Record<string, unknown>>>
}): Analysis => {
  const findings: Array<Finding> = []
  const requests = requestStats(files.spans)
  const cycles = cycleStats(files.spans)
  const frames = frameStats(files.frames)
  const logs = logStats(files.log)

  for (const stats of requests) {
    const failed = stats.count - (stats.outcomes["ok"] ?? 0)
    if (failed === 0) continue
    const share = failed / stats.count
    const how = Object.entries(stats.errors).length > 0 ? stats.errors : stats.outcomes
    findings.push({
      severity: share >= 0.5 ? "problem" : "warning",
      kind: "requests-failed",
      subject: `${stats.peer} ${stats.service}`,
      title: `${stats.service} to ${stats.peer}: ${failed} of ${stats.count} failed`,
      detail: Object.entries(how)
        .filter(([outcome]) => outcome !== "ok")
        .map(([outcome, count]) => `${count} ${outcome}`)
        .join(", "),
      evidence: `spans.ndjson: name BACnet.request, bacnet.peer ${stats.peer}, bacnet.service ${stats.service}`
    })
  }
  for (const stats of requests) {
    if (stats.slowestMs < 1000 && stats.medianMs < 250) continue
    findings.push({
      severity: stats.medianMs >= 1000 ? "problem" : "warning",
      kind: "requests-slow",
      subject: `${stats.peer} ${stats.service}`,
      title: `${stats.service} to ${stats.peer} is slow: median ${stats.medianMs} ms, slowest ${stats.slowestMs} ms`,
      detail: "a slow device makes long cycles; a round trip near the request timeout ends in resends and timeouts",
      evidence: `spans.ndjson: name BACnet.request, bacnet.peer ${stats.peer}, the ms field`
    })
  }
  for (const stats of cycles) {
    if (stats.failed === 0) continue
    findings.push({
      severity: stats.failed / stats.count >= 0.5 ? "problem" : "warning",
      kind: "cycles-failed",
      subject: stats.device,
      title: `device ${stats.device}: ${stats.failed} of ${stats.count} polling cycles failed`,
      detail: `slowest cycle ${stats.slowestMs} ms`,
      evidence: `spans.ndjson: name Device.pollCycle, ot_gateway.device ${stats.device}, ot_gateway.reason`
    })
  }
  if (frames.unreadable.length > 0) {
    findings.push({
      severity: "problem",
      kind: "unreadable-datagrams",
      subject: "",
      title: `${frames.unreadable.length} datagrams the gateway could not read`,
      detail: frames.unreadable
        .slice(0, 3)
        .map((frame) => `${text(frame["peer"])}: ${text(frame["unreadable"])} (${text(frame["hex"])})`)
        .join("; "),
      evidence: "frames.ndjson: lines with unreadable; each is a regression case for the codec"
    })
  }
  if (frames.resent > 0) {
    findings.push({
      severity: "warning",
      kind: "requests-resent",
      subject: "",
      title: `${frames.resent} requests sent again on the same invoke ID`,
      detail: Object.entries(frames.resentBy)
        .map(([peer, count]) => `${peer}: ${count}`)
        .join(", "),
      evidence: "frames.ndjson: ConfirmedRequest lines with the same peer, invokeId and hex"
    })
  }
  if (frames.rejects + frames.aborts > 0) {
    findings.push({
      severity: "warning",
      kind: "rejects-aborts",
      subject: "",
      title: `${frames.rejects} Rejects and ${frames.aborts} Aborts from devices`,
      detail:
        "a Reject is a request the device does not take; an Abort often means an answer too large for one segment",
      evidence: "frames.ndjson: apdu Reject or Abort, with its reason"
    })
  }
  if (frames.segmented > 0) {
    findings.push({
      severity: "info",
      kind: "segmented-answers",
      subject: "",
      title: `${frames.segmented} segmented answers`,
      detail: "the gateway asks for unsegmented answers; a device that segments anyway is worth a look",
      evidence: "frames.ndjson: lines with segment"
    })
  }
  for (const group of logs.slice(0, 10)) {
    findings.push({
      severity: group.level === "WARN" ? "warning" : "problem",
      kind: "log",
      // With the level: the same message at two levels is two groups, and so two findings.
      subject: `${group.level} ${group.message}`,
      title: `${group.count}× ${group.message}`,
      detail: `${group.level}, first ${group.first}, last ${group.last}`,
      evidence: `log.ndjson: message "${group.message}"`
    })
  }
  const firstMemory = gauge(files.metrics[0], "ot_gateway_process_memory_bytes", "kind", "rss")
  const lastMemory = gauge(files.metrics.at(-1), "ot_gateway_process_memory_bytes", "kind", "rss")
  if (
    firstMemory !== undefined &&
    lastMemory !== undefined &&
    files.metrics.length >= 30 &&
    lastMemory > firstMemory * 1.5
  ) {
    findings.push({
      severity: "warning",
      kind: "memory-growth",
      subject: "",
      title: `memory (RSS) grew from ${Math.round(firstMemory / MB)} MB to ${Math.round(lastMemory / MB)} MB`,
      detail: "half again over the recording; a leak shows as a steady climb, not a step",
      evidence: "metrics.ndjson: ot_gateway_process_memory_bytes over time"
    })
  }
  const lag = Math.max(
    0,
    ...files.metrics.map((line) => gauge(line, "ot_gateway_event_loop_lag_seconds", "quantile", "max") ?? 0)
  )
  if (lag >= 0.5) {
    findings.push({
      severity: lag >= 2 ? "problem" : "warning",
      kind: "event-loop-lag",
      subject: "",
      title: `the event loop lagged up to ${round(lag * 1000)} ms`,
      detail: "something blocked the gateway's thread; timers and answers waited",
      evidence: "metrics.ndjson: ot_gateway_event_loop_lag_seconds"
    })
  }
  const manifestTotals = record(files.manifest["totals"])
  if (files.manifest["full"] !== undefined || (number(manifestTotals["leftOut"]) ?? 0) > 0) {
    findings.push({
      severity: "info",
      kind: "records-left-out",
      subject: "",
      title: "the recording left records out",
      detail:
        text(files.manifest["full"]) ||
        text(files.manifest["datagramsFull"]) ||
        `${text(manifestTotals["leftOut"])} records left out`,
      evidence: "manifest.json: full, totals.leftOut"
    })
  }
  if (files.manifest["stopped"] !== undefined) {
    findings.push({
      severity: "warning",
      kind: "stopped-early",
      subject: "",
      title: "the recording stopped early",
      detail: text(files.manifest["stopped"]),
      evidence: "manifest.json: stopped"
    })
  }
  if (files.manifest["endedAt"] === undefined) {
    findings.push({
      severity: "info",
      kind: "no-end",
      subject: "",
      title: "the recording has no end",
      detail: "the gateway was still running, or stopped without closing it (a crash, a power cut)",
      evidence: "manifest.json: no endedAt"
    })
  }
  const order: Record<Severity, number> = { problem: 0, warning: 1, info: 2 }
  return {
    folder: files.folder,
    startedAt: typeof files.manifest["startedAt"] === "string" ? files.manifest["startedAt"] : undefined,
    endedAt: typeof files.manifest["endedAt"] === "string" ? files.manifest["endedAt"] : undefined,
    version: typeof files.manifest["version"] === "string" ? files.manifest["version"] : undefined,
    findings: findings.toSorted((a, b) => order[a.severity] - order[b.severity]),
    requests,
    cycles,
    devices: answeredWhoIs(files.log),
    notes: files.notes.map((note) => ({ t: text(note["t"]), text: text(note["text"]) })),
    counts: {
      datagrams: files.frames.length,
      unreadable: frames.unreadable.length,
      rejects: frames.rejects,
      aborts: frames.aborts,
      segmented: frames.segmented,
      resent: frames.resent,
      logLines: files.log.length,
      spans: files.spans.length
    }
  }
}

/** The analysis as a person reads it. */
export const formatAnalysis = (analysis: Analysis) => {
  const lines = [
    `Debug recording ${analysis.folder}`,
    `  ${analysis.startedAt ?? "?"} to ${analysis.endedAt ?? "(no end)"}, ot-gateway ${analysis.version ?? "?"}`,
    `  ${analysis.counts.datagrams} datagrams, ${analysis.counts.spans} spans, ${analysis.counts.logLines} log lines`,
    ""
  ]
  if (analysis.findings.length === 0) lines.push("No findings: every request answered, no warnings.")
  for (const finding of analysis.findings) {
    lines.push(`${finding.severity.toUpperCase().padEnd(8)}${finding.title}`)
    if (finding.detail !== "") lines.push(`        ${finding.detail}`)
    lines.push(`        see ${finding.evidence}`)
  }
  if (analysis.requests.length > 0) {
    lines.push("", "Requests (peer, service: count, median, slowest)")
    for (const stats of analysis.requests) {
      lines.push(`  ${stats.peer} ${stats.service}: ${stats.count}, ${stats.medianMs} ms, ${stats.slowestMs} ms`)
    }
  }
  if (analysis.devices.length > 0) {
    lines.push("", "Devices that answered Who-Is (instance, address, vendor id, max APDU, segmentation)")
    for (const device of analysis.devices) {
      lines.push(
        `  ${text(device["instance"])} ${text(device["peer"])} vendor ${text(device["vendorId"])}, ${text(device["maxApdu"])}, ${text(device["segmentation"])}`
      )
    }
  }
  if (analysis.notes.length > 0) {
    lines.push("", "Notes")
    for (const note of analysis.notes) lines.push(`  ${note.t} ${note.text}`)
  }
  return lines.join("\n")
}

/** Read a recording's files (each may be missing) and analyze them. */
export const analyzeFolder = Effect.fn("analyzeFolder")(function* (folder: string) {
  const fs = ownFilesOnly(yield* FileSystem.FileSystem)
  // A file the recording never wrote is empty; one that cannot be read must not pass for a recording with no problems.
  const read = (file: string) =>
    fs.readFileString(join(folder, file)).pipe(
      Effect.catchTag("PlatformError", (error) =>
        error.reason._tag === "NotFound"
          ? Effect.succeed("")
          : Effect.fail(
              new DebugFailed({
                message: `could not read ${join(folder, file)}: ${error.message}`,
                code: "debug-recording-missing",
                hint: "check the file's permissions; a file over 500 MB is more than one recording writes"
              })
            )
      )
    )
  const manifest = yield* readManifest(folder)
  return analyze({
    folder,
    manifest,
    frames: parseLines(yield* read("frames.ndjson")),
    log: parseLines(yield* read("log.ndjson")),
    spans: parseLines(yield* read("spans.ndjson")),
    metrics: parseLines(yield* read("metrics.ndjson")),
    notes: parseLines(yield* read("notes.ndjson"))
  })
})

/** A recording's manifest.json, which makes a folder a recording. The folder is a real one, not a link to another. */
export const readManifest = Effect.fn("readManifest")(function* (folder: string) {
  const fs = ownFilesOnly(yield* FileSystem.FileSystem)
  // debug/ is in the gateway's folder too: neither it nor the recording in it may lead somewhere else.
  const recording = resolve(folder)
  const parent = dirname(recording)
  if ((yield* isLink(recording)) || (basename(parent) === "debug" && (yield* isLink(parent)))) {
    return yield* new DebugFailed({
      message: `${folder} is a link, not a debug recording's own folder`,
      code: "debug-recording-missing",
      hint: "name the folder it leads to, if that is the recording you mean"
    })
  }
  const content = yield* fs.readFileString(join(folder, "manifest.json")).pipe(
    Effect.catchTag("PlatformError", () =>
      Effect.fail(
        new DebugFailed({
          message: `${folder} is not a debug recording: it has no manifest.json`,
          code: "debug-recording-missing",
          hint: "name a folder that run --debug made, in debug/ next to the config"
        })
      )
    )
  )
  // The manifest is one JSON object over many lines.
  return parseLines(content.replaceAll("\n", " "))[0] ?? {}
})
