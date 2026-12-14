import { describe, expect, it } from "@effect/vitest"
import type { MessageStatus } from "@ot-gateway/api"
import {
  countsNote,
  droppedTopicsNote,
  matchesWords,
  messageRanges,
  pageFor,
  pageTotals,
  topicHistoryNote,
  rowTopic,
  totalsNote,
  wholePage,
  windowSince
} from "../src/lib/messages.ts"

/** The note under the table for these topics, as the gateway adds them up for a page. */
const noteFor = (messages: ReadonlyArray<MessageStatus>, buffer?: { readonly dropped: number }) =>
  totalsNote(pageTotals(wholePage({ messages, droppedTopics: 0 }).totals), messages.length, buffer)

const counted = (topic: string, count: number, delivered: number, notSent = 0): MessageStatus => ({
  topic,
  payload: "{}",
  truncated: false,
  at: 0,
  retained: topic.endsWith("/health"),
  count,
  delivered,
  notSent,
  lost: 0
})

describe("message totals", () => {
  it("add up the topics shown by kind, and say how many reached the broker", () => {
    expect(
      noteFor([
        counted("s/b/meter/power", 1_200, 1_190),
        counted("s/b/meter/power/$meta", 1, 1),
        counted("s/b/$gateway/main/health", 12, 12)
      ])
    ).toBe(
      "1,213 messages on 3 topics: 1,200 values, 1 metadata, 12 health; 1,203 reached the broker; 10 waiting for the broker."
    )
    // The outage of the report: values went out from the buffer, 5 health messages missed the broker and that is fine.
    expect(
      noteFor([counted("s/b/meter/power", 1_420, 1_408), counted("s/b/$gateway/main/health", 14, 9, 5)], {
        dropped: 0
      })
    ).toBe(
      "1,434 messages on 2 topics: 1,420 values, 0 metadata, 14 health; 1,417 reached the broker; 12 waiting in the buffer; 5 not sent while the broker was away: retained, not buffered, the latest goes out on reconnect."
    )
    expect(noteFor([counted("s/b/meter/valve/$set/result", 1, 1)])).toBe(
      "1 message on 1 topic: 0 values, 0 metadata, 0 health, 1 other; 1 reached the broker."
    )
    expect(noteFor([])).toBeUndefined()
  })
})

describe("droppedTopicsNote", () => {
  it("says one topic in the singular", () => {
    expect(droppedTopicsNote(1)).toMatch(/^1 more topic is not shown, and search does not find it:/)
    expect(droppedTopicsNote(1204)).toMatch(/^1,204 more topics are not shown, and search does not find them:/)
  })
})

describe("message counts over a window", () => {
  it("offers since start, 15 and 60 minutes, and starts a window on the gateway's clock", () => {
    expect(messageRanges.map((range) => range.label)).toEqual(["Since start", "15 min", "60 min"])
    expect(windowSince(15, 1_000_000_000)).toBe(1_000_000_000 - 900_000)
  })

  it("says what the column counts, and the 60-minute limit for a window", () => {
    const started = new Date(2026, 10, 11, 8, 2, 11).getTime()
    expect(countsNote({ messages: [], droppedTopics: 0 }, started, started + 3_600_000)).toBe(
      "Messages counts every message since the gateway started at 08:02."
    )
    // A gateway that has run for days says the day it started.
    expect(countsNote({ messages: [], droppedTopics: 0 }, started, started + 3 * 86_400_000)).toBe(
      "Messages counts every message since the gateway started at Nov 11 08:02."
    )
    const from = new Date(2026, 10, 11, 14, 27).getTime()
    const window = { from, to: from + 900_000 }
    const note = countsNote({ messages: [], droppedTopics: 0, window }, started, window.to)
    expect(note).toContain("from 14:27 to 14:42, in whole minutes")
    expect(note).toContain("the last 60 minutes")
    // A window that reaches back before the gateway's start counts from the start.
    expect(countsNote({ messages: [], droppedTopics: 0, window }, from + 120_000, window.to)).toContain(
      "from the gateway's start at 14:29 to 14:42"
    )
  })
})

