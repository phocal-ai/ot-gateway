/**
 * The last messages per topic, for `/api/messages/topic` and the Messages tab's dialog: what the gateway published on
 * a topic before its latest message, newest first.
 *
 * Memory is bounded twice: each kept payload is cut to `MESSAGE_HISTORY_PAYLOAD` characters, and the messages kept
 * per topic shrink as topics grow, so that all topics together keep at most about `ENTRY_BUDGET` messages: 100 per
 * topic up to 200 topics, then fewer (2,000 topics keep 10 each), and never fewer than `MIN_PER_TOPIC`: from 10,000
 * topics on, 2 each, so 20,000 topics, the most the status page keeps, are 40,000 messages. A value message is some 70
 * characters, so a site keeps about 2 MB up to 10,000 topics and 4 MB at 20,000; only when every message ran to the
 * cut would it be 20 MB, or 40 MB at 20,000 topics. When a new topic lowers the share, every topic gives up its
 * extra messages at once, so silent topics do not keep the old share.
 *
 * Each message keeps the monotonic time it was published at too: a window (`since`) and the gap to the message before
 * are measured on it, so an NTP step moves neither. The wall time is only shown.
 */
import { MESSAGE_HISTORY_PAYLOAD } from "@ot-gateway/api"

/** The most messages a topic keeps, on a site of up to `ENTRY_BUDGET / MAX_PER_TOPIC` topics. */
const MAX_PER_TOPIC = 100
/** The fewest messages a topic keeps, however many topics there are. */
const MIN_PER_TOPIC = 2
/** About how many messages all topics together keep. */
const ENTRY_BUDGET = 20_000

/** One kept message: its payload (cut, `truncated` says so), Unix ms it was published at, and the monotonic ms. */
interface Entry {
  readonly payload: string
  readonly truncated: boolean
  readonly at: number
  readonly atMs: number
}

/** A kept message as listed: `afterMs` is how long after the kept message before it, absent on the oldest. */
export interface KeptMessage {
  readonly payload: string
  readonly truncated: boolean
  readonly at: number
  readonly afterMs?: number
}

/**
 * `payload` cut to `MESSAGE_HISTORY_PAYLOAD` UTF-16 units, without splitting a surrogate pair, as a string of its
 * own: V8's `slice` of a long string keeps the whole one alive, which would undo the cut.
 */
export const cutPayload = (payload: string) => {
  if (payload.length <= MESSAGE_HISTORY_PAYLOAD) return payload
  const last = payload.charCodeAt(MESSAGE_HISTORY_PAYLOAD - 1)
  const end = last >= 0xd800 && last <= 0xdbff ? MESSAGE_HISTORY_PAYLOAD - 1 : MESSAGE_HISTORY_PAYLOAD
  return Buffer.from(payload.slice(0, end), "utf8").toString("utf8")
}

export interface MessageHistory {
  /** A message published on `topic` at Unix ms `at`, monotonic ms `atMs`. */
  readonly record: (topic: string, payload: string, at: number, atMs: number) => void
  /** Forget `topic` (its retained message was cleared). */
  readonly remove: (topic: string) => void
  /**
   * The messages kept for `topic` published at or after monotonic ms `sinceMs` (all without), newest first, and how
   * many a topic keeps at most right now.
   */
  readonly list: (
    topic: string,
    sinceMs?: number
  ) => { readonly messages: ReadonlyArray<KeptMessage>; readonly kept: number }
}

export const makeMessageHistory = (): MessageHistory => {
  /** Per topic, its messages oldest first. */
  const topics = new Map<string, Array<Entry>>()
  let share = MAX_PER_TOPIC
  const shareFor = (count: number) =>
    Math.max(MIN_PER_TOPIC, Math.min(MAX_PER_TOPIC, Math.floor(ENTRY_BUDGET / Math.max(1, count))))
  const trim = (ring: Array<Entry>) => {
    if (ring.length > share) ring.splice(0, ring.length - share)
  }
  return {
    record: (topic, payload, at, atMs) => {
      let ring = topics.get(topic)
      if (ring === undefined) {
        ring = []
        topics.set(topic, ring)
        const next = shareFor(topics.size)
        if (next < share) {
          share = next
          for (const other of topics.values()) trim(other)
        }
      }
      ring.push({ payload: cutPayload(payload), truncated: payload.length > MESSAGE_HISTORY_PAYLOAD, at, atMs })
      trim(ring)
    },
    remove: (topic) => {
      topics.delete(topic)
      // Fewer topics may keep more again; the rings grow back as they publish.
      share = shareFor(topics.size)
    },
    list: (topic, sinceMs) => {
      const ring = topics.get(topic) ?? []
      const messages: Array<KeptMessage> = []
      for (let index = ring.length - 1; index >= 0; index--) {
        const entry = ring[index]
        if (entry === undefined || (sinceMs !== undefined && entry.atMs < sinceMs)) break
        const before = ring[index - 1]
        messages.push({
          payload: entry.payload,
          truncated: entry.truncated,
          at: entry.at,
          ...(before === undefined ? {} : { afterMs: entry.atMs - before.atMs })
        })
      }
      return { messages, kept: share }
    }
  }
}
