"use client"

/**
 * The Messages tab: what the gateway publishes to the broker, the latest message on each topic, as a client
 * subscribed to `site/building/#` receives it. Polls `/api/messages` every two seconds while open (the Status page
 * does not ask for it); the gateway keeps at most 2,000 topics. Search and a kind filter, stuck to the top while the
 * list scrolls, narrow the list, and only the rows on screen are drawn. The Messages column counts since the gateway
 * started, or over the last 15 or 60 minutes (`/api/messages/window`, the most the gateway keeps per-minute counts
 * for). A row opens the topic's earlier messages in a dialog (`TopicMessagesDialog`), from the same start. Read-only.
 */
import type { Messages } from "@ot-gateway/api"
import { useEffect, useMemo, useRef, useState } from "react"
import { useGateway, useListCount } from "@/components/gateway-shell"
import { POLL_MS, statusOf } from "@/components/live"
import { Badge } from "@/components/ui/badge"
import { Card, CardContent } from "@/components/ui/card"
import { Combobox, type ComboboxOption } from "@/components/ui/combobox"
import { TableSkeleton } from "@/components/skeleton"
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
  countKinds,
  countsNote,
  type MessageFilter,
  type MessageRange,
  matchesMessage,
  messageRanges,
  totalsNote,
  windowSince
} from "@/lib/messages"
import { clockTime, fetchMessages, fetchMessagesWindow, settle, type TopicKind, topicKind } from "@/lib/status"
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
        <TableHead className="truncate">Latest payload</TableHead>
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

/**
 * The last answer for `range`, polled every two seconds while mounted, or undefined before the first: `fetchMessages`
 * since the start, else `fetchMessagesWindow` from `range.minutes` before the gateway's time (`gatewayNow`, its last
 * status). A new range drops the answer for the old one, so its counts are never shown under the new heading; the last
 * answer for the same range shows until the first comes.
 */
