"use client"
/**
 * One topic's earlier messages in a dialog over the Messages tab: what the gateway published on it, newest first, with
 * the time each went out and how long after the one before. Polls `/api/messages/topic` every two seconds while open,
 * from the start of the tab's time range (`since`, the window the row's count covers) when it has one. The gateway
 * keeps the last messages per topic in memory, so a busy topic shows its latest ones and says how many are not kept.
 */
import type { MessageStatus, TopicMessages } from "@ot-gateway/api"
import { useEffect, useRef, useState } from "react"
import { DetailDialog } from "@/components/detail-dialog"
import { POLL_MS } from "@/components/live"
import { topicHistoryNote } from "@/lib/messages"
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
    let timer: ReturnType<typeof setTimeout> | undefined
    setAnswer(undefined)
    const poll = () =>
      settle(fetchTopicMessages(topic, start.current)).then((result) => {
        if (cancelled) return
        if (result._tag === "Success") {
          setAnswer(result.success)
          setFailed(undefined)
        } else setFailed(result.failure.message)
        timer = setTimeout(() => void poll(), POLL_MS)
      })
    void poll()
    return () => {
      cancelled = true
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [topic, minutes])
  return { answer, failed }
}

export const TopicMessagesDialog = ({
  message,
  prefix,
  since,
  minutes,
  now,
  onClose
}: {
  /** The row's latest message: its topic, and how many it counts in the tab's range. */
  readonly message: MessageStatus
  /** `site/building/`, left out of the title. */
  readonly prefix: string
  /** Unix ms the tab's range starts at, undefined since the start. */
  readonly since: number | undefined
  /** The range's minutes, for the note; undefined since the start. */
  readonly minutes: number | undefined
  /** The gateway's time, for the clock times. */
  readonly now: number
  readonly onClose: () => void
}) => {
  const { answer, failed } = useTopicMessages(message.topic, since, minutes)
  const relative = message.topic.startsWith(prefix) ? message.topic.slice(prefix.length) : message.topic
  return (
    <DetailDialog morph={false} onClose={onClose} title={relative} wide>
      <p className="-mt-3 font-mono text-xs break-all text-muted-foreground">{message.topic}</p>
      {answer === undefined ? (
        <p className="text-sm text-muted-foreground">
          {failed === undefined ? "Loading…" : `The gateway does not answer: ${failed}`}
        </p>
      ) : (
        <>
          <p className="text-sm text-muted-foreground" aria-live="polite">
            {topicHistoryNote(answer.messages.length, message.count, answer.kept, minutes)}
          </p>
          {answer.messages.length === 0 ? null : (
            <ol aria-label={`Messages on ${relative}, newest first`} className="flex flex-col divide-y">
              {answer.messages.map((kept, index) => {
                const before = answer.messages[index + 1]
                return (
                  <li
                    className="grid grid-cols-1 gap-x-4 gap-y-1 py-2.5 first:pt-0 sm:grid-cols-[7.5rem_minmax(0,1fr)]"
                    // Plain text with no state of its own: a row may take another message's place.
                    key={index}
                  >
                    <p className="text-sm tabular-nums">
                      <time dateTime={new Date(kept.at).toISOString()}>{clockTime(kept.at, now)}</time>
                      {before === undefined ? null : (
                        <span className="ml-2 text-xs text-muted-foreground sm:ml-0 sm:block">
                          {duration(kept.at - before.at)} after
                        </span>
                      )}
                    </p>
                    <code className="font-mono text-xs break-all whitespace-pre-wrap">
                      {kept.payload === "" ? <span className="text-muted-foreground">(empty)</span> : kept.payload}
                      {kept.truncated ? "…" : ""}
                    </code>
                  </li>
                )
              })}
            </ol>
          )}
        </>
      )}
    </DetailDialog>
  )
}
