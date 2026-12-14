"use client"

/**
 * The Messages tab: what the gateway publishes to the broker, the latest message on each topic, as a client
 * subscribed to `{prefix}/#` receives it. Polls `/api/messages` every two seconds while open (the Status page
 * does not ask for it), for the rows on screen only: the gateway keeps up to 20,000 topics, searches them and filters
 * them by kind, and answers with a page and what it is of. The search and kind filter stay at the top while the list
 * scrolls, and only the rows on screen are drawn. The Messages column counts since the gateway started, or over the
 * last 15 or 60 minutes (`/api/messages/window`, the most the gateway keeps per-minute counts for). A row opens the
 * topic's earlier messages in a dialog (`TopicMessagesDialog`), from the same start. Read-only.
 */
import { MAX_MESSAGES_QUERY, type Messages, statusTopicPrefix } from "@ot-gateway/api"
import { useEffect, useMemo, useRef, useState } from "react"
import { schedulePoll } from "@/lib/poll"
import { useGateway, useListCount } from "@/components/gateway-shell"
import { POLL_MS, statusOf } from "@/components/live"
import { MiddleCut } from "@/components/middle-cut"
import { Badge } from "@/components/ui/badge"
import { Card, CardContent } from "@/components/ui/card"
import { Combobox, type ComboboxOption } from "@/components/ui/combobox"
import { Bar, TableSkeleton } from "@/components/skeleton"
import { StickyBar } from "@/components/sticky-bar"
import { TopicMessagesDialog } from "@/components/topic-messages"
import {
  stickyTableContainer,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow
} from "@/components/ui/table"
import { formatNumber } from "@/lib/format"
import {
  countsNote,
  droppedTopicsNote,
  type MessageFilter,
  type MessageRange,
  messageRanges,
  pageFor,
  pageTotals,
  rowTopic,
  totalsNote,
  wholePage,
  windowSince
} from "@/lib/messages"
import {
  clockTime,
  fetchMessages,
  fetchMessagesWindow,
  type MessagesQuery,
  settle,
  type TopicKind,
  topicKind
} from "@/lib/status"
import { useWindowRows } from "@/lib/virtual"

/** A row's height before the first one is measured (`h-14` and its border). */
const ROW_HEIGHT = 57

/**
 * The table's column widths and header, for the rows and for the skeleton before them. The widths are on columns
 * rather than on the header's cells: the header's corners (its ::before and ::after) keep a fixed table from reading
 * widths off its first row.
 */
const MessagesHead = ({ range }: { readonly range: MessageRange }) => (
  <>
    <colgroup>
      <col className="w-1/2 sm:w-2/5" />
      <col />
      <col className="hidden sm:table-column sm:w-36" />
      <col className="w-24 sm:w-36" />
    </colgroup>
    <TableHeader className="sticky-table-head">
      <TableRow aria-rowindex={1} className="hover:bg-transparent">
        <TableHead className="pl-4">Topic</TableHead>
        <TableHead className="truncate">
          <span className="lg:hidden">Payload</span>
          <span className="hidden lg:inline">Latest payload</span>
        </TableHead>
        <TableHead className="hidden truncate text-right sm:table-cell">
          Messages{range.minutes === undefined ? "" : ` (${range.label})`}
        </TableHead>
        <TableHead className="pr-4 text-right">Sent at</TableHead>
      </TableRow>
    </TableHeader>
  </>
)

/** The skeleton's cells, hidden where the header's are. */
const skeletonCells = ["pl-4", "", "hidden text-right sm:table-cell", "pr-4 text-right"]

/** Rows the skeleton draws: a screen's worth; the list below it is the page's end, so their count moves nothing. */
const SKELETON_ROWS = 12

/**
 * The last answer and its range's minutes, kept across tab switches (the layout stays mounted, the pages do not), so
 * coming back to this tab soon after shows the list at once while the next answer is on its way.
 */
let lastAnswer: { readonly minutes: number | undefined; readonly messages: Messages; readonly at: number } | undefined

