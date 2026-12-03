import { describe, expect, it } from "@effect/vitest"
import type { MessageStatus } from "@ot-gateway/api"
import { messagesPage } from "../src/MessagesPage.ts"

const message = (topic: string, payload = "{}", count = 1): MessageStatus => ({
  topic,
  payload,
  truncated: false,
  retained: false,
  at: 0,
  count,
  delivered: count
})

const value = message("site/hq/ahu-1/supply-temp", '{"value":21.5}', 10)
const meta = message("site/hq/ahu-1/supply-temp/$meta", '{"unit":"unit:DEG_C"}')
const health = message("site/hq/$gateway/gw-1/health", '{"status":"online"}', 3)
const answer = { messages: [health, value, meta], droppedTopics: 0 }

describe("messagesPage", () => {
  it("answers as before, every topic and no page, when none is asked for", () => {
    expect(messagesPage(answer, {})).toBe(answer)
  })

  it("lists the topics matching every word in the topic or the payload, in any case, and one kind", () => {
    expect(messagesPage(answer, { query: "AHU-1 deg_c" }).messages).toEqual([meta])
    expect(messagesPage(answer, { kind: "metadata" }).messages).toEqual([meta])
    expect(messagesPage(answer, { query: "online", kind: "value" }).messages).toEqual([])
  })

  it("says what the page is of: matching topics, all topics, every kind, and the matching topics' totals", () => {
    const page = messagesPage(answer, { query: "ahu-1", offset: 1, limit: 1 })
    expect(page.messages).toEqual([meta])
    expect(page.page).toEqual({
      offset: 1,
      matching: 2,
      topics: 3,
      kinds: { health: 1, value: 1, metadata: 1 },
      totals: { values: 10, meta: 1, health: 0, other: 0, all: 11, delivered: 11, waiting: 0, notSent: 0, lost: 0 }
    })
  })

  it("lists a few rows of 20,000 topics, at most 500, and none past the end", () => {
    const many = {
      messages: Array.from({ length: 20_000 }, (_, index) => message(`s/b/d-${index}/p`)),
      droppedTopics: 0
    }
    const page = messagesPage(many, { offset: 19_990, limit: 40 })
    expect(page.messages).toHaveLength(10)
    expect(page.page).toMatchObject({ offset: 19_990, matching: 20_000 })
    expect(messagesPage(many, { limit: 10_000 }).messages).toHaveLength(500)
    expect(messagesPage(many, { offset: 30_000, limit: 40 }).messages).toEqual([])
    expect(messagesPage(many, { offset: -5, limit: -1 }).page?.offset).toBe(0)
  })
})