const useMessages = (range: MessageRange, gatewayNow: () => number) => {
  const [messages, setMessages] = useState<Messages | undefined>(() => cachedFor(range.minutes))
  const [failed, setFailed] = useState<string | undefined>(undefined)
  const now = useRef(gatewayNow)
  now.current = gatewayNow
  const minutes = range.minutes
  useEffect(() => {
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    setMessages(cachedFor(minutes))
    const poll = () =>
      settle(minutes === undefined ? fetchMessages : fetchMessagesWindow(windowSince(minutes, now.current()))).then(
        (result) => {
          if (cancelled) return
          if (result._tag === "Success") {
            lastAnswer = { minutes, messages: result.success, at: performance.now() }
            setMessages(result.success)
            setFailed(undefined)
          } else setFailed(result.failure.message)
          timer = setTimeout(() => void poll(), POLL_MS)
        }
      )
    void poll()
    return () => {
      cancelled = true
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [minutes])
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
  const { messages: list, failed } = useMessages(countRange, () => status?.now ?? Date.now())
  const [filter, setFilter] = useState<MessageFilter>({ query: "", kind: "all" })
  /** The topic whose dialog is open. */
  const [openTopic, setOpenTopic] = useState<string | undefined>(undefined)
  /** The button that opened the dialog, focused again when it closes. */
  const opener = useRef<HTMLElement | null>(null)
  const filtered = filter.query !== "" || filter.kind !== "all"
  const all = list?.messages ?? []
  const found = useMemo(() => all.filter((message) => matchesMessage(message, filter)), [all, filter])
  useListCount(list?.messages.length, filtered ? found.length : undefined, "topic")
  const { body, range, rowHeight } = useWindowRows(found.length, ROW_HEIGHT)
  const kindOptions = useMemo((): ReadonlyArray<ComboboxOption> => {
    const counts = countKinds(all)
    return [
      { value: "all", label: "All kinds", detail: topicCount(all.length) },
      ...kindLabels
        .filter(([kind]) => counts.has(kind) || kind === filter.kind)
        .map(([kind, label]) => ({ value: kind, label, detail: topicCount(counts.get(kind) ?? 0) }))
    ]
  }, [all, filter.kind])

  const prefix = status === undefined ? "" : `${status.site}/${status.building}/`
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
            className={`h-9 w-full rounded-md border bg-background px-3 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-search-cancel-button]:appearance-none ${filter.query === "" ? "" : "pr-20"}`}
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
  // Not before the status either: it names the site and building every topic starts with, set apart in each row.
  if (list === undefined || status === undefined)
    return (
      <>
        {controls}
        {failed !== undefined || load._tag === "unreachable" ? (
          <p className="text-muted-foreground">
            The gateway does not answer{failed === undefined ? "." : `: ${failed}`}
          </p>
        ) : (
          <TableSkeleton
            cells={skeletonCells}
            head={<MessagesHead range={countRange} />}
            rowHeight={ROW_HEIGHT}
            rows={SKELETON_ROWS}
          />
        )}
      </>
    )
  return (
    <>
      {controls}
      <Card className="py-0">
        <CardContent className="px-0">
          {found.length === 0 ? (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 p-6 text-sm text-muted-foreground">
              <p>
                {all.length === 0
                  ? list.window === undefined
                    ? "Nothing published yet."
                    : `Nothing published in the last ${countRange.minutes ?? 0} minutes.`
                  : "No message matches."}
              </p>
              {filtered ? (
                <button
                  className="font-medium text-foreground underline-offset-4 hover:underline"
                  onClick={() => setFilter({ query: "", kind: "all" })}
                  type="button"
                >
                  Clear filters
                </button>
              ) : null}
            </div>
          ) : (
            <Table
              aria-rowcount={found.length + 1}
              // Fixed columns: the payloads and counts change every two seconds, and the rows drawn as the list
              // scrolls; sized by their content, the columns would change width with them.
              className="table-fixed"
              containerClassName={stickyTableContainer}
            >
              <MessagesHead range={countRange} />
              <TableBody ref={body}>
                {range.start === 0 ? null : <tr aria-hidden="true" style={{ height: range.start * rowHeight }} />}
                {found.slice(range.start, range.end).map((message, offset) => {
                  const index = range.start + offset
                  const kind = topicKind(message.topic)
                  const relative = message.topic.startsWith(prefix) ? message.topic.slice(prefix.length) : message.topic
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
                        <button
                          aria-haspopup="dialog"
                          aria-label={`Earlier messages on ${message.topic}`}
                          className="block max-w-full truncate rounded-sm text-left font-mono text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          onClick={(event) => {
                            event.stopPropagation()
                            openRow(message.topic, event.currentTarget)
                          }}
                          title={`${message.topic}: show earlier messages`}
                          type="button"
                        >
                          <span className="text-muted-foreground">{prefix}</span>
                          {relative}
                        </button>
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
                {range.end === found.length ? null : (
                  <tr aria-hidden="true" style={{ height: (found.length - range.end) * rowHeight }} />
                )}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
      {found.length === 0 ? null : <p className="text-sm text-muted-foreground">{totalsNote(found, status?.buffer)}</p>}
      <p className="text-sm text-muted-foreground">{countsNote(list, status?.since)}</p>
      {openTopic === undefined ? null : (
        <TopicMessagesDialog
          count={all.find((message) => message.topic === openTopic)?.count}
          minutes={countRange.minutes}
          now={now}
          onClose={closeRow}
          prefix={prefix}
          since={list.window?.from}
          topic={openTopic}
        />
      )}
      {list.droppedTopics > 0 ? (
        <p className="text-sm text-muted-foreground">
          {formatNumber(list.droppedTopics)} more topics are not shown, and search does not find them: the gateway keeps
          the latest message of at most {formatNumber(list.messages.length)} topics.
        </p>
      ) : null}
    </>
  )
}

/** A kind from the filter's value, or undefined for one this page does not know. */
const kindOf = (value: string): TopicKind | undefined => kindLabels.find(([kind]) => kind === value)?.[0]

export default MessagesPage
