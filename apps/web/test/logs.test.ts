/**
 * The Logs tab without a browser: lines kept across polls, a restart starting over, the level filter and the
 * search, and the lines as text for a bug report.
 */
import { describe, expect, it } from "@effect/vitest"
import type { LogLine, LogPage } from "@ot-gateway/api"
import {
  annotationText,
  emptyLogsText,
  filterLogs,
  isLogLevelChoice,
  isProblem,
  logCounts,
  logFileName,
  logsAfter,
  logsAsText,
  MAX_KNOWN_LINES,
  mergeLogs
} from "../src/lib/logs.ts"

const line = (id: number, level: string, message: string, extra: Partial<LogLine> = {}): LogLine => ({
  id,
  at: Date.UTC(2026, 10, 24, 13, 0, id),
  level,
  message,
  ...extra
})

const page = (lines: ReadonlyArray<LogLine>, dropped = 0, run?: string): LogPage => ({
  ...(run === undefined ? {} : { run }),
  now: Date.UTC(2026, 10, 24, 14, 0, 0),
  lines,
  maxLines: 500,
  maxBytes: 262_144,
  dropped
})

describe("mergeLogs", () => {
  it("takes the first answer whole, then adds only what comes after", () => {
    const first = mergeLogs(undefined, page([line(1, "INFO", "started"), line(2, "WARN", "device failing")]), undefined)
    expect(logsAfter(first)).toBe(2)
    const quiet = mergeLogs(first, page([], 3), 2)
    expect(quiet.lines).toHaveLength(2)
    expect(quiet.dropped).toBe(3)
    const more = mergeLogs(quiet, page([line(3, "INFO", "device recovered")]), 2)
    expect(more.lines.map((each) => each.id)).toEqual([1, 2, 3])
  })

  it("starts over when the gateway restarted: its ids count from 1 again", () => {
    const known = mergeLogs(undefined, page([line(40, "WARN", "before"), line(41, "INFO", "before too")]), undefined)
    const restarted = mergeLogs(known, page([line(1, "INFO", "OT Gateway starting"), line(2, "INFO", "ready")]), 41)
    expect(restarted.lines.map((each) => each.message)).toEqual(["OT Gateway starting", "ready"])
  })

  it("starts over on another run, also when it has logged past the id asked after", () => {
    const known = mergeLogs(
      undefined,
      page([line(11, "WARN", "run 1"), line(12, "INFO", "run 1 too")], 0, "a"),
      undefined
    )
    // The new run logged 14 lines before this poll: after=12 brings only its 13 and 14.
    const next = mergeLogs(known, page([line(13, "INFO", "run 2"), line(14, "INFO", "run 2 too")], 0, "b"), 12)
    expect(next.lines).toEqual([])
    expect(logsAfter(next)).toBeUndefined()
    const whole = mergeLogs(
      next,
      page([line(1, "INFO", "OT Gateway starting"), line(14, "INFO", "run 2 too")], 0, "b"),
      undefined
    )
    expect(whole.lines.map((each) => each.message)).toEqual(["OT Gateway starting", "run 2 too"])
    // The same run goes on as before.
    expect(mergeLogs(whole, page([line(15, "WARN", "more")], 0, "b"), 14).lines).toHaveLength(3)
  })

  it("keeps a bounded number of lines, the newest", () => {
    const many = Array.from({ length: MAX_KNOWN_LINES }, (_, index) => line(index + 1, "INFO", "tick"))
    const known = mergeLogs(undefined, page(many), undefined)
    const next = mergeLogs(known, page([line(MAX_KNOWN_LINES + 1, "WARN", "newest")]), MAX_KNOWN_LINES)
    expect(next.lines).toHaveLength(MAX_KNOWN_LINES)
    expect(next.lines.at(-1)?.message).toBe("newest")
    expect(next.lines[0]?.id).toBe(2)
  })
})

