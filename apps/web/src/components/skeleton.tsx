"use client"
/**
 * Placeholders a page shows while its data comes, drawn with the very cards, rows and line heights the page then
 * shows, so the page replaces them without anything moving. How many rows each has comes from the page's last layout
 * (lib/skeleton.ts), kept in this browser.
 */
import { type CSSProperties, type ReactNode, useEffect, useMemo, useRef, useSyncExternalStore } from "react"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { type BlockHeights, heightAt, parseHeights, type SettingsShape, type StatusShape } from "@/lib/skeleton"
import { cn } from "@/lib/utils"

/**
 * A grey bar where a line of text comes. Inline, so in an element with the text's classes the line keeps that
 * text's height whatever the bar's.
 */
export const Bar = ({ className }: { readonly className?: string }) => (
  <span
    aria-hidden="true"
    className={cn("inline-block h-[0.8em] max-w-full animate-pulse rounded bg-muted align-middle", className)}
  />
)

/** The placeholders of one page, read out once as "Loading" rather than as empty lines. */
export const Loading = ({ children }: { readonly children: ReactNode }) => (
  <div aria-busy="true" className="contents" role="status">
    <span className="sr-only">Loading…</span>
    {children}
  </div>
)

const storage = () => {
  try {
    return typeof window === "undefined" ? undefined : window.localStorage
  } catch {
    // Storage blocked (a private window, site data off): every page gets the default shape.
    return undefined
  }
}

const read = (key: string) => {
  try {
    return storage()?.getItem(key) ?? null
  } catch {
    return null
  }
}

/** Keep a page's shape (as JSON) for its next skeleton; nothing when the browser keeps nothing. */
export const rememberShape = (key: string, json: string) => {
  try {
    storage()?.setItem(key, json)
  } catch {
    // Full or blocked: the next skeleton has the default shape.
  }
}

const noSubscription = () => () => undefined

/**
 * The page's last shape, `undefined` in the prerendered page (which cannot know it): a skeleton is drawn only once
 * it is known, rather than with a guess that the right one then replaces.
 */
export const useRememberedShape = <A,>(key: string, parse: (text: string | null) => A): A | undefined => {
  const text = useSyncExternalStore(
    noSubscription,
    () => read(key),
    () => undefined
  )
  return useMemo(() => (text === undefined ? undefined : parse(text)), [text, parse])
}

const heightsKey = (key: string) => `${key}:heights`

/**
 * Keep the heights of the page's blocks (`data-skeleton`) and the window's width, after every render once `active`
 * (the page laid out), written only when one changed: the next skeleton at this width takes them as they were last.
 */
export const useRememberHeights = (key: string, active: boolean) => {
  const written = useRef<string | undefined>(undefined)
  useEffect(() => {
    if (!active) return
    const heights = Object.fromEntries(
      Array.from(document.querySelectorAll<HTMLElement>("main [data-skeleton]"), (element) => [
        element.dataset["skeleton"] ?? "",
        // Whole pixels: a value a little wider or narrower is not worth a write every poll.
        Math.round(element.getBoundingClientRect().height)
      ])
    )
    const json = JSON.stringify({ width: window.innerWidth, heights })
    if (json === written.current) return
    written.current = json
    rememberShape(heightsKey(key), json)
  })
}

/** The blocks' heights the page had last, for its skeleton. */
export const useRememberedHeights = (key: string) => useRememberedShape(heightsKey(key), parseHeights)

/**
 * A skeleton block as tall as the page's was at this window width, its rows cut off or left short to fit; nothing
 * when it was measured at another width (or never), so the rows' own heights count.
 */
const blockStyle = (stored: BlockHeights | undefined, block: string): CSSProperties | undefined => {
  const height = typeof window === "undefined" ? undefined : heightAt(stored, window.innerWidth, block)
  return height === undefined ? undefined : { height, overflow: "hidden" }
}

const times = (count: number) => Array.from({ length: count }, (_, index) => index)

/** Bar widths that differ from row to row, so the placeholder reads as a list rather than a grid of equal blocks. */
const widths = ["w-28", "w-36", "w-24", "w-32", "w-40"] as const
const width = (index: number): string => widths[index % widths.length] ?? "w-32"

/** A card's header row as the page has it: a title, and room for a link or buttons. */
const CardTop = ({ title, right }: { readonly title: string; readonly right?: ReactNode }) => (
  <div className="flex items-center justify-between gap-2 border-b px-5 py-4">
    <h2 className="leading-none font-semibold text-muted-foreground">{title}</h2>
    {right}
  </div>
)

