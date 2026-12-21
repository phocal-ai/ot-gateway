"use client"

/**
 * The points page: every configured point in one list, to find one by what it is called, where it is read or what
 * it means (Brick, Haystack), with its live value and its device's health. A click opens the point in a panel with
 * its history and configuration.
 * Read-only. The catalog (`/api/points`) is asked for once; values follow the shared status poll. The filter and
 * the open point live in the URL, so a view can be linked.
 */
import type { DeviceStatus, PointInfo } from "@ot-gateway/api"
import { useSearchParams } from "next/navigation"
import { type KeyboardEvent, type MouseEvent, Suspense, useEffect, useMemo, useRef, useState } from "react"
import { useCatalog } from "@/components/catalog"
import { useGateway, useListCount } from "@/components/gateway-shell"
import { statusOf, useValues } from "@/components/live"
import { NoDevicesYet } from "@/components/no-devices"
import { MiddleCut } from "@/components/middle-cut"
import { PointSheet } from "@/components/point-sheet"
import { PointRead, PointValue } from "@/components/point-value"
import { Badge } from "@/components/ui/badge"
import { Card, CardContent } from "@/components/ui/card"
import { Combobox, type ComboboxOption } from "@/components/ui/combobox"
import { TableSkeleton } from "@/components/skeleton"
import { StickyBar } from "@/components/sticky-bar"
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
  devicesById,
  devicesOf,
  filterFromSearch,
  filterToSearch,
  equipIsDevice,
  equipOf,
  type LivePoint,
  matches,
  type PointFilter,
  pointKey,
  pointTitle
} from "@/lib/points"
import { alarmWhen, pointFreshness, readsOnChange } from "@/lib/glance"
import { clockTime, failureLabel, type Freshness, freshness, protocolName } from "@/lib/status"
import { canMorph, withTransition } from "@/lib/transition"
import { useWindowRows } from "@/lib/virtual"

/** A row's height before the first one is measured (`h-14` and its border): spacers are sized from it. */
const ROW_HEIGHT = 57

/**
 * The table's column widths and header, for the rows and for the skeleton before them. The widths are on columns
 * rather than on the header's cells: the header's corners (its ::before and ::after) keep a fixed table from reading
 * widths off its first row.
 */
const PointsHead = ({
  connection = true,
  equipment = true
}: {
  readonly connection?: boolean
  readonly equipment?: boolean
}) => (
  <>
    <colgroup>
      {/* The point's name takes what the others leave, so they stay as narrow as their content allows: a name next
          to its writable badge is the first thing cut. The value fits "12,345,678.9 kWh" with its unit. The
          connection and the source wait for wider screens, so a tablet keeps room for the name; how a point publishes
          is in its panel. */}
      <col />
      <col className={connection ? "hidden lg:table-column lg:w-36" : "hidden"} />
      <col className={equipment ? "hidden md:table-column md:w-28 lg:w-32" : "hidden"} />
      <col className="w-40 sm:w-44" />
      <col className="hidden sm:table-column sm:w-32" />
      <col className="hidden xl:table-column xl:w-52" />
    </colgroup>
    <TableHeader className="sticky-table-head">
      <TableRow aria-rowindex={1} className="hover:bg-transparent">
        <TableHead className="pl-4">Point</TableHead>
        {/* The device a point is read through (the controller or meter the gateway talks to), then the machine it
            belongs to, which is that device itself unless one controller runs several. */}
        <TableHead className={connection ? "hidden lg:table-cell" : "hidden"}>Connection</TableHead>
        <TableHead className={equipment ? "hidden md:table-cell" : "hidden"}>Equipment</TableHead>
        <TableHead className="text-right">Value</TableHead>
        <TableHead className="hidden text-right sm:table-cell">Read</TableHead>
        <TableHead className="hidden pr-4 xl:table-cell">Source</TableHead>
      </TableRow>
    </TableHeader>
  </>
)

