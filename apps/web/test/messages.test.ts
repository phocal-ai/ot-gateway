import { describe, expect, it } from "@effect/vitest"
import type { MessageStatus } from "@ot-gateway/api"
import {
  countKinds,
  countsNote,
  matchesMessage,
  matchesWords,
  messageRanges,
  topicHistoryNote,
  totalsNote,
  windowSince
} from "../src/lib/messages.ts"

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
      totalsNote([
        counted("s/b/meter/power", 1_200, 1_190),
        counted("s/b/meter/power/$meta", 1, 1),
        counted("s/b/$gateway/main/health", 12, 12)
      ])
    ).toBe(
      "1,213 messages on 3 topics: 1,200 values, 1 metadata, 12 health; 1,203 reached the broker; 10 waiting for the broker."
    )
    // The outage of the report: values went out from the buffer, 5 health messages missed the broker and that is fine.
    expect(
      totalsNote([counted("s/b/meter/power", 1_420, 1_408), counted("s/b/$gateway/main/health", 14, 9, 5)], {
        dropped: 0
      })
    ).toBe(
      "1,434 messages on 2 topics: 1,420 values, 0 metadata, 14 health; 1,417 reached the broker; 12 waiting in the buffer; 5 not sent while the broker was away: retained, not buffered, the latest goes out on reconnect."
    )
    expect(totalsNote([counted("s/b/meter/valve/$set/result", 1, 1)])).toBe(
      "1 message on 1 topic: 0 values, 0 metadata, 0 health, 1 other; 1 reached the broker."
    )
    expect(totalsNote([])).toBeUndefined()
  })
})

describe("message counts over a window", () => {
  it("offers since start, 15 and 60 minutes, and starts a window on the gateway's clock", () => {
    expect(messageRanges.map((range) => range.label)).toEqual(["Since start", "15 min", "60 min"])
    expect(windowSince(15, 1_000_000_000)).toBe(1_000_000_000 - 900_000)
  })

  it("says what the column counts, and the 60-minute limit for a window", () => {
    const started = new Date(2026, 10, 11, 8, 2, 11).getTime()
    expect(countsNote({ messages: [], droppedTopics: 0 }, started)).toBe(
      "Messages counts every message since the gateway started at 08:02."
    )
    const from = new Date(2026, 10, 11, 14, 27).getTime()
    const window = { from, to: from + 900_000 }
    const note = countsNote({ messages: [], droppedTopics: 0, window }, started)
    expect(note).toContain("from 14:27 to 14:42, in whole minutes")
    expect(note).toContain("the last 60 minutes")
    // A window that reaches back before the gateway's start counts from the start.
    expect(countsNote({ messages: [], droppedTopics: 0, window }, from + 120_000)).toContain(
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

describe("matchesMessage", () => {
  it("keeps everything with no query and every kind", () => {
    expect([value, meta, health].filter((m) => matchesMessage(m, { query: "", kind: "all" }))).toEqual([
      value,
      meta,
      health
    ])
  })

  it("keeps one kind of topic", () => {
    expect([value, meta, health].filter((m) => matchesMessage(m, { query: "", kind: "metadata" }))).toEqual([meta])
  })

  it("needs every word in the topic or the payload, in any case", () => {
    expect([value, meta, health].filter((m) => matchesMessage(m, { query: "AHU-1 deg_c", kind: "all" }))).toEqual([
      meta
    ])
    expect(matchesMessage(health, { query: "online", kind: "all" })).toBe(true)
    expect(matchesMessage(health, { query: "online", kind: "value" })).toBe(false)
  })
})

describe("countKinds", () => {
  it("counts the topics of each kind", () => {
    const counts = countKinds([value, meta, health, message("site/hq/ahu-1/fan")])
    expect(counts.get("value")).toBe(2)
    expect(counts.get("metadata")).toBe(1)
    expect(counts.get("health")).toBe(1)
    expect(counts.has("command result")).toBe(false)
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
