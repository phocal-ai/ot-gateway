/**
 * The Logs tab as pure functions: the gateway's log lines (`/api/logs`) kept across polls by asking only for the
 * ones after the last it has, narrowed by level and by text, and written out as text to copy or download.
 */
import { type LogLine, type LogPage, matchesWords } from "@ot-gateway/api"
import { clockTime } from "./status"

/** What the level filter shows: problems only (the default), or every line the gateway keeps. */
export const logLevels = [
  { id: "warn", label: "Warnings and errors" },
  { id: "error", label: "Errors" },
  { id: "info", label: "Everything" }
] as const
export type LogLevelChoice = (typeof logLevels)[number]["id"]

export const isLogLevelChoice = (value: string | null | undefined): value is LogLevelChoice =>
  logLevels.some((level) => level.id === value)

/** The lines the page knows, oldest first, and what the gateway said about its ring with the last answer. */
export interface KnownLogs {
  readonly lines: ReadonlyArray<LogLine>
  /** Lines the gateway's ring let go since it started: older ones are only in its own output. */
  readonly dropped: number
  readonly maxLines: number
  /** The gateway's clock at the last answer. */
  readonly now: number
  /** The gateway run the lines are from, when it names its runs. */
  readonly run: string | undefined
}

/** The most lines the page keeps: twice what the gateway's ring holds at once is days of a quiet gateway. */
export const MAX_KNOWN_LINES = 2000

/** What to ask for next: only the lines after the newest known. */
export const logsAfter = (known: KnownLogs | undefined) => known?.lines.at(-1)?.id

/**
 * The known lines with an answer to `after` added. A gateway that restarted counts its ids from 1 again: when its
 * answer names another run, the known lines go and the next poll asks for everything (`logsAfter` of no lines); an
 * older gateway answers with everything it keeps, and lines that do not continue the known ones replace them.
 */
export const mergeLogs = (known: KnownLogs | undefined, page: LogPage, after: number | undefined): KnownLogs => {
  const about = { dropped: page.dropped, maxLines: page.maxLines, now: page.now, run: page.run }
  const first = page.lines[0]
  if (known === undefined || after === undefined) return { lines: page.lines, ...about }
  // Another run: what came is only what it logged after the id asked for, so the rest of it is asked for next.
  if (page.run !== undefined && known.run !== undefined && page.run !== known.run) return { lines: [], ...about }
  if (first === undefined) return { lines: known.lines, ...about }
  // An id at or before the one asked after: the gateway started over.
  if (first.id <= after) return { lines: page.lines, ...about }
  const lines = [...known.lines, ...page.lines]
  return { lines: lines.length > MAX_KNOWN_LINES ? lines.slice(-MAX_KNOWN_LINES) : lines, ...about }
}

const severity: Readonly<Record<string, number>> = { TRACE: 0, DEBUG: 1, INFO: 2, WARN: 3, ERROR: 4, FATAL: 5 }
const least: Readonly<Record<LogLevelChoice, number>> = { info: 0, warn: 3, error: 4 }

/** Whether a line is a problem: a warning or worse. A level the page does not know counts as one, to be seen. */
export const isProblem = (line: Pick<LogLine, "level">) => (severity[line.level] ?? 5) >= 3

/** A line's annotations as text: `device=meter error="no reply"`. */
export const annotationText = (line: Pick<LogLine, "annotations">) =>
  Object.entries(line.annotations ?? {})
    .map(([key, value]) => `${key}=${/[\s"=]/.test(value) || value === "" ? JSON.stringify(value) : value}`)
    .join(" ")

/** The lines at `level` or above whose message, annotations or cause hold every word of `query`, newest first. */
export const filterLogs = (lines: ReadonlyArray<LogLine>, level: LogLevelChoice, query: string) =>
  lines
    .filter(
      (line) =>
        (severity[line.level] ?? 5) >= least[level] &&
        matchesWords(`${line.level} ${line.message} ${annotationText(line)} ${line.cause ?? ""}`, query)
    )
    .toReversed()

/** How many warnings and how many errors are among `lines`, for the filter's labels. */
export const logCounts = (lines: ReadonlyArray<LogLine>) => ({
  warnings: lines.filter((line) => line.level === "WARN").length,
  errors: lines.filter((line) => (severity[line.level] ?? 5) >= 4).length
})

/** What a client or a device wrote into a line, without control characters: the text is pasted into terminals. */
const printable = (text: string) => text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "?")

/** The lines as text, oldest first, one per line as the gateway's own output has them, a cause indented below. */
export const logsAsText = (lines: ReadonlyArray<LogLine>) =>
  lines
    .toSorted((a, b) => a.id - b.id)
    .map((line) => {
      const annotations = annotationText(line)
      const head = printable(
        `${new Date(line.at).toISOString()} ${line.level.padEnd(5)} ${line.message}${annotations === "" ? "" : ` ${annotations}`}`
      )
      return line.cause === undefined
        ? head
        : `${head}\n${line.cause
            .split("\n")
            .map((row) => `    ${printable(row)}`)
            .join("\n")}`
    })
    .join("\n")

const two = (value: number) => String(value).padStart(2, "0")

/** A file name for the downloaded lines: `ot-gateway-log-2026-11-24T14-21.txt`, in the browser's time zone. */
export const logFileName = (at: number) => {
  const moment = new Date(at)
  return `ot-gateway-log-${moment.getFullYear()}-${two(moment.getMonth() + 1)}-${two(moment.getDate())}T${two(moment.getHours())}-${two(moment.getMinutes())}.txt`
}

/** What the page says above an empty list. */
export const emptyLogsText = (known: KnownLogs, level: LogLevelChoice, query: string) => {
  if (known.lines.length === 0) return "The gateway has logged nothing yet."
  if (query.trim() !== "") return "No line matches."
  return level === "info"
    ? "No line matches."
    : `No ${level === "error" ? "errors" : "warnings or errors"} since ${clockTime(known.lines[0]?.at ?? known.now, known.now)}: the gateway runs quietly.`
}
