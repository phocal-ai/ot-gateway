/** A page of `/api/messages`: every topic without one, else the matching topics from an offset and what they are of. */
import { describe, expect, it } from "@effect/vitest"
import type { MessageStatus } from "@ot-gateway/api"
import { messagesOf, type PageRequest, type TopicRow } from "../src/MessagesPage.ts"

const row = (topic: string, payload = "{}", count = 1): TopicRow => ({
  topic,
  payload,
  retained: false,
  at: 0,
  count,
  delivered: count,
  notSent: 0,
  lost: 0
})

const toMessage = (each: TopicRow): MessageStatus => ({ ...each, payload: each.payload.slice(0, 5), truncated: false })

const value = row("site/hq/ahu-1/supply-temp", '{"value":21.5}', 10)
const meta = row("site/hq/ahu-1/supply-temp/$meta", '{"unit":"unit:DEG_C"}')
const health = row("site/hq/$gateway/gw-1/health", '{"status":"online"}', 3)
const rows = new Map([health, value, meta].map((each) => [each.topic, each]))
const topics = [...rows.keys()]
const page = (request: PageRequest, keys = topics, rowOf = (topic: string) => rows.get(topic)) =>
  messagesOf(keys, rowOf, toMessage, request)

describe("messagesOf", () => {
  it("lists the first page when none is asked for, without the topics it cannot read", () => {
    const all = page({}, [...topics, "gone"])
    expect(all.messages.map((message) => message.topic)).toEqual(topics)
    expect(all.page).toMatchObject({ offset: 0, matching: 3 })
    const many = Array.from({ length: 1_200 }, (_, index) => `site/hq/ahu-1/p${index}`)
    const first = page({}, many, () => value)
    expect(first.messages).toHaveLength(500)
    expect(first.page.matching).toBe(1_200)
  })

  it("lists the topics matching every word in the topic or the whole payload, in any case, and one kind", () => {
    expect(page({ query: "AHU-1 deg_c" }).messages).toEqual([toMessage(meta)])
    expect(page({ kind: "metadata" }).messages).toEqual([toMessage(meta)])
    expect(page({ query: "online", kind: "value" }).messages).toEqual([])
    // Past what the row shows: the search reads the payload the gateway keeps.
    expect(page({ query: "21.5" }).messages.map((message) => message.payload)).toEqual(['{"val'])
  })

  it("says what the page is of: matching topics, all topics, every kind, and the matching topics' totals", () => {
    const answer = page({ query: "ahu-1", offset: 1, limit: 1 })
    expect(answer.messages).toEqual([toMessage(meta)])
    expect(answer.page).toEqual({
      offset: 1,
      matching: 2,
      topics: 3,
      kinds: { health: 1, value: 1, metadata: 1 },
      totals: { values: 10, meta: 1, health: 0, other: 0, all: 11, delivered: 11, waiting: 0, notSent: 0, lost: 0 }
    })
  })

  it("builds only the rows of the page: a few of 20,000 topics, at most 500, and none past the end", () => {
    const many = Array.from({ length: 20_000 }, (_, index) => `s/b/d-${String(index).padStart(5, "0")}/p`)
    let built = 0
    const counting = (each: TopicRow) => {
      built++
      return toMessage(each)
    }
    const answer = messagesOf(many, (topic) => row(topic), counting, { offset: 19_990, limit: 40 })
    expect(answer.messages).toHaveLength(10)
    expect(built).toBe(10)
    expect(answer.page).toMatchObject({ offset: 19_990, matching: 20_000, topics: 20_000 })
    expect(page({ limit: 10_000 }, many, (topic) => row(topic)).messages).toHaveLength(500)
    expect(page({ offset: 30_000, limit: 40 }, many, (topic) => row(topic)).messages).toEqual([])
    expect(page({ offset: -5, limit: -1 }, many, (topic) => row(topic)).page?.offset).toBe(0)
  })
})