/** The skeleton's cells, hidden where the header's are: Connection and Equipment also when the filter names them. */
const skeletonCells = (connection: boolean, equipment: boolean) => [
  "pl-4",
  connection ? "hidden lg:table-cell" : "hidden",
  equipment ? "hidden md:table-cell" : "hidden",
  "text-right",
  "hidden text-right sm:table-cell",
  "hidden pr-4 xl:table-cell"
]

/** Rows the skeleton draws: a screen's worth; the list below it is the page's end, so their count moves nothing. */
const SKELETON_ROWS = 12

/** The filter and the open point: from the URL (a link, or the status page's device rows), written back on change. */
const useUrlState = () => {
  const params = useSearchParams()
  const search = params.toString()
  const [state, setState] = useState(() => filterFromSearch(search))
  // A link to this page while it is open (the Points tab, a device row) changes the URL under it: follow it.
  useEffect(() => {
    setState((current) =>
      filterToSearch(current.filter, current.open).slice(1) === search ? current : filterFromSearch(search)
    )
  }, [search])
  const update = (next: { readonly filter: PointFilter; readonly open?: string }) => {
    setState(next)
    window.history.replaceState(null, "", `${window.location.pathname}${filterToSearch(next.filter, next.open)}`)
  }
  return [state, update] as const
}

const healthDot = {
  live: "bg-success",
  starting: "bg-muted-foreground/40",
  late: "bg-warning",
  failing: "bg-destructive"
} as const

const healthLabel = (state: Freshness) =>
  state._tag === "live"
    ? "device answering"
    : state._tag === "starting"
      ? "device starting"
      : state._tag === "late"
        ? "device late: no answer for a few intervals"
        : `device failing: ${failureLabel(state.reason)}`

/** A device's health, as a dot with its reason on hover; grey until the first status. */
const HealthDot = ({ device, now }: { readonly device: DeviceStatus | undefined; readonly now: number }) => {
  if (device === undefined) return <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-muted" />
  const state = freshness(device, now)
  return (
    <span
      aria-label={healthLabel(state)}
      className={`size-2 shrink-0 rounded-full ${healthDot[state._tag]}`}
      role="img"
      title={healthLabel(state)}
    />
  )
}

/**
 * A point's machine: its name, or, when the device is the machine (a heat pump read on its own), the device's id, in
 * mono as ids always are.
 */
const EquipmentName = ({ point }: { readonly point: PointInfo }) => {
  if (equipIsDevice(point))
    return (
      <span className="flex min-w-0 font-mono text-muted-foreground" title={point.device}>
        <MiddleCut text={point.device} />
      </span>
    )
  const equip = equipOf(point)
  return (
    <span
      className="block truncate text-muted-foreground"
      title={`${equip.name} (${equip.id})${equip.brick === undefined ? "" : ` · ${equip.brick}`}`}
    >
      {equip.name}
    </span>
  )
}

const pointCount = (count: number) => `${formatNumber(count)} ${count === 1 ? "point" : "points"}`

