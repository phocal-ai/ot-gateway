"use client"

/**
 * The Logs tab: what the gateway logged lately (`/api/logs`, the lines it keeps in memory: the same text it writes
 * to its output, secrets redacted), newest first, so the reason behind a failing device, a broker that will not
 * connect or a buffer that could not be used is on the page, without a terminal. Warnings and errors by default
 * (`?level=info` for everything), a search over message, annotations and cause (`?q=`), and the shown lines to copy
 * or download for a bug report.
 *
 * Asked for only while the tab is open: once in full, then every few seconds only the lines after the newest known,
 * which is usually none. The lines stay known across tab switches. A gateway that restarted starts over.
 */
import type { LogLine } from "@ot-gateway/api"
import { useEffect, useMemo, useState } from "react"
import { useGateway, useListCount } from "@/components/gateway-shell"
import { StickyBar } from "@/components/sticky-bar"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { formatNumber } from "@/lib/format"
import {
  annotationText,
  emptyLogsText,
  filterLogs,
  isLogLevelChoice,
  isProblem,
  type KnownLogs,
  logCounts,
  logFileName,
  type LogLevelChoice,
  logLevels,
  logsAfter,
  logsAsText,
  mergeLogs
} from "@/lib/logs"
import { schedulePoll } from "@/lib/poll"
import { clockTime, fetchLogs, settle } from "@/lib/status"

/** New lines are asked for this often: a log is read after the fact, so slower than the status. */
const LOGS_POLL_MS = 3000

/** Lines drawn at first, and added by "Show more": a page of 2,000 rows would be slow on a phone. */
const SHOWN_STEP = 200

/** The lines this tab had last, kept across tab switches (the layout stays mounted, the pages do not). */
let lastKnown: KnownLogs | undefined

const useLogs = () => {
  const [known, setKnown] = useState<KnownLogs | undefined>(() => lastKnown)
  const [failed, setFailed] = useState<string | undefined>(undefined)
  useEffect(() => {
    let cancelled = false
    let stop: (() => void) | undefined
    const poll = () => {
      const after = logsAfter(lastKnown)
      return settle(fetchLogs(after)).then((result) => {
        if (cancelled) return
        if (result._tag === "Success") {
          lastKnown = mergeLogs(lastKnown, result.success, after)
          setKnown(lastKnown)
          setFailed(undefined)
        } else setFailed(result.failure.message)
        stop = schedulePoll(() => void poll(), LOGS_POLL_MS)
      })
    }
    void poll()
    return () => {
      cancelled = true
      stop?.()
    }
  }, [])
  return { known, failed }
}

const levelVariant = (line: LogLine) =>
  line.level === "WARN" ? "warning" : isProblem(line) ? "destructive" : "outline"

const levelWord: Readonly<Record<string, string>> = { WARN: "warning", ERROR: "error", FATAL: "fatal", INFO: "info" }

const Line = ({ line, now }: { readonly line: LogLine; readonly now: number }) => {
  const annotations = annotationText(line)
  return (
    <li className="grid gap-x-3 gap-y-1 px-4 py-2.5 sm:grid-cols-[9.5rem_minmax(0,1fr)]" data-level={line.level}>
      <div className="flex items-center gap-2 sm:flex-col sm:items-start sm:gap-1">
        <time
          className="font-mono text-xs text-muted-foreground tabular-nums"
          dateTime={new Date(line.at).toISOString()}
          title={new Date(line.at).toString()}
        >
          {clockTime(line.at, now)}
        </time>
        <Badge variant={levelVariant(line)}>{levelWord[line.level] ?? line.level.toLowerCase()}</Badge>
      </div>
      <div className="min-w-0 text-sm">
        <p className="break-words">
          {line.message}
          {line.cut === true ? (
            <span className="text-muted-foreground" title="The gateway's own output has the whole line">
              {" "}
              (cut)
            </span>
          ) : null}
        </p>
        {annotations === "" ? null : (
          <p className="mt-0.5 font-mono text-xs break-words text-muted-foreground">{annotations}</p>
        )}
        {line.cause === undefined ? null : (
          <details className="mt-1 text-xs">
            <summary className="cursor-pointer text-muted-foreground">Cause</summary>
            <pre className="mt-1 overflow-x-auto rounded bg-muted p-2 font-mono whitespace-pre-wrap">{line.cause}</pre>
          </details>
        )}
      </div>
    </li>
  )
}