/** The Status tab before its first layout: the alarm banner, the four overview cards, the devices and the events. */
export const StatusSkeleton = ({
  shape,
  heights
}: {
  readonly shape: StatusShape
  readonly heights: BlockHeights | undefined
}) => (
  <Loading>
    {shape.alarms === 0 ? null : (
      <div
        className="flex flex-col gap-1 rounded-xl border bg-muted/40 px-4 py-3 text-sm"
        style={blockStyle(heights, "alarms")}
      >
        <p className="font-semibold">
          <Bar className="w-28" />
        </p>
        <ul className="flex flex-col gap-0.5">
          {times(shape.alarms).map((index) => (
            <li key={index}>
              <Bar className={cn(width(index), "sm:w-64")} />
            </li>
          ))}
        </ul>
      </div>
    )}
    {shape.devices === 0 ? null : (
      <>
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4" style={blockStyle(heights, "overview")}>
          {["Broker", "Devices", "Buffer", "Machine"].map((label) => (
            <Card key={label}>
              <CardHeader>
                <div className="flex items-center justify-between gap-2">
                  <CardDescription>{label}</CardDescription>
                </div>
                <CardTitle className="text-2xl">
                  <Bar className="w-28" />
                </CardTitle>
                <CardDescription>
                  <Bar className="w-36" />
                </CardDescription>
              </CardHeader>
            </Card>
          ))}
        </div>
        <Card className="gap-0 py-0" style={blockStyle(heights, "devices")}>
          <CardTop
            right={
              <span className="text-sm">
                <Bar className="w-20" />
              </span>
            }
            title="Devices"
          />
          <ul className="divide-y">
            {times(shape.devices).map((index) => (
              <li
                className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1 px-5 py-3 sm:grid-cols-[minmax(0,1fr)_auto_auto_auto]"
                key={index}
              >
                <div className="min-w-0">
                  <p className="font-mono text-sm">
                    <Bar className={width(index)} />
                  </p>
                  <p className="text-xs">
                    <Bar className="w-40" />
                  </p>
                </div>
                <span className="hidden text-sm sm:block">
                  <Bar className="w-14" />
                </span>
                {/* A badge: text-xs between a border and py-0.5. */}
                <span className="justify-self-end rounded-md border border-transparent py-0.5 text-xs">
                  <Bar className="w-8" />
                </span>
                <span aria-hidden="true" className="hidden text-muted-foreground/40 sm:block">
                  →
                </span>
                {/* The values: a name and a monospaced value each, on one baseline, as tall as the row's are. */}
                <ul className="col-span-full flex min-w-0 gap-x-4 overflow-hidden text-sm">
                  {times(3).map((value) => (
                    <li className="flex items-baseline gap-1" key={value}>
                      <span>
                        <Bar className={width(index + value)} />
                      </span>
                      <span className="font-mono">
                        <Bar className="w-10" />
                      </span>
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        </Card>
      </>
    )}
    <Card className="gap-0 py-0" style={blockStyle(heights, "events")}>
      {/* "Show all" is there once something happened: as tall as the text-sm line it is. */}
      <CardTop
        right={
          shape.events === 0 ? undefined : (
            <span className="text-sm">
              <Bar className="w-20" />
            </span>
          )
        }
        title="Recent events"
      />
      <ul className="flex flex-col px-3 py-3 text-sm">
        {times(Math.max(1, shape.events)).map((index) => (
          <li className="flex items-start gap-2 px-2 py-1" key={index}>
            <span aria-hidden="true" className="mt-1.5 size-2 shrink-0 rounded-full bg-muted" />
            <span className="shrink-0 font-mono text-xs leading-5">
              <Bar className="w-14" />
            </span>
            <span className="min-w-0 flex-1">
              <Bar className={cn(width(index + 2), "sm:w-72")} />
            </span>
          </li>
        ))}
      </ul>
    </Card>
  </Loading>
)

/** The Settings tab before the config and whether it may edit have come: its cards, then the Devices table. */
export const SettingsSkeleton = ({
  shape,
  heights
}: {
  readonly shape: SettingsShape
  readonly heights: BlockHeights | undefined
}) => (
  <Loading>
    {shape.notice ? (
      <div className="grid max-w-3xl gap-2 text-sm" style={blockStyle(heights, "notice")}>
        <div className="rounded-md border px-3 py-2">
          <p>
            <Bar className="w-full sm:w-96" />
          </p>
          <p className="mt-1">
            <Bar className="w-64" />
          </p>
        </div>
      </div>
    ) : null}
    <div className="grid gap-4 md:grid-cols-2" style={blockStyle(heights, "cards")}>
      {shape.cards.map((card, index) => (
        <Card key={index} style={blockStyle(heights, `card-${index}`)}>
          <CardHeader className="flex items-center justify-between gap-2">
            <CardTitle>
              <Bar className="w-20" />
            </CardTitle>
          </CardHeader>
          <CardContent>
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-6 gap-y-2 text-sm">
              {times(card.rows).map((row) => (
                <div className="contents" key={row}>
                  <dt>
                    <Bar className={width(row)} />
                  </dt>
                  <dd className="text-right">
                    <Bar className={width(row + 3)} />
                  </dd>
                </div>
              ))}
            </dl>
            {card.advanced ? (
              <p className="mt-3 text-sm">
                <Bar className="w-16" />
              </p>
            ) : null}
          </CardContent>
        </Card>
      ))}
    </div>
    <Card className="gap-0 py-0" style={blockStyle(heights, "devices")}>
      <div className="flex flex-wrap items-center justify-between gap-2 border-b px-5 py-4">
        <h2 className="leading-none font-semibold text-muted-foreground">Devices</h2>
        {shape.canEdit ? (
          // The four buttons, as tall as they are (h-8) and as wide, so they wrap where they do on a phone.
          <div className="flex flex-wrap gap-2 sm:-my-2">
            {["w-36", "w-36", "w-36", "w-36"].map((button, index) => (
              <span className={cn("h-8 animate-pulse rounded-md border bg-muted/40", button)} key={index} />
            ))}
          </div>
        ) : null}
      </div>
      {shape.devices === 0 ? (
        <p className="p-5 text-sm">
          <Bar className="w-72" />
        </p>
      ) : (
        <Table>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead className="pl-5">Device</TableHead>
              <TableHead className="hidden sm:table-cell">Address</TableHead>
              <TableHead className="hidden text-right sm:table-cell">Read every</TableHead>
              <TableHead className="text-right">Points</TableHead>
              <TableHead className="hidden lg:table-cell">Other settings</TableHead>
              {shape.canEdit ? <TableHead className="pr-2 sm:pr-5" /> : null}
            </TableRow>
          </TableHeader>
          <TableBody>
            {times(shape.devices).map((index) => (
              <TableRow className="hover:bg-transparent" key={index}>
                <TableCell className="pl-5">
                  <p className="font-mono">
                    <Bar className={width(index)} />
                  </p>
                  <p className="text-xs">
                    <Bar className="w-20" />
                  </p>
                </TableCell>
                <TableCell className="hidden font-mono text-xs sm:table-cell">
                  <Bar className="w-32" />
                </TableCell>
                <TableCell className="hidden text-right sm:table-cell">
                  <Bar className="w-10" />
                </TableCell>
                <TableCell className="text-right">
                  <Bar className="w-6" />
                </TableCell>
                <TableCell className="hidden text-xs lg:table-cell">
                  <Bar className="w-48" />
                </TableCell>
                {shape.canEdit ? (
                  <TableCell className="pr-2 text-right sm:pr-5">
                    {/* The Edit button: size sm. */}
                    <span className="inline-block h-8 w-12 align-middle" />
                  </TableCell>
                ) : null}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </Card>
  </Loading>
)

/**
 * A list page's table before its rows come: the page's own column widths and header (`head`), and `rows` rows of the
 * list's row height with a bar in each of the `cells` (their classes hide them where the header's cells hide).
 */
export const TableSkeleton = ({
  head,
  cells,
  rows,
  rowHeight
}: {
  readonly head: ReactNode
  readonly cells: ReadonlyArray<string>
  readonly rows: number
  readonly rowHeight: number
}) => (
  <Loading>
    <Card className="py-0">
      <CardContent className="px-0">
        <Table className="table-fixed">
          {head}
          <TableBody>
            {times(rows).map((row) => (
              <TableRow className="hover:bg-transparent" key={row} style={{ height: rowHeight }}>
                {cells.map((cell, index) => (
                  <TableCell className={cell} key={index}>
                    <Bar className={cn(index === 0 ? width(row) : "w-16", "max-w-full")} />
                  </TableCell>
                ))}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  </Loading>
)