const lines = [
  line(1, "INFO", "MQTT publisher started", { annotations: { broker: "10.0.0.2:1883", tls: "false" } }),
  line(2, "WARN", "device failing", { annotations: { device: "heat-pump-1", error: "no reply in 2 s" } }),
  line(3, "ERROR", "the buffer could not be opened", { cause: "SQLITE_CANTOPEN\n  at open" }),
  line(4, "INFO", "device recovered", { annotations: { device: "heat-pump-1" } })
]

describe("filterLogs", () => {
  it("shows warnings and errors newest first, errors alone, or everything", () => {
    expect(filterLogs(lines, "warn", "").map((each) => each.id)).toEqual([3, 2])
    expect(filterLogs(lines, "error", "").map((each) => each.id)).toEqual([3])
    expect(filterLogs(lines, "info", "").map((each) => each.id)).toEqual([4, 3, 2, 1])
  })

  it("searches the message, the annotations and the cause, every word, in any case", () => {
    expect(filterLogs(lines, "info", "heat-pump-1").map((each) => each.id)).toEqual([4, 2])
    expect(filterLogs(lines, "info", "HEAT-PUMP reply").map((each) => each.id)).toEqual([2])
    expect(filterLogs(lines, "info", "cantopen").map((each) => each.id)).toEqual([3])
    expect(filterLogs(lines, "warn", "recovered")).toEqual([])
  })

  it("counts a level it does not know as a problem, so it is seen", () => {
    expect(isProblem({ level: "ALERT" })).toBe(true)
    expect(isProblem({ level: "INFO" })).toBe(false)
    expect(filterLogs([line(9, "ALERT", "new level")], "error", "")).toHaveLength(1)
    expect(logCounts(lines)).toEqual({ warnings: 1, errors: 1 })
  })
})

describe("the lines as text", () => {
  it("quotes an annotation with a space, and leaves a plain one as it is", () => {
    expect(annotationText(lines[1] ?? line(0, "INFO", ""))).toBe('device=heat-pump-1 error="no reply in 2 s"')
    expect(annotationText({})).toBe("")
  })

  it("writes them oldest first with the time in UTC, a cause indented below its line", () => {
    expect(logsAsText(filterLogs(lines, "warn", ""))).toBe(
      [
        '2026-11-24T13:00:02.000Z WARN  device failing device=heat-pump-1 error="no reply in 2 s"',
        "2026-11-24T13:00:03.000Z ERROR the buffer could not be opened",
        "    SQLITE_CANTOPEN",
        "      at open"
      ].join("\n")
    )
  })

  it("keeps control characters of a device's text out of the copied and downloaded lines", () => {
    const text = logsAsText([line(1, "WARN", "pump\u001b[8m\u202e", { fields: { device: "p\u009b2J" } })])
    expect(text).toContain("pump")
    expect(text).not.toMatch(/[\p{Cc}\p{Cf}]/u)
  })

  it("names the download by the minute", () => {
    expect(logFileName(new Date(2026, 10, 24, 14, 5).getTime())).toBe("ot-gateway-log-2026-11-24T14-05.txt")
  })
})

describe("what an empty list says", () => {
  const known = mergeLogs(undefined, page([line(1, "INFO", "started")]), undefined)
  it("tells a quiet gateway from a search without a match and from no lines at all", () => {
    expect(emptyLogsText(known, "warn", "")).toMatch(/^No warnings or errors since .*: the gateway runs quietly\.$/)
    expect(emptyLogsText(known, "error", "")).toMatch(/^No errors since /)
    expect(emptyLogsText(known, "warn", "boiler")).toBe("No line matches.")
    expect(emptyLogsText(mergeLogs(undefined, page([]), undefined), "warn", "")).toBe(
      "The gateway has logged nothing yet."
    )
  })

  it("takes only the levels the filter has from a link", () => {
    expect(isLogLevelChoice("info")).toBe(true)
    expect(isLogLevelChoice("debug")).toBe(false)
    expect(isLogLevelChoice(null)).toBe(false)
  })
})
