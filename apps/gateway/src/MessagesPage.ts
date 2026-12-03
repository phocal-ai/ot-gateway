/**
 * A page of `/api/messages` (and of `/api/messages/window`): the topics that match the Messages tab's search and kind
 * filter, from an offset, with what the page is of (`MessagesPage`). The status page asks for the rows on screen, so a
 * site of 20,000 topics answers each poll with a few dozen rows instead of every topic.
 */
import {
  MAX_MESSAGES_PER_PAGE,
  matchesWords,
  messageTotals,
  type Messages,
  type MessageStatus,
  type TopicKind,
  topicKind
} from "@ot-gateway/api"

export interface PageRequest {
  readonly query?: string | undefined
  readonly kind?: TopicKind | undefined
  readonly offset?: number | undefined
  readonly limit?: number | undefined
}

/** Whether a request asks for a page; without one, the answer lists every topic as before. */
export const asksForPage = (request: PageRequest) =>
  request.query !== undefined ||
  request.kind !== undefined ||
  request.offset !== undefined ||
  request.limit !== undefined

/** `answer` cut to the page `request` asks for, or as it is when it asks for none. */
export const messagesPage = (answer: Messages, request: PageRequest): Messages => {
  if (!asksForPage(request)) return answer
  const query = request.query ?? ""
  const kinds: Record<string, number> = {}
  const matching: Array<MessageStatus> = []
  for (const message of answer.messages) {
    const kind = topicKind(message.topic)
    kinds[kind] = (kinds[kind] ?? 0) + 1
    if (request.kind !== undefined && kind !== request.kind) continue
    if (matchesWords(`${message.topic} ${message.payload}`, query)) matching.push(message)
  }
  const offset = Math.max(0, Math.floor(request.offset ?? 0))
  const limit = Math.min(MAX_MESSAGES_PER_PAGE, Math.max(0, Math.floor(request.limit ?? MAX_MESSAGES_PER_PAGE)))
  const { delivered, ...totals } = messageTotals(matching)
  return {
    ...answer,
    messages: matching.slice(offset, offset + limit),
    page: {
      offset,
      matching: matching.length,
      topics: answer.messages.length,
      kinds,
      totals: delivered === undefined ? totals : { ...totals, delivered }
    }
  }
}