/** A range's counts a few polls old at most (`performance.now()`): older ones would read as the last N minutes'. */
const FRESH_MS = 3 * POLL_MS

const cachedFor = (minutes: number | undefined) =>
  lastAnswer !== undefined && lastAnswer.minutes === minutes && performance.now() - lastAnswer.at < FRESH_MS
    ? lastAnswer.messages
    : undefined

/** How long typing pauses before the search goes to the gateway. */
const SEARCH_DELAY_MS = 200

/**
 * The last answer for `range` and `page`, polled every two seconds while mounted, or undefined before the first:
 * `fetchMessages` since the start, else `fetchMessagesWindow` from `range.minutes` before the gateway's time
 * (`gatewayNow`, its last status). Only the page asked for comes, the rows on screen and a margin (`pageFor`): a site
 * of 20,000 topics is some 6 MB in all. A new page is asked for at once, a new search after a pause in typing; the
 * last answer shows until it comes. A new range drops the answer for the old one, so its counts are never shown under
 * the new heading.
 */
const useMessages = (range: MessageRange, page: MessagesQuery, gatewayNow: () => number) => {
  const [messages, setMessages] = useState<Messages | undefined>(() => cachedFor(range.minutes))
  const [failed, setFailed] = useState<string | undefined>(undefined)
  const now = useRef(gatewayNow)
  now.current = gatewayNow
  const minutes = range.minutes
  const { query, kind, offset, limit } = page
  const shownMinutes = useRef(minutes)
  /** The search last asked for: only a new one waits for a pause in typing. */
  const askedQuery = useRef(query)
  useEffect(() => {
    let cancelled = false
    let stop: (() => void) | undefined
    if (shownMinutes.current !== minutes) {
      shownMinutes.current = minutes
      setMessages(cachedFor(minutes))
    }
    const asked = { query, kind, offset, limit }
    const poll = () =>
      settle(
        minutes === undefined ? fetchMessages(asked) : fetchMessagesWindow(windowSince(minutes, now.current()), asked)
      ).then((result) => {
        if (cancelled) return
        if (result._tag === "Success") {
          if (query === "" && kind === undefined && offset === 0)
            lastAnswer = { minutes, messages: result.success, at: performance.now() }
          setMessages(result.success)
          setFailed(undefined)
        } else setFailed(result.failure.message)
        stop = schedulePoll(() => void poll(), POLL_MS)
      })
    // Typing waits for a pause; a new page, kind or range is asked for at once.
    const typed = query !== askedQuery.current && query !== ""
    askedQuery.current = query
    const typing = setTimeout(() => void poll(), typed ? SEARCH_DELAY_MS : 0)
    return () => {
      cancelled = true
      clearTimeout(typing)
      stop?.()
    }
  }, [minutes, query, kind, offset, limit])
  return { messages, failed }
}

const kindBadge = {
  value: "default",
  metadata: "secondary",
  health: "outline",
  "command result": "warning",
  other: "outline"
} as const

const kindLabels: ReadonlyArray<readonly [TopicKind, string]> = [
  ["value", "Values"],
  ["metadata", "Metadata"],
  ["health", "Health"],
  ["command result", "Command results"],
  ["other", "Other"]
]

const topicCount = (count: number) => `${formatNumber(count)} ${count === 1 ? "topic" : "topics"}`