const message = (topic: string, payload = "{}"): MessageStatus => ({
  topic,
  payload,
  truncated: false,
  retained: false,
  at: 0,
  count: 1,
  delivered: 1
})

const value = message("site/hq/ahu-1/supply-temp", '{"value":21.5}')
const meta = message("site/hq/ahu-1/supply-temp/$meta", '{"unit":"unit:DEG_C"}')
const health = message("site/hq/$gateway/gw-1/health", '{"status":"online"}')

describe("matchesWords", () => {
  it("matches everything with an empty or blank query", () => {
    expect(matchesWords('{"value":21.5}', "")).toBe(true)
    expect(matchesWords('{"value":21.5}', "   ")).toBe(true)
  })

  it("needs every word, in any case and order", () => {
    expect(matchesWords('{"value":21.5,"unit":"unit:DEG_C"}', "deg_c 21.5")).toBe(true)
    expect(matchesWords('{"value":21.5,"unit":"unit:DEG_C"}', "deg_c 22")).toBe(false)
  })
})

describe("wholePage", () => {
  it("counts the topics of each kind, for a gateway that sends every topic", () => {
    const page = wholePage({ messages: [value, meta, health, message("site/hq/ahu-1/fan")], droppedTopics: 0 })
    expect(page).toMatchObject({ offset: 0, matching: 4, topics: 4, kinds: { value: 2, metadata: 1, health: 1 } })
  })
})

describe("pageFor", () => {
  it("asks for the rows drawn and a margin, from a step, so a short scroll asks for the same page", () => {
    expect(pageFor(0, 20)).toEqual({ offset: 0, limit: 160 })
    expect(pageFor(100, 120)).toEqual(pageFor(110, 130))
    const { offset, limit } = pageFor(1_000, 1_030)
    expect(offset).toBeLessThanOrEqual(1_000 - 40)
    expect(offset + limit).toBeGreaterThanOrEqual(1_030 + 40)
    expect(pageFor(0, 10_000).limit).toBe(500)
  })
})

describe("topicHistoryNote", () => {
  it("says how many of the row's messages are shown, and that earlier ones are not kept only when that is why", () => {
    expect(topicHistoryNote(14, 14, 100, undefined)).toBe("All 14 messages since the gateway started, newest first.")
    expect(topicHistoryNote(1, 1, 100, 15)).toBe("The only message in the last 15 minutes, newest first.")
    expect(topicHistoryNote(100, 1_248, 100, undefined)).toBe(
      "The last 100 of 1,248 messages since the gateway started, newest first: the gateway keeps the last 100 per topic."
    )
    // Fewer than the row counts but fewer than a topic keeps too: the window's edge, not the limit.
    expect(topicHistoryNote(3, 5, 100, 15)).toBe("The last 3 of 5 messages in the last 15 minutes, newest first.")
    // The row is not listed now: no count to compare with.
    expect(topicHistoryNote(2, undefined, 100, 15)).toBe("2 messages in the last 15 minutes, newest first.")
    expect(topicHistoryNote(0, 3, 100, 60)).toBe("No message kept in the last 60 minutes.")
  })
})

describe("rowTopic", () => {
  const prefix = "v1/demo-site/building/"
  it("leaves out the page-wide prefix and keeps the level that tells rows apart", () => {
    expect(rowTopic("v1/demo-site/building/vav-box-floor-3/supply-temp", prefix)).toEqual({
      head: "vav-box-floor-3/",
      tail: "supply-temp"
    })
    expect(rowTopic("v1/demo-site/building/vav-box-floor-3/supply-temp/$meta", prefix)).toEqual({
      head: "vav-box-floor-3/",
      tail: "supply-temp/$meta"
    })
    expect(rowTopic("v1/demo-site/building/$health", prefix)).toEqual({ head: "", tail: "$health" })
  })
  it("shows a topic outside the prefix whole", () => {
    expect(rowTopic("other/x", prefix)).toEqual({ head: "other/", tail: "x" })
    expect(rowTopic("x", "")).toEqual({ head: "", tail: "x" })
  })
})
