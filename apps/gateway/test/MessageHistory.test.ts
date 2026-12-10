/** The last messages per topic: newest first, from a time, cut payloads, and how many a topic keeps as topics grow. */
import { MESSAGE_HISTORY_PAYLOAD } from "@ot-gateway/api"
import { describe, expect, it } from "@effect/vitest"
import { cutPayload, makeMessageHistory } from "../src/MessageHistory.ts"

describe("message history", () => {
  it("lists a topic's messages newest first, from a monotonic time, with the gap to the one before", () => {
    const history = makeMessageHistory()
    history.record("a", "1", 10, 1_000)
    history.record("b", "x", 15, 1_500)
    // The wall clock stepped back between these two; the gap and the window go by the monotonic one.
    history.record("a", "2", 5, 2_000)
    history.record("a", "3", 30, 3_000)
    expect(history.list("a").messages.map((message) => message.payload)).toEqual(["3", "2", "1"])
    expect(history.list("a", 2_000).messages).toEqual([
      { payload: "3", truncated: false, at: 30, afterMs: 1_000 },
      { payload: "2", truncated: false, at: 5, afterMs: 1_000 }
    ])
    expect(history.list("a").messages[2]).toEqual({ payload: "1", truncated: false, at: 10 })
    expect(history.list("unknown")).toEqual({ messages: [], kept: 100 })
  })

  it("cuts long payloads, says so, and never splits a surrogate pair", () => {
    const history = makeMessageHistory()
    history.record("a", "y".repeat(MESSAGE_HISTORY_PAYLOAD + 1), 1, 1)
    const [message] = history.list("a").messages
    expect(message?.payload).toHaveLength(MESSAGE_HISTORY_PAYLOAD)
    expect(message?.truncated).toBe(true)
    const emoji = `${"y".repeat(MESSAGE_HISTORY_PAYLOAD - 1)}😀`
    expect(cutPayload(emoji)).toBe("y".repeat(MESSAGE_HISTORY_PAYLOAD - 1))
    expect(cutPayload("short")).toBe("short")
  })

  it("keeps 100 per topic on a small site and fewer, at least 2, as topics grow, silent topics too", () => {
    const history = makeMessageHistory()
    for (let index = 0; index < 150; index++) history.record("busy", String(index), index, index)
    const busy = history.list("busy")
    expect(busy.kept).toBe(100)
    expect(busy.messages).toHaveLength(100)
    expect(busy.messages[0]?.payload).toBe("149")
    // 1,000 topics share the budget of 20,000: 20 each, and the busy topic, silent now, gives up its extra at once.
    for (let topic = 0; topic < 999; topic++) history.record(`t${topic}`, "x", 0, 0)
    expect(history.list("busy").messages).toHaveLength(20)
    for (let topic = 999; topic < 3_000; topic++) history.record(`t${topic}`, "x", 0, 0)
    expect(history.list("busy")).toMatchObject({ kept: 6, messages: { length: 6 } })
    // 20,000 topics, the most the status page keeps: at least 2 each, 40,000 in all.
    for (let topic = 3_000; topic < 20_000; topic++) history.record(`t${topic}`, "x", 0, 0)
    expect(history.list("busy")).toMatchObject({ kept: 2, messages: { length: 2 } })
  })

  it("forgets a removed topic", () => {
    const history = makeMessageHistory()
    history.record("a", "1", 1, 1)
    history.remove("a")
    expect(history.list("a").messages).toEqual([])
  })
})