const MessagesPage = () => {
  const load = useGateway()
  const status = statusOf(load)
  const [countRange, setCountRange] = useState<MessageRange>(messageRanges[0])
  const [filter, setFilter] = useState<MessageFilter>({ query: "", kind: "all" })
  /** The rows drawn, for the page to ask for: the window's rows, from the last answer's count. */
  const [drawn, setDrawn] = useState({ start: 0, end: SKELETON_ROWS })
  const page = useMemo(
    (): MessagesQuery => ({
      query: filter.query.trim().slice(0, MAX_MESSAGES_QUERY),
      kind: filter.kind === "all" ? undefined : filter.kind,
      ...pageFor(drawn.start, drawn.end)
    }),
    [filter, drawn.start, drawn.end]
  )
  const { messages: list, failed } = useMessages(countRange, page, () => status?.now ?? Date.now())
  /** The topic whose dialog is open. */
  const [openTopic, setOpenTopic] = useState<string | undefined>(undefined)
  /** The button that opened the dialog, focused again when it closes. */
  const opener = useRef<HTMLElement | null>(null)
  const filtered = page.query !== "" || page.kind !== undefined
  // An answer without a page is a gateway's from before pages: every topic, as one page.
  const about = list === undefined ? undefined : (list.page ?? wholePage(list))
  const matching = about?.matching ?? 0
  useListCount(about?.topics, filtered ? matching : undefined, "topic")
  const { body, range, rowHeight } = useWindowRows(matching, ROW_HEIGHT)
  useEffect(() => {
    setDrawn((current) => (current.start === range.start && current.end === range.end ? current : range))
  }, [range])
  /**
   * The open topic's count in the range shown: from the answer while its row is on the page, else the last one seen
   * for that topic and range, so a page that moved on does not make the dialog say the topic is not listed.
   */
  const shownCount = list?.messages.find((message) => message.topic === openTopic)?.count
  const [lastCount, setLastCount] = useState<{ topic: string; minutes: number | undefined; count: number }>()
  useEffect(() => {
    if (openTopic !== undefined && shownCount !== undefined)
      setLastCount({ topic: openTopic, minutes: countRange.minutes, count: shownCount })
  }, [openTopic, shownCount, countRange.minutes])
  const openCount =
    shownCount ??
    (lastCount !== undefined && lastCount.topic === openTopic && lastCount.minutes === countRange.minutes
      ? lastCount.count
      : undefined)
  /** The answer's rows by their place in the list. */
  const rowAt = (index: number) => (about === undefined ? undefined : list?.messages[index - about.offset])
  const kindOptions = useMemo((): ReadonlyArray<ComboboxOption> => {
    const counts = about?.kinds ?? {}
    return [
      { value: "all", label: "All kinds", detail: topicCount(about?.topics ?? 0) },
      ...kindLabels
        .filter(([kind]) => (counts[kind] ?? 0) > 0 || kind === filter.kind)
        .map(([kind, label]) => ({ value: kind, label, detail: topicCount(counts[kind] ?? 0) }))
    ]
  }, [about?.kinds, about?.topics, filter.kind])

  const prefix = status === undefined ? "" : `${statusTopicPrefix(status)}/`
  const now = status?.now ?? Date.now()
  const openRow = (topic: string, button: HTMLElement | null) => {
    opener.current = button
    setOpenTopic(topic)
  }
  const closeRow = () => {
    setOpenTopic(undefined)
    // The row may have scrolled out of the drawn ones; then focus stays where the dialog left it.
    if (opener.current?.isConnected === true) opener.current.focus({ preventScroll: true })
  }

  // Drawn while a new range loads too, so the controls stay where they are and the clicked range keeps focus.
  const controls = (
    <StickyBar>
      <div className="flex flex-wrap items-center gap-3">
        <div className="relative min-w-0 flex-1 basis-64">
          <input
            aria-label="Search messages"
            className={`h-9 w-full rounded-md border bg-background px-3 text-base outline-none md:text-sm focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-search-cancel-button]:appearance-none ${filter.query === "" ? "" : "pr-20"}`}
            maxLength={MAX_MESSAGES_QUERY}
            onChange={(event) => setFilter({ ...filter, query: event.target.value })}
            placeholder="Search topics and payloads…"
            type="search"
            value={filter.query}
          />
          {filter.query === "" ? null : (
            <button
              className="absolute top-1/2 right-1.5 flex -translate-y-1/2 items-center gap-1 rounded px-1.5 py-0.5 text-xs hover:bg-muted"
              onClick={() => setFilter({ ...filter, query: "" })}
              type="button"
            >
              <span aria-hidden="true">✕</span>
              Reset
            </button>
          )}
        </div>
        <div aria-label="Count messages" className="inline-flex rounded-md border p-0.5" role="group">
          {messageRanges.map((candidate) => (
            <button
              aria-pressed={candidate.id === countRange.id}
              className={`rounded px-2.5 py-1 text-xs ${
                candidate.id === countRange.id ? "bg-muted font-medium" : "text-muted-foreground hover:text-foreground"
              }`}
              key={candidate.id}
              onClick={() => setCountRange(candidate)}
              title={
                candidate.minutes === undefined
                  ? "Messages since the gateway started"
                  : `Messages in the last ${candidate.minutes} minutes, in whole minutes (at most the last 60)`
              }
              type="button"
            >
              {candidate.label}
            </button>
          ))}
        </div>
        {/* Beside the range on a phone, so the stuck controls take two lines of the screen, not three. */}
        <Combobox
          className="min-w-0 flex-1 sm:w-56 sm:flex-none"
          emptyText="No kind found."
          label="Kind"
          onChange={(kind) => setFilter({ ...filter, kind: kindOf(kind) ?? "all" })}
          options={kindOptions}
          searchPlaceholder="Search kinds…"
          value={filter.kind}
        />
      </div>
    </StickyBar>
  )
  // Until the status names the prefix, the note's line is kept with a typical prefix, invisible, so the list below
  // does not jump down when it comes (a slow load showed a 64 px shift on a phone).
  const prefixNote =
    prefix === "" ? (
      <p aria-hidden="true" className="invisible text-sm">
        Every topic starts with <code className="font-mono text-xs break-all">v1/site/building/</code>; the rows leave
        that part out.
      </p>
    ) : (
      <p className="text-sm text-muted-foreground">
        Every topic starts with <code className="font-mono text-xs break-all text-foreground">{prefix}</code>; the rows
        leave that part out.
      </p>
    )
  // Not before the status either: it names the topic prefix every topic starts with, set apart in each row.
  if (list === undefined || status === undefined)
    return (
      <>
        {controls}
        {failed !== undefined || load._tag === "unreachable" ? (
          <p className="text-muted-foreground">
            The gateway does not answer{failed === undefined ? "." : `: ${failed}`}
          </p>
        ) : (
          <>
            {prefixNote}
            <TableSkeleton
              cells={skeletonCells}
              head={<MessagesHead range={countRange} />}
              rowHeight={ROW_HEIGHT}
              rows={SKELETON_ROWS}
            />
          </>
        )}
      </>
    )
  return (
    <>
      {controls}
      {prefixNote}
      <Card className="py-0">
        <CardContent className="px-0">
          {matching === 0 ? (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 p-6 text-sm text-muted-foreground">
              <p>
                {(about?.topics ?? 0) === 0
                  ? list.window === undefined
                    ? "Nothing published yet."
                    : `Nothing published in the last ${countRange.minutes ?? 0} minutes.`
                  : "No message matches."}
              </p>
              {filtered ? (
                <button
                  className="touch-target font-medium text-foreground underline-offset-4 hover:underline"
                  onClick={() => setFilter({ query: "", kind: "all" })}
                  type="button"
                >
                  Clear filters
                </button>
              ) : null}
            </div>
          ) : (
            <Table
              aria-rowcount={matching + 1}
              // Fixed columns: the payloads and counts change every two seconds, and the rows drawn as the list
              // scrolls; sized by their content, the columns would change width with them.
              className="table-fixed"
              containerClassName={stickyTableContainer}
            >
              <MessagesHead range={countRange} />
              <TableBody ref={body}>
                {range.start === 0 ? null : <tr aria-hidden="true" style={{ height: range.start * rowHeight }} />}
                {Array.from({ length: range.end - range.start }, (_, offset) => {
                  const index = range.start + offset
                  const message = rowAt(index)
                  // Not here yet (scrolled to, the next page on its way): a row of the same height.
                  if (message === undefined)
                    return (
                      <TableRow aria-rowindex={index + 2} className="h-14" data-row={index} key={`row-${index}`}>
                        {skeletonCells.map((cell, column) => (
                          <TableCell className={cell} key={column}>
                            <Bar className={column < 2 ? "h-3 w-3/4" : "ml-auto block h-3 w-1/2"} />
                          </TableCell>
                        ))}
                      </TableRow>
                    )
                  const kind = topicKind(message.topic)
                  const parts = rowTopic(message.topic, prefix)
                  return (
                    <TableRow
                      aria-rowindex={index + 2}
                      className="h-14 cursor-pointer"
                      data-row={index}
                      key={message.topic}
                      onClick={(event) => {
                        // A drag to select a payload or topic and copy it is no click on the row.
                        if (window.getSelection()?.isCollapsed === false) return
                        openRow(message.topic, event.currentTarget.querySelector<HTMLElement>("button"))
                      }}
                    >
                      <TableCell className="pl-4">
                        {/* The cell's width, for the narrow-cell form of the topic below (a block, so it fills the cell). */}
                        <div className="@container">
                          <button
                            aria-haspopup="dialog"
                            aria-label={`Earlier messages on ${message.topic}`}
                            className="block max-w-full rounded-sm text-left font-mono text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
                            onClick={(event) => {
                              event.stopPropagation()
                              openRow(message.topic, event.currentTarget)
                            }}
                            title={`${message.topic}: show earlier messages`}
                            type="button"
                          >
                            {/* The device gives way first, in its middle; the point (and its $meta) stays readable. In a
                              narrow cell (a phone) the device goes whole, as "…/": a letter each side of an ellipsis
                              ("e…ter/") told no rows apart. The full topic is in the dialog and the title. */}
                            <span className="flex min-w-0">
                              <span className="sr-only">{prefix}</span>
                              {parts.head === "" ? null : (
                                <>
                                  <span aria-hidden="true" className="shrink-0 text-muted-foreground @[14rem]:hidden">
                                    …/
                                  </span>
                                  <span className="hidden min-w-0 @[14rem]:flex">
                                    <MiddleCut className="text-muted-foreground" keep={6} text={parts.head} />
                                  </span>
                                </>
                              )}
                              <span className="max-w-full shrink-0 truncate">{parts.tail}</span>
                            </span>
                          </button>
                        </div>
                        <div className="mt-1 flex gap-1">
                          <Badge variant={kindBadge[kind]}>{kind}</Badge>
                          {message.retained ? (
                            <Badge
                              title="The broker keeps it and gives it to every subscriber that connects later"
                              variant="outline"
                            >
                              retained
                            </Badge>
                          ) : null}
                        </div>
                      </TableCell>
                      <TableCell>
                        <code className="block truncate font-mono text-xs" title={message.payload}>
                          {message.payload}
                          {message.truncated ? "…" : ""}
                        </code>
                      </TableCell>
                      <TableCell className="hidden text-right tabular-nums sm:table-cell">
                        {formatNumber(message.count)}
                      </TableCell>
                      <TableCell
                        className="truncate pr-4 text-right text-muted-foreground tabular-nums"
                        title={clockTime(message.at, now)}
                      >
                        {clockTime(message.at, now)}
                      </TableCell>
                    </TableRow>
                  )
                })}
                {range.end === matching ? null : (
                  <tr aria-hidden="true" style={{ height: (matching - range.end) * rowHeight }} />
                )}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
      {about === undefined || matching === 0 ? null : (
        <p className="text-sm text-muted-foreground">
          {totalsNote(pageTotals(about.totals), matching, status?.buffer)}
        </p>
      )}
      <p className="text-sm text-muted-foreground">{countsNote(list, status?.since, now)}</p>
      {openTopic === undefined ? null : (
        <TopicMessagesDialog
          count={openCount}
          minutes={countRange.minutes}
          now={now}
          onClose={closeRow}
          prefix={prefix}
          since={list.window?.from}
          topic={openTopic}
        />
      )}
      {list.droppedTopics > 0 ? (
        <p className="text-sm text-muted-foreground">{droppedTopicsNote(list.droppedTopics)}</p>
      ) : null}
    </>
  )
}

/** A kind from the filter's value, or undefined for one this page does not know. */
const kindOf = (value: string): TopicKind | undefined => kindLabels.find(([kind]) => kind === value)?.[0]

export default MessagesPage
