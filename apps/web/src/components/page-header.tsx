"use client"
/**
 * The header every page shares: the gateway's name and where it runs, the pages, and the Live badge.
 */
import Link from "next/link"
import { AlarmsBadge } from "@/components/alarms"
import { LiveBadge, type Load, statusOf } from "@/components/live"
import { formatNumber } from "@/lib/format"
import { since } from "@/lib/status"

const pages = [
  { href: "/", label: "Status" },
  { href: "/points/", label: "Points" },
  { href: "/messages/", label: "Messages" },
  { href: "/logs/", label: "Logs" },
  { href: "/settings/", label: "Settings" }
] as const

export type PageId = (typeof pages)[number]["label"]

/** The tab a path belongs to: `/points/?device=x` is Points, anything unknown the Status overview. */
export const pageOf = (pathname: string): PageId =>
  pages.find((page) => page.href !== "/" && pathname.startsWith(page.href.slice(0, -1)))?.label ?? "Status"

/** The pages with a list, and what it counts, so the header keeps the count's place before the list is in. */
const listNoun: Readonly<Partial<Record<PageId, ListCount["noun"]>>> = {
  Points: "point",
  Messages: "topic",
  Logs: "line"
}

/** A list's size for the header: "250 of 10,000 points". */
export interface ListCount {
  readonly total: number
  /** How many the page's filter leaves, when it filters. */
  readonly matching: number | undefined
  readonly noun: "point" | "topic" | "line"
}

export const PageHeader = ({
  load,
  current,
  count
}: {
  readonly load: Load
  readonly current: PageId
  /** The size of the page's list, at the right end of the tabs; pages without a list leave it out. */
  readonly count: ListCount | undefined
}) => {
  const status = statusOf(load)
  const counted =
    count === undefined
      ? undefined
      : `${count.matching === undefined ? "" : `${formatNumber(count.matching)} of `}${formatNumber(count.total)} ${count.total === 1 ? count.noun : `${count.noun}s`}`
  const where = status === undefined ? undefined : `${status.site} / ${status.building} · gateway ${status.id}`
  const running =
    status === undefined
      ? undefined
      : `${status.host === undefined ? "" : `version ${status.host.version} · `}up ${since(status.since, status.now)}`
  return (
    <header className="flex flex-col gap-3">
      <div>
        {/* The badges sit beside the title, never wrapped under it, so the row is as tall with them as without. */}
        <div className="flex items-center gap-2">
          <h1 className="mr-auto shrink-0 text-2xl font-semibold tracking-tight">OT Gateway</h1>
          <AlarmsBadge load={load} />
          <LiveBadge load={load} />
        </div>
        {/* As tall before the status comes as after: two cut-off lines on a phone, one from 640 px. */}
        <p
          className="h-10 text-sm text-muted-foreground sm:h-5 sm:truncate"
          title={where === undefined ? undefined : `${where} · ${running}`}
        >
          {where === undefined ? null : (
            <>
              <span className="block truncate sm:inline">{where}</span>
              {/* Below 640 px a list page's count leads the second line: the tabs and "1,204 of 10,000 topics" do not
                  fit in one row there, and the title's row has no room left beside the badges. A line of its own on the list pages
                  only would move the tabs down and up on every switch to and from them. */}
              <span className="block truncate sm:inline">
                <span className="hidden sm:inline"> · </span>
                {counted === undefined ? (
                  // A list page before its list is in: the count's place is kept, so "version … · up …" does not
                  // move sideways when the count arrives ahead of it.
                  listNoun[current] === undefined ? null : (
                    <span aria-hidden="true" className="invisible tabular-nums sm:hidden">
                      00 {listNoun[current]}s ·{" "}
                    </span>
                  )
                ) : (
                  <span aria-live="polite" className="tabular-nums sm:hidden">
                    {counted} ·{" "}
                  </span>
                )}
                {running}
              </span>
            </>
          )}
        </p>
      </div>
      {/* The line under the tabs is a shadow, not a border: the bar scrolls sideways on the narrowest phones rather
          than widening the page, and a scrolling box would clip the current tab's underline laid over a border. */}
      <nav
        aria-label="Pages"
        className="flex gap-0 overflow-x-auto shadow-[inset_0_-1px_0_var(--color-border)] [scrollbar-width:none] min-[400px]:gap-1"
      >
        {pages.map((page) => (
          <Link
            aria-current={page.label === current ? "page" : undefined}
            className={`shrink-0 border-b-2 px-2 py-2 text-sm whitespace-nowrap pointer-coarse:py-3 min-[400px]:px-3 ${
              page.label === current
                ? "border-foreground font-medium"
                : "border-transparent text-muted-foreground hover:text-foreground"
            }`}
            href={page.href}
            key={page.href}
          >
            {page.label}
          </Link>
        ))}
        {counted === undefined ? null : (
          <span
            aria-live="polite"
            className="ml-auto hidden self-center pl-3 text-sm whitespace-nowrap text-muted-foreground tabular-nums sm:inline"
          >
            {counted}
          </span>
        )}
      </nav>
    </header>
  )
}
