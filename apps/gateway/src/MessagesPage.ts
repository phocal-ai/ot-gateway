/**
 * `/api/messages` and `/api/messages/window` from the topics the gateway keeps: a page of the topics
 * that match the Messages tab's search and kind filter, from an offset, with what the page is of (`MessagesPage`).
 * The status page asks for the rows on screen, so a site of 20,000 topics answers each poll with a few dozen rows.
 * Filtering and counting read the kept rows as they are; a `MessageStatus` (with its payload cut) is built only for
 * the rows of the page.
 */
import {
  MAX_MESSAGES_PER_PAGE,
  type MessageCounts,
  type MessagesPage,
  type MessageStatus,
  messageTotals,
  type TopicKind,
  topicKind
} from "@ot-gateway/api"

export interface PageRequest {
  readonly query?: string | undefined
  readonly kind?: TopicKind | undefined
  readonly offset?: number | undefined
  readonly limit?: number | undefined
}

/** A kept topic as the page reads it: its counts and its last message, the payload whole. */
export interface TopicRow extends MessageCounts {
  readonly delivered: number
  readonly notSent: number
  readonly lost: number
  readonly payload: string
  readonly retained: boolean
  readonly at: number
}

/** The words of a search, lower case; none matches everything. */
const wordsOf = (query: string) =>
  query
    .toLowerCase()
    .split(/\s+/)
    .filter((word) => word !== "")

/** Whether every word is in the topic or the payload. Each is lowered on its own: no string joins them. */
const matches = (row: TopicRow, words: ReadonlyArray<string>) => {
  if (words.length === 0) return true
  const topic = row.topic.toLowerCase()
  const payload = row.payload.toLowerCase()
  return words.every((word) => topic.includes(word) || payload.includes(word))
}

/**
 * The messages of `topics` (sorted), each read with `rowOf` (undefined: not listed) and built with `toMessage`:
 * the page `request` asks for (the first when it names none) and what the page is of.
 */
export const messagesOf = (
  topics: ReadonlyArray<string>,
  rowOf: (topic: string) => TopicRow | undefined,
  toMessage: (row: TopicRow) => MessageStatus,
  request: PageRequest
): { readonly messages: ReadonlyArray<MessageStatus>; readonly page: MessagesPage } => {
  const words = wordsOf(request.query ?? "")
  const kinds: Record<string, number> = {}
  const matching: Array<TopicRow> = []
  let listed = 0
  for (const topic of topics) {
    const row = rowOf(topic)
    if (row === undefined) continue
    listed++
    const kind = topicKind(topic)
    kinds[kind] = (kinds[kind] ?? 0) + 1
    if (request.kind !== undefined && kind !== request.kind) continue
    if (matches(row, words)) matching.push(row)
  }
  const offset = Math.max(0, Math.floor(request.offset ?? 0))
  const limit = Math.min(MAX_MESSAGES_PER_PAGE, Math.max(0, Math.floor(request.limit ?? MAX_MESSAGES_PER_PAGE)))
  const { delivered, ...totals } = messageTotals(matching)
  return {
    messages: matching.slice(offset, offset + limit).map(toMessage),
    page: {
      offset,
      matching: matching.length,
      topics: listed,
      kinds,
      totals: delivered === undefined ? totals : { ...totals, delivered }
    }
  }
}
