/**
 * Filtering the Messages tab: the latest message on each topic, narrowed by what a topic carries and by text.
 */
import {
  MAX_MESSAGES_PER_PAGE,
  MESSAGE_WINDOW_MINUTES,
  type Messages,
  type MessagesPage,
  messageTotals,
  type MessageTotals,
  shortfallWords,
  type TopicKind,
  topicKind
} from "@ot-gateway/api"
import { formatNumber } from "./format"
import { clockTime } from "./status"

export interface MessageFilter {
  /** Words that must each appear in the topic or the payload, in any case. */
  readonly query: string
  /** One kind of topic, or every kind. */
  readonly kind: TopicKind | "all"
}

export { matchesWords } from "@ot-gateway/api"

/**
 * What the Messages column counts: since the gateway started (`/api/messages`), or the last 15 or 60 minutes
 * (`/api/messages/window`), the most the gateway keeps per-minute counts for (`MESSAGE_WINDOW_MINUTES`).
 */
export const messageRanges = [
  { id: "start", label: "Since start", minutes: undefined },
  { id: "15m", label: "15 min", minutes: 15 },
  { id: "60m", label: `${MESSAGE_WINDOW_MINUTES} min`, minutes: MESSAGE_WINDOW_MINUTES }
] as const
export type MessageRange = (typeof messageRanges)[number]

/** Where a window of `minutes` starts, on the gateway's clock (`now`, from its status). */
export const windowSince = (minutes: number, now: number) => now - minutes * 60_000

/**
 * What the Messages column counts, under the table: "since the gateway started at 08:02" ("at Dec 11 08:02" when that
 * was not today on the gateway's clock, `now`), or "from 14:27 to 14:42, in whole minutes, …" for a window, which
 * starts at the gateway's start when that is later (`startedAt`, Unix ms).
 */
export const countsNote = (answer: Messages, startedAt: number | undefined, now: number) => {
  if (answer.window === undefined)
    return startedAt === undefined
      ? "Messages counts every message since the gateway started."
      : `Messages counts every message since the gateway started at ${startMinute(startedAt, now)}.`
  const from =
    startedAt !== undefined && startedAt > answer.window.from
      ? `the gateway's start at ${startMinute(startedAt, now)}`
      : minuteClock(answer.window.from)
  return `Messages counts from ${from} to ${minuteClock(answer.window.to)}, in whole minutes, and lists only topics with a message in that time: the gateway keeps counts per minute for the last ${MESSAGE_WINDOW_MINUTES} minutes.`
}

/** Under the table when the gateway holds more topics than it keeps counts for: "3 more topics are not shown, …". */
export const droppedTopicsNote = (dropped: number) =>
  `${formatNumber(dropped)} more ${dropped === 1 ? "topic is" : "topics are"} not shown, and search does not find ${dropped === 1 ? "it" : "them"}: the gateway keeps as many topics as it can hold.`

/** The gateway's start to the minute, with the date when it was not today: "08:02", "Dec 11 08:02". */
const startMinute = (at: number, now: number) => clockTime(at, now).slice(0, -3)

/** 14:27 on the 24-hour clock, as a window's minute edges are. */
const minuteClock = (at: number) =>
  new Date(at).toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" })

const plural = (count: number, one: string, many: string) => `${formatNumber(count)} ${count === 1 ? one : many}`

/**
 * The topics shown added up, under the table, as `ot-gateway messages` ends: "1,204 messages on 12 topics: 1,180
 * values, 12 metadata, 12 health; 1,204 reached the broker." Undefined without a topic. `totals` are the gateway's,
 * over every topic the filter matches (`Messages.page`). What did not arrive is said as the CLI says it
 * (`shortfallWords`); `buffer` is the status's, absent without one.
 */
