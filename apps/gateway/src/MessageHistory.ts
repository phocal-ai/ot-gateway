/**
 * The last messages per topic, for `/api/messages/topic` and the Messages tab's dialog: what the gateway published on
 * a topic before its latest message, newest first.
 *
 * Memory is bounded twice: each kept payload is cut to `MESSAGE_HISTORY_PAYLOAD` characters, and the messages kept
 * per topic shrink as topics grow, so that all topics together keep about `ENTRY_BUDGET` messages: 100 per topic up to
 * 200 topics, then fewer, and never fewer than `MIN_PER_TOPIC` (2,000 topics, the most the status page keeps, keep 10
 * each). A value message is some 70 characters, so a site keeps about 2 MB however many topics it has. A topic's
 * extra messages go when it publishes again or is read, so the bound holds within a topic's next message.
 */
import { MESSAGE_HISTORY_PAYLOAD } from "@ot-gateway/api"

/** The most messages a topic keeps, on a site of up to `ENTRY_BUDGET / MAX_PER_TOPIC` topics. */
const MAX_PER_TOPIC = 100
/** The fewest messages a topic keeps, however many topics there are. */
const MIN_PER_TOPIC = 10
/** About how many messages all topics together keep. */
const ENTRY_BUDGET = 20_000

/** One kept message: its payload (cut, `truncated` says so) and Unix ms it was published at. */
export interface KeptMessage {
  readonly payload: string
  readonly truncated: boolean
  readonly at: number
}

export interface MessageHistory {
  /** A message published on `topic` at Unix ms `at`. */
  readonly record: (topic: string, payload: string, at: number) => void
  /** Forget `topic` (its retained message was cleared). */
  readonly remove: (topic: string) => void
  /**
   * The messages kept for `topic` published at or after Unix ms `since` (all without), newest first, and how many a
   * topic keeps at most right now.
   */
  readonly list: (
    topic: string,
    since?: number
  ) => { readonly messages: ReadonlyArray<KeptMessage>; readonly kept: number }
}

export const makeMessageHistory = (): MessageHistory => {
  /** Per topic, its messages oldest first. */
  const topics = new Map<string, Array<KeptMessage>>()
  const perTopic = () => Math.max(MIN_PER_TOPIC, Math.min(MAX_PER_TOPIC, Math.floor(ENTRY_BUDGET / topics.size)))
  const trim = (ring: Array<KeptMessage>, keep: number) => {
    if (ring.length > keep) ring.splice(0, ring.length - keep)
  }
  return {
    record: (topic, payload, at) => {
      let ring = topics.get(topic)
      if (ring === undefined) {
        ring = []
        topics.set(topic, ring)
      }
      ring.push({
        payload: payload.slice(0, MESSAGE_HISTORY_PAYLOAD),
        truncated: payload.length > MESSAGE_HISTORY_PAYLOAD,
        at
      })
      trim(ring, perTopic())
    },
    remove: (topic) => {
      topics.delete(topic)
    },
    list: (topic, since) => {
      const kept = perTopic()
      const ring = topics.get(topic)
      if (ring === undefined) return { messages: [], kept }
      trim(ring, kept)
      const messages: Array<KeptMessage> = []
      for (let index = ring.length - 1; index >= 0; index--) {
        const message = ring[index]
        if (message !== undefined && (since === undefined || message.at >= since)) messages.push(message)
      }
      return { messages, kept }
    }
  }
}
