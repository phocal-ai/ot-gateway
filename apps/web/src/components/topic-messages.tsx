"use client"
/**
 * One topic's earlier messages in a dialog over the Messages tab: what the gateway published on it, newest first, with
 * the time each went out and how long after the one before (on the gateway's monotonic clock). Polls `/api/messages/topic` every two seconds while open,
 * from the start of the tab's time range (`since`, the window the row's count covers) when it has one. The gateway
 * keeps the last messages per topic in memory, so a busy topic shows its latest ones and says how many are not kept.
 * The topic, the note and a search over the payloads stay at the top while the messages scroll, and a long payload
 * scrolls in its own box rather than pushing the others out of sight.
 */
import type { TopicMessages } from "@ot-gateway/api"
import { useEffect, useMemo, useRef, useState } from "react"
import { schedulePoll } from "@/lib/poll"
import { DetailDialog } from "@/components/detail-dialog"
import { POLL_MS } from "@/components/live"
import { formatNumber } from "@/lib/format"
import { matchesWords, topicHistoryNote } from "@/lib/messages"
import { clockTime, duration, fetchTopicMessages, settle } from "@/lib/status"

/**
 * The last answer for `topic`, polled while mounted, each poll from `since` as it is then (a window's start moves on
 * with the clock). A new topic or range (`minutes`) drops the old answer.
 */
const useTopicMessages = (topic: string, since: number | undefined, minutes: number | undefined) => {
  const [answer, setAnswer] = useState<TopicMessages | undefined>(undefined)
  const [failed, setFailed] = useState<string | undefined>(undefined)
  const start = useRef(since)
  start.current = since
  useEffect(() => {
    let cancelled = false
    let stop: (() => void) | undefined
    setAnswer(undefined)
    const poll = () =>
      settle(fetchTopicMessages(topic, start.current)).then((result) => {
        if (cancelled) return
        if (result._tag === "Success") {
          setAnswer(result.success)
          setFailed(undefined)
        } else setFailed(result.failure.message)
        stop = schedulePoll(() => void poll(), POLL_MS)
      })
    void poll()
    return () => {
      cancelled = true
      stop?.()
    }
  }, [topic, minutes])
  return { answer, failed }
}

export const TopicMessagesDialog = ({
  topic,
  count,
  prefix,
  since,
  minutes,
  now,
  onClose
}: {
  readonly topic: string
  /** How many messages the row counts in the tab's range; undefined when the row is not listed now. */
  readonly count: number | undefined
  /** The topic prefix and its `/`, left out of the title. */
  readonly prefix: string
  /** Unix ms the tab's range starts at, undefined since the start. */
  readonly since: number | undefined
  /** The range's minutes, for the note; undefined since the start. */
  readonly minutes: number | undefined
  /** The gateway's time, for the clock times. */
  readonly now: number
  readonly onClose: () => void
}) => {
  const { answer, failed } = useTopicMessages(topic, since, minutes)
  const [query, setQuery] = useState("")
  const relative = topic.startsWith(prefix) ? topic.slice(prefix.length) : topic
  const all = answer?.messages
  const found = useMemo(() => (all ?? []).filter((kept) => matchesWords(kept.payload, query)), [all, query])
  const header = (
    <>
      <p className="-mt-3 font-mono text-xs break-all text-muted-foreground">{topic}</p>
      {answer === undefined ? (
        <p className="text-sm text-muted-foreground">
          {failed === undefined ? "Loading…" : `The gateway does not answer: ${failed}`}
        </p>
      ) : (
        <p className="text-sm text-muted-foreground" aria-live="polite">
          {topicHistoryNote(answer.messages.length, count, answer.kept, minutes)}
        </p>
      )}
      {answer === undefined || (answer.messages.length < 2 && query === "") ? null : (
        <div className="flex items-center gap-3">
          <div className="relative min-w-0 flex-1">
            <input
              aria-label="Search payloads"
              className={`h-9 w-full rounded-md border bg-background px-3 text-base outline-none focus-visible:ring-2 md:text-sm focus-visible:ring-ring [&::-webkit-search-cancel-button]:appearance-none ${query === "" ? "" : "pr-20"}`}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                // Esc clears a search first; the next one closes the dialog.
                if (event.key !== "Escape" || query === "") return
                event.preventDefault()
                event.stopPropagation()
                setQuery("")
              }}
              placeholder="Search payloads…"
              type="search"
              value={query}
            />
            {query === "" ? null : (
              <button
                className="absolute top-1/2 right-1.5 flex -translate-y-1/2 items-center gap-1 rounded px-1.5 py-0.5 text-xs hover:bg-muted"
                onClick={() => setQuery("")}
                type="button"
              >
                <span aria-hidden="true">✕</span>
                Reset
              </button>
            )}
          </div>
          {query === "" ? null : (
            <p aria-live="polite" className="text-sm whitespace-nowrap text-muted-foreground tabular-nums">
              {formatNumber(found.length)} of {formatNumber(answer.messages.length)}
            </p>
          )}
        </div>
      )}
    </>
  )
  return (
    <DetailDialog header={header} morph={false} onClose={onClose} title={relative} wide>
      {answer === undefined || answer.messages.length === 0 ? null : found.length === 0 ? (
        <p className="text-sm text-muted-foreground">No message matches.</p>
      ) : (
        <ol aria-label={`Messages on ${relative}, newest first`} className="-mt-2.5 flex flex-col divide-y">
          {found.map((kept, index) => {
            return (
              <li
                className="grid grid-cols-1 gap-x-4 gap-y-1 py-2.5 sm:grid-cols-[7.5rem_minmax(0,1fr)]"
                // Plain text with no state of its own: a row may take another message's place.
                key={index}
              >
                <p className="text-sm tabular-nums">
                  <time dateTime={new Date(kept.at).toISOString()}>{clockTime(kept.at, now)}</time>
                  {kept.afterMs === undefined ? null : (
                    <span className="ml-2 text-xs text-muted-foreground sm:ml-0 sm:block">
                      {duration(kept.afterMs)} after
                    </span>
                  )}
                </p>
                <code className="max-h-40 overflow-y-auto font-mono text-xs break-all whitespace-pre-wrap">
                  {kept.payload === "" ? <span className="text-muted-foreground">(empty)</span> : kept.payload}
                  {kept.truncated ? "…" : ""}
                </code>
              </li>
            )
          })}
        </ol>
      )}
    </DetailDialog>
  )
}