const LogsPage = () => {
  const load = useGateway()
  const { known, failed } = useLogs()
  const [level, setLevel] = useState<LogLevelChoice>("warn")
  const [query, setQuery] = useState("")
  // A link's filter (`?level=info&q=boiler`), read once the page is in the browser: the exported page has none.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    const asked = params.get("level")
    if (isLogLevelChoice(asked)) setLevel(asked)
    const words = params.get("q")
    if (words !== null) setQuery(words)
  }, [])
  const [shown, setShown] = useState(SHOWN_STEP)
  const [copied, setCopied] = useState<"copied" | "failed" | undefined>(undefined)
  const lines = useMemo(() => (known === undefined ? [] : filterLogs(known.lines, level, query)), [known, level, query])
  const counts = useMemo(() => logCounts(known?.lines ?? []), [known])
  const filtered = level !== "info" || query.trim() !== ""
  useListCount(known?.lines.length, filtered && known !== undefined ? lines.length : undefined, "line")
  useEffect(() => {
    if (copied === undefined) return
    const timer = setTimeout(() => setCopied(undefined), 2500)
    return () => clearTimeout(timer)
  }, [copied])

  const copy = () => {
    void navigator.clipboard.writeText(logsAsText(lines)).then(
      () => setCopied("copied"),
      () => setCopied("failed")
    )
  }
  const download = () => {
    const url = URL.createObjectURL(new Blob([`${logsAsText(lines)}\n`], { type: "text/plain" }))
    const anchor = document.createElement("a")
    anchor.href = url
    anchor.download = logFileName(Date.now())
    anchor.click()
    URL.revokeObjectURL(url)
  }

  const controls = (
    <StickyBar>
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-0 flex-1 basis-56">
          <Input
            aria-label="Search the log"
            onChange={(event) => {
              setQuery(event.target.value)
              setShown(SHOWN_STEP)
            }}
            placeholder="Search messages, devices, errors…"
            type="search"
            value={query}
          />
        </div>
        <div aria-label="Show" className="inline-flex rounded-md border p-0.5" role="group">
          {logLevels.map((candidate) => (
            <button
              aria-pressed={candidate.id === level}
              className={`rounded px-2.5 py-1 text-xs ${
                candidate.id === level ? "bg-muted font-medium" : "text-muted-foreground hover:text-foreground"
              }`}
              key={candidate.id}
              onClick={() => {
                setLevel(candidate.id)
                setShown(SHOWN_STEP)
              }}
              type="button"
            >
              {candidate.label}
              {candidate.id === "error" && counts.errors > 0 ? ` (${formatNumber(counts.errors)})` : ""}
              {candidate.id === "warn" && counts.errors + counts.warnings > 0
                ? ` (${formatNumber(counts.errors + counts.warnings)})`
                : ""}
            </button>
          ))}
        </div>
        <div className="flex gap-2">
          <Button disabled={lines.length === 0} onClick={copy} size="sm" variant="outline">
            {copied === "copied" ? "Copied" : copied === "failed" ? "Not copied" : "Copy"}
          </Button>
          <Button disabled={lines.length === 0} onClick={download} size="sm" variant="outline">
            Download
          </Button>
        </div>
      </div>
    </StickyBar>
  )

  if (known === undefined)
    return (
      <>
        {controls}
        <p className="text-sm text-muted-foreground">
          {failed !== undefined || load._tag === "unreachable"
            ? `The gateway does not answer${failed === undefined ? "." : `: ${failed}`}`
            : "Reading the log…"}
        </p>
      </>
    )
  return (
    <>
      {controls}
      <Card className="py-0">
        <CardContent className="px-0">
          {lines.length === 0 ? (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 p-6 text-sm text-muted-foreground">
              <p>{emptyLogsText(known, level, query)}</p>
              {filtered && known.lines.length > 0 ? (
                <button
                  className="touch-target font-medium text-foreground underline-offset-4 hover:underline"
                  onClick={() => {
                    setLevel("info")
                    setQuery("")
                  }}
                  type="button"
                >
                  Show everything
                </button>
              ) : null}
            </div>
          ) : (
            <ol aria-label="Log lines, newest first" className="divide-y">
              {lines.slice(0, shown).map((line) => (
                <Line key={line.id} line={line} now={known.now} />
              ))}
            </ol>
          )}
          {lines.length > shown ? (
            <div className="border-t p-3 text-center">
              <Button onClick={() => setShown(shown + SHOWN_STEP)} size="sm" variant="ghost">
                Show {formatNumber(Math.min(SHOWN_STEP, lines.length - shown))} more
              </Button>
            </div>
          ) : null}
        </CardContent>
      </Card>
      <p className="text-xs text-muted-foreground">
        Newest first. The gateway keeps its last {formatNumber(known.maxLines)} lines in memory, warnings and errors
        apart from the rest, so a busy start cannot push a warning out; they start over when it restarts.
        {known.dropped > 0
          ? ` ${formatNumber(known.dropped)} older ${known.dropped === 1 ? "line is" : "lines are"} no longer kept: the gateway's own output (docker logs, or the journal) has them.`
          : ""}
        {failed === undefined
          ? ""
          : ` The gateway did not answer the last time (${failed}); these are the lines from before.`}
      </p>
    </>
  )
}

export default LogsPage