const PointsList = () => {
  const load = useGateway()
  const catalogLoad = useCatalog(statusOf(load)?.configSince)
  const [{ filter: asked, open }, setUrlState] = useUrlState()
  const [morph, setMorph] = useState(false)
  const status = statusOf(load)
  const unreachable = load._tag === "unreachable"
  const deviceHealth = useMemo(() => devicesById(status), [status])
  const catalog = catalogLoad._tag === "ok" ? catalogLoad.catalog : undefined
  const now = status?.now ?? Date.now()
  const devices = useMemo(() => (catalog === undefined ? [] : devicesOf(catalog)), [catalog])
  // A link to a device the config no longer has (renamed, removed) shows every device rather than nothing.
  // So does a link to equipment its device no longer runs: then the whole device.
  const filter = useMemo(() => {
    const device = devices.find((each) => each.id === asked.device)
    if (device === undefined)
      return asked.device === "" && asked.equip === "" ? asked : { ...asked, device: "", equip: "" }
    return asked.equip === "" || device.equipment.some((piece) => piece.equip.id === asked.equip)
      ? asked
      : { ...asked, equip: "" }
  }, [asked, devices])
  const filtered = filter.query !== "" || filter.device !== ""
  // A connection, then the equipment it runs: AHU 2 is found by its own name, under the controller it is read through.
  const deviceOptions = useMemo((): ReadonlyArray<ComboboxOption> => {
    const total = devices.reduce((sum, device) => sum + device.points, 0)
    return [
      { value: "", label: "All connections", detail: pointCount(total) },
      ...devices.flatMap((device) => {
        const health = deviceHealth.get(device.id)
        return [
          {
            value: device.id,
            label: device.id,
            detail: pointCount(device.points),
            leading: <HealthDot device={health} now={now} />,
            keywords: [
              health === undefined ? "" : protocolName[health.protocol],
              ...device.equipment.map((piece) => piece.equip.name)
            ].join(" ")
          },
          ...device.equipment.map((piece) => ({
            value: `${device.id}/${piece.equip.id}`,
            label: piece.equip.name,
            detail: `on ${device.id} · ${pointCount(piece.points)}`,
            leading: <span aria-hidden="true" className="size-2 shrink-0" />,
            keywords: [piece.equip.id, piece.equip.brick ?? ""].join(" ")
          }))
        ]
      })
    ]
  }, [devices, deviceHealth, now])
  const pickValue = filter.equip === "" ? filter.device : `${filter.device}/${filter.equip}`
  const found = useMemo(
    () => (catalog === undefined ? [] : catalog.points.filter((point) => matches(point, filter))),
    [catalog, filter]
  )
  useListCount(catalog?.points.length, filtered ? found.length : undefined, "point")
  const opened = open === undefined ? undefined : catalog?.points.find((point) => pointKey(point) === open)
  const openedIndex = opened === undefined ? -1 : found.indexOf(opened)
  const { body, range, rowHeight, reveal } = useWindowRows(found.length, ROW_HEIGHT)
  const rows = found.slice(range.start, range.end)
  // Values only for the rows drawn and the open point: not every point's, every poll.
  const readings = useValues(
    useMemo(() => [...rows.map(pointKey), ...(open === undefined ? [] : [open])], [rows, open])
  )
  const live = (point: PointInfo): LivePoint => ({
    value: readings.get(pointKey(point)),
    device: deviceHealth.get(point.device)
  })

  // The row to focus once it is drawn: after the panel closes, or ↑/↓ moved past the drawn rows.
  const focusRow = useRef<number | undefined>(undefined)
  const focusPending = () => {
    if (focusRow.current === undefined) return
    const row = body.current?.querySelector<HTMLElement>(`[data-row="${focusRow.current}"]`)
    if (row === null || row === undefined) return
    row.focus({ preventScroll: true })
    focusRow.current = undefined
  }
  useEffect(focusPending)
  const focusIndex = (index: number) => {
    focusRow.current = index
    reveal(index)
    focusPending()
  }

  const setFilter = (next: Partial<PointFilter>) => {
    setUrlState({ filter: { ...filter, ...next }, ...(open === undefined ? {} : { open }) })
  }
  const setOpen = (key: string | undefined) => setUrlState({ filter, ...(key === undefined ? {} : { open: key }) })

  /** Open a point: the panel slides in (a view transition where the browser has them). */
  const openPoint = (key: string) => {
    setMorph(canMorph())
    withTransition(() => setOpen(key))
  }

  /**
   * Close the panel: it slides out, and focus lands on the row of the point it showed, not on the one that opened
   * it, so the keyboard carries on from the point last seen.
   */
  const closePoint = () => {
    const index = openedIndex
    withTransition(() => setOpen(undefined), {
      updated: () => {
        if (index >= 0) focusIndex(index)
      }
    })
  }

  /** The next or previous listed point, in the open panel, without a transition: stepping should feel instant. */
  const step = (delta: 1 | -1) => {
    const next = found[openedIndex + delta]
    if (next === undefined) return
    setOpen(pointKey(next))
    reveal(openedIndex + delta)
  }

  /** A row opens its point on a click, Enter or Space; ↑/↓ (Home/End) move between rows, drawn or not. */
  const onRow = (key: string, index: number) => ({
    onClick: (event: MouseEvent) => {
      if (event.metaKey || event.ctrlKey) return
      openPoint(key)
    },
    onKeyDown: (event: KeyboardEvent) => {
      const target =
        event.key === "ArrowDown"
          ? index + 1
          : event.key === "ArrowUp"
            ? index - 1
            : event.key === "Home"
              ? 0
              : event.key === "End"
                ? found.length - 1
                : undefined
      if (target !== undefined) {
        event.preventDefault()
        focusIndex(Math.min(Math.max(target, 0), found.length - 1))
        return
      }
      if (event.key !== "Enter" && event.key !== " ") return
      event.preventDefault()
      openPoint(key)
    }
  })

  const controls = (
    <StickyBar>
      <div className="flex flex-wrap items-center gap-3">
        <div className="relative min-w-0 flex-1 basis-64">
          <input
            aria-label="Search points"
            // The browser's own clear button is hidden for the Reset beside it, in the page's colours.
            className={`h-9 w-full rounded-md border bg-background px-3 text-base outline-none focus-visible:ring-2 md:text-sm focus-visible:ring-ring [&::-webkit-search-cancel-button]:appearance-none ${filter.query === "" ? "" : "pr-20"}`}
            onChange={(event) => setFilter({ query: event.target.value })}
            placeholder="Search by id, name, topic, register, Brick class…"
            type="search"
            value={filter.query}
          />
          {filter.query === "" ? null : (
            <button
              className="absolute top-1/2 right-1.5 flex -translate-y-1/2 items-center gap-1 rounded px-1.5 py-0.5 text-xs hover:bg-muted"
              onClick={() => setFilter({ query: "" })}
              type="button"
            >
              <span aria-hidden="true">✕</span>
              Reset
            </button>
          )}
        </div>
        <Combobox
          className="w-full sm:w-56"
          emptyText="No connection or equipment found."
          label="Connection or equipment"
          onChange={(picked) => {
            // "device/equip": a device id is one topic level, so it has no "/"; the equipment's id is the rest.
            const slash = picked.indexOf("/")
            setFilter(
              slash < 0
                ? { device: picked, equip: "" }
                : { device: picked.slice(0, slash), equip: picked.slice(slash + 1) }
            )
          }}
          options={deviceOptions}
          searchPlaceholder="Search connections and equipment…"
          value={pickValue}
        />
      </div>
    </StickyBar>
  )
  // The controls from the start (the device list fills in when the catalog comes), the rows' skeleton until then.
  if (catalog === undefined)
    return catalogLoad._tag === "failed" ? (
      <>
        {controls}
        <p className="text-muted-foreground">The gateway does not answer: {catalogLoad.message}</p>
      </>
    ) : (
      <>
        {controls}
        <TableSkeleton
          cells={skeletonCells(filter.device === "", filter.equip === "")}
          head={<PointsHead connection={filter.device === ""} equipment={filter.equip === ""} />}
          rowHeight={ROW_HEIGHT}
          rows={SKELETON_ROWS}
        />
      </>
    )
  return (
    <>
      {controls}
      <Card className="py-0">
        <CardContent className="px-0">
          {found.length === 0 ? (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 p-6 text-sm text-muted-foreground">
              {catalog.points.length === 0 ? <NoDevicesYet /> : <p>No point matches.</p>}
              {filtered ? (
                <button
                  className="touch-target font-medium text-foreground underline-offset-4 hover:underline"
                  onClick={() => setFilter({ query: "", device: "", equip: "" })}
                  type="button"
                >
                  Clear filters
                </button>
              ) : null}
            </div>
          ) : (
            <Table
              aria-rowcount={found.length + 1}
              // Fixed columns: the rows drawn change as the list scrolls or filters, and the values every two seconds;
              // sized by their content, the columns would change width with them and move the whole table sideways.
              className="table-fixed"
              containerClassName={stickyTableContainer}
            >
              {/* Sticks right below the search and filters, so a long list keeps its column names, with the card's
                  rounded top edge (`.sticky-table-head` in globals.css). */}
              {/* One connection or machine picked: every row would repeat it, and the filter names it. */}
              <PointsHead connection={filter.device === ""} equipment={filter.equip === ""} />
              <TableBody ref={body}>
                {range.start === 0 ? null : <tr aria-hidden="true" style={{ height: range.start * rowHeight }} />}
                {rows.map((point, offset) => {
                  const index = range.start + offset
                  const key = pointKey(point)
                  const current = live(point)
                  const read = pointFreshness(point, current, now, unreachable)
                  return (
                    <TableRow
                      aria-rowindex={index + 2}
                      aria-selected={key === open}
                      className="h-14 cursor-pointer focus-visible:-outline-offset-2 aria-selected:bg-muted"
                      data-row={index}
                      key={key}
                      tabIndex={0}
                      {...onRow(key, index)}
                    >
                      <TableCell className="pl-4">
                        <div className="flex items-center gap-2">
                          <HealthDot device={current?.device} now={now} />
                          <span className="truncate" title={pointTitle(point)}>
                            {pointTitle(point)}
                          </span>
                          {point.writable ? (
                            <Badge className="shrink-0" variant="outline">
                              writable
                            </Badge>
                          ) : null}
                        </div>
                        {/* Until the Connection column shows, the device leads the id, cut first, so points of devices
                            that share a start still differ. */}
                        <p className="flex min-w-0 pl-4 text-xs text-muted-foreground" title={key}>
                          <MiddleCut className="font-mono lg:hidden" keep={4} text={`${point.device}/`} />
                          <span className="max-w-full shrink-0 truncate font-mono">{point.id}</span>
                          {point.brick === undefined ? null : (
                            // whitespace-pre keeps the space before the dot, a plain one, in the row's accessible name too.
                            <span className="min-w-0 overflow-hidden text-ellipsis whitespace-pre">{` · ${point.brick}`}</span>
                          )}
                        </p>
                      </TableCell>
                      <TableCell
                        className={`hidden font-mono text-muted-foreground ${filter.device === "" ? "lg:table-cell" : ""}`}
                      >
                        {/* Cut in the middle: devices that share a start ("vav-box-floor-…") differ at the end. */}
                        <span className="flex min-w-0" title={point.device}>
                          <MiddleCut text={point.device} />
                        </span>
                      </TableCell>
                      <TableCell className={`hidden ${filter.equip === "" ? "md:table-cell" : ""}`}>
                        <EquipmentName point={point} />
                      </TableCell>
                      <TableCell className="truncate text-right font-mono tabular-nums">
                        <PointValue
                          alarm={alarmWhen(point)}
                          now={now}
                          stale={read._tag === "stale"}
                          onChange={readsOnChange(point)}
                          unit={point.unit}
                          value={current.value}
                        />
                      </TableCell>
                      <TableCell
                        className="hidden truncate text-right text-muted-foreground tabular-nums sm:table-cell"
                        title={read._tag === "none" ? undefined : clockTime(read.ts, now)}
                      >
                        <PointRead now={now} short state={read} />
                      </TableCell>
                      <TableCell
                        className="hidden truncate pr-4 font-mono text-xs text-muted-foreground xl:table-cell"
                        title={point.source}
                      >
                        {point.source}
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
      {opened === undefined ? null : (
        <PointSheet
          live={live(opened)}
          morph={morph}
          now={now}
          onClose={closePoint}
          onStep={step}
          point={opened}
          since={status?.since}
          unreachable={unreachable}
          position={openedIndex < 0 ? undefined : { index: openedIndex + 1, total: found.length }}
        />
      )}
    </>
  )
}

/** `useSearchParams` needs a Suspense boundary in a static export: the prerendered page shows its fallback. */
const PointsPage = () => (
  <Suspense fallback={null}>
    <PointsList />
  </Suspense>
)

export default PointsPage
