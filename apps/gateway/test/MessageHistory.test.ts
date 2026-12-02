/** The last messages per topic: newest first, from a time, cut payloads, and how many a topic keeps as topics grow. */
import { MESSAGE_HISTORY_PAYLOAD } from "@ot-gateway/api"
import { describe, expect, it } from "@effect/vitest"
import { makeMessageHistory } from "../src/MessageHistory.ts"

describe("message history", () => {
  it("lists a topic's messages newest first, from a time when asked", () => {
    const history = makeMessageHistory()
    history.record("a", "1", 10)
    history.record("b", "x", 15)
    history.record("a", "2", 20)
    history.record("a", "3", 30)
    expect(history.list("a").messages.map((message) => message.payload)).toEqual(["3", "2", "1"])
    expect(history.list("a", 20).messages).toEqual([
      { payload: "3", truncated: false, at: 30 },
      { payload: "2", truncated: false, at: 20 }
    ])
    expect(history.list("unknown")).toEqual({ messages: [], kept: 100 })
  })

  it("cuts long payloads and says so", () => {
    const history = makeMessageHistory()
    history.record("a", "y".repeat(MESSAGE_HISTORY_PAYLOAD + 1), 1)
    const [message] = history.list("a").messages
    expect(message?.payload).toHaveLength(MESSAGE_HISTORY_PAYLOAD)
    expect(message?.truncated).toBe(true)
  })

  it("keeps 100 per topic on a small site and fewer, at least 10, as topics grow", () => {
    const history = makeMessageHistory()
    for (let index = 0; index < 150; index++) history.record("busy", String(index), index)
    const busy = history.list("busy")
    expect(busy.kept).toBe(100)
    expect(busy.messages).toHaveLength(100)
    expect(busy.messages[0]?.payload).toBe("149")
    for (let topic = 0; topic < 999; topic++) history.record(`t${topic}`, "x", 0)
    // 1,000 topics share the budget of 20,000: 20 each, and the busy topic gives up its extra when it is read.
    expect(history.list("busy").messages).toHaveLength(20)
    for (let topic = 999; topic < 3_000; topic++) history.record(`t${topic}`, "x", 0)
    expect(history.list("busy").kept).toBe(10)
  })

  it("forgets a removed topic", () => {
    const history = makeMessageHistory()
    history.record("a", "1", 1)
    history.remove("a")
    expect(history.list("a").messages).toEqual([])
  })
})