export const totalsNote = (totals: MessageTotals, topics: number, buffer?: { readonly dropped: number }) => {
  if (topics === 0) return undefined
  const kinds = [
    plural(totals.values, "value", "values"),
    `${formatNumber(totals.meta)} metadata`,
    `${formatNumber(totals.health)} health`,
    ...(totals.other > 0 ? [`${formatNumber(totals.other)} other`] : [])
  ].join(", ")
  const shortfall = shortfallWords(totals, buffer, formatNumber).map((words) => `; ${words}`)
  // The page comes from the gateway it reads, so `delivered` is there; only a gateway before v0.13 left it out.
  const reached = totals.delivered === undefined ? "" : `; ${formatNumber(totals.delivered)} reached the broker`
  return `${plural(totals.all, "message", "messages")} on ${plural(topics, "topic", "topics")}: ${kinds}${reached}${shortfall.join("")}.`
}

/** The gateway's totals of a page (`MessagesPage.totals`) as `totalsNote` takes them. */
export const pageTotals = (totals: MessagesPage["totals"]): MessageTotals => ({
  ...totals,
  delivered: totals.delivered
})

/**
 * Above a topic's messages in its dialog: how many are shown of how many the row counts (`count`, since the start or
 * in the range's window; undefined when the row is not listed now), newest first, and, when the dialog shows as many
 * as a topic keeps (`kept`), that earlier ones are not kept. `minutes` is the range's, undefined since the start.
 */
export const topicHistoryNote = (
  shown: number,
  count: number | undefined,
  kept: number,
  minutes: number | undefined
) => {
  const when = minutes === undefined ? "since the gateway started" : `in the last ${minutes} minutes`
  if (shown === 0) return `No message kept ${when}.`
  const full = shown >= kept ? `: the gateway keeps the last ${formatNumber(kept)} per topic` : ""
  if (count === undefined || shown > count)
    return `${plural(shown, "message", "messages")} ${when}, newest first${full}.`
  if (shown === count)
    return `${count === 1 ? "The only message" : `All ${formatNumber(count)} messages`} ${when}, newest first.`
  return `The last ${formatNumber(shown)} of ${plural(count, "message", "messages")} ${when}, newest first${full}.`
}

/** Rows asked for beyond those drawn on each side, and the step a page's start moves by. */
const PAGE_MARGIN = 40

/**
 * The page of topics to ask the gateway for, for drawn rows `start` to `end`: a margin on each side, its start on a
 * step of the margin, so a short scroll asks for the same page and the next poll brings it. At most
 * `MAX_MESSAGES_PER_PAGE` rows.
 */
export const pageFor = (start: number, end: number) => {
  const offset = Math.max(0, Math.floor((start - PAGE_MARGIN) / PAGE_MARGIN) * PAGE_MARGIN)
  // From the rows drawn only, so the same screen asks for the same size: the offset is at least `start` less two
  // margins, so this reaches a margin past `end`.
  const limit = Math.min(
    MAX_MESSAGES_PER_PAGE,
    Math.ceil(Math.max(0, end - start) / PAGE_MARGIN) * PAGE_MARGIN + 3 * PAGE_MARGIN
  )
  return { offset, limit }
}

/** An answer without a page (every topic) as one page of it, as a gateway answers when asked for none. */
export const wholePage = (answer: Messages): MessagesPage => {
  const kinds: Record<string, number> = {}
  for (const message of answer.messages) {
    const kind = topicKind(message.topic)
    kinds[kind] = (kinds[kind] ?? 0) + 1
  }
  const { delivered, ...totals } = messageTotals(answer.messages)
  return {
    offset: 0,
    matching: answer.messages.length,
    topics: answer.messages.length,
    kinds,
    totals: delivered === undefined ? totals : { ...totals, delivered }
  }
}

/**
 * A topic as a row shows it: without the page-wide prefix (said once above the table), split where it may be cut.
 * `head` gives way first when the cell is narrow; `tail` is the part that tells rows apart, the last level, or the
 * last two when the last is a `$` level such as `$meta` or `$set`. A topic outside the prefix is shown whole.
 */
export const rowTopic = (topic: string, prefix: string): { readonly head: string; readonly tail: string } => {
  const relative = prefix !== "" && topic.startsWith(prefix) ? topic.slice(prefix.length) : topic
  const levels = relative.split("/")
  const keep = levels.length > 2 && levels.at(-1)?.startsWith("$") === true ? 2 : 1
  if (levels.length <= keep) return { head: "", tail: relative }
  return { head: `${levels.slice(0, -keep).join("/")}/`, tail: levels.slice(-keep).join("/") }
}
