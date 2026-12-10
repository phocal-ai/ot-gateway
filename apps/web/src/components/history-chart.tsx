"use client"
/**
 * One point's history: the average as a line, the range of its reads in each bucket as a band behind it, on one
 * axis. Hovering shows a crosshair and the bucket's time, average, range and reads. A gap where the device did not
 * answer breaks the line instead of bridging it, and a muted band behind the break says why where it is known (the
 * device was failing, the reads came back with a restart of the gateway), also in a line under the chart and on hover.
 * A point read on change of value has no reads while it keeps still: that is no gap, and its line holds its value as
 * steps up to its next change (and on to the end while its device answers).
 *
 * The axis always spans the range chosen (15 min is 15 minutes, 1 h an hour): a gateway that started within it has no
 * history before its start, and that stretch is hatched and labelled "no history" rather than cropped away. An on/off
 * point lists its latest switches under the chart (from the history's `changes`), the rest behind "more".
 */
import type { HistoryBucket, HistorySeries } from "@ot-gateway/api"
import { useEffect, useId, useRef, useState } from "react"
import { formatNumber } from "@/lib/format"
import {
  historyFrom,
  bucketSpan,
  chartGaps,
  type Failure,
  gapAt,
  gapSentence,
  heldUntil,
  lineValue,
  nearest,
  segments,
  type Switch,
  switchTimes,
  timeLabel,
  timeTicks,
  valueTicks
} from "@/lib/history"
import { clockTime, duration, formatValue, unitLabel } from "@/lib/status"

const HEIGHT = 150
// Room at the top for the unit over the value axis.
const margin = { top: 20, right: 12, bottom: 22, left: 48 }
/** Gaps the line under the chart names, newest first; the rest are counted. */
const GAPS_LISTED = 3
/** Switches of an on/off point listed under the chart, newest first; the rest open with "more". */
const SWITCHES_LISTED = 4

/** The element's width, following resizes. */
const useWidth = () => {
  const ref = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(0)
  useEffect(() => {
    const element = ref.current
    if (element === null) return
    const observer = new ResizeObserver(([entry]) => setWidth(entry?.contentRect.width ?? 0))
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  return [ref, width] as const
}

const format = (value: number, boolean: boolean) =>
  boolean ? `${Math.round(value * 100)} % on` : formatNumber(Number(value.toPrecision(4)))

export const HistoryChart = ({
  series,
  unit,
  boolean,
  label,
  startedAt,
  device,
  failures,
  cov = false,
  readGapMs
}: {
  readonly series: HistorySeries
  readonly unit: string | undefined
  readonly boolean: boolean
  readonly label: string
  /** When the gateway started (its `since`): a history that begins there has "no history" before it (`historyFrom`). */
  readonly startedAt: number | undefined
  /** The point's device, to say which one was not answering in a gap. */
  readonly device: string
  /** The device's failures in this run of the gateway (from its events): a gap while it failed says so. */
  readonly failures: ReadonlyArray<Failure>
  /** The point comes on change of value (`PointInfo.cov`): a stretch without reads while its device answers is no gap. */
  readonly cov?: boolean
  /** How far apart two reads may be before the stretch is a gap (`readGapMs` of the device's poll interval). */
  readonly readGapMs?: number | undefined
}) => {
  const [ref, width] = useWidth()
  const [hover, setHover] = useState<number | undefined>(undefined)
  const hatch = useId()
  const { buckets, stepMs, to } = series
  // The axis spans the whole range asked for; reads begin at `readsFrom` (the gateway's start, when its history
  // begins there), and the stretch before it is marked "no history".
  const from = series.from
  const readsFrom = historyFrom(series, startedAt)
  const lows = buckets.map((bucket) => bucket.min)
  const highs = buckets.map((bucket) => bucket.max)
  const ticks = boolean ? [0, 1] : valueTicks(Math.min(...lows), Math.max(...highs))
  const yMin = ticks[0] ?? 0
  const yMax = ticks.at(-1) ?? 1
  const plotWidth = Math.max(0, width - margin.left - margin.right)
  const x = (t: number) => margin.left + ((t + stepMs / 2 - from) / (to - from)) * plotWidth
  const y = (value: number) =>
    margin.top + ((yMax - value) / (yMax - yMin || 1)) * (HEIGHT - margin.top - margin.bottom)
  const time = timeTicks(from, to)
  const gaps = chartGaps(series, readsFrom, { startedAt, failures, cov, readGapMs })
  // On change of value the line holds across a stretch without reads (only a gap breaks it), as steps; the band of
  // each bucket's range stays where reads are.
  const runs = segments(buckets, stepMs, cov ? gaps : undefined)
  const stepped = boolean || cov
  // A number that comes on change of value shows what it last was in each bucket, not the bucket's average.
  const value = (bucket: HistoryBucket) => lineValue(bucket, cov && !boolean)
  // The pointer's time is `hover` plus half a step (`hover` is a bucket's start, as `nearest` wants it).
  const hoveredGap = hover === undefined ? undefined : gapAt(gaps, hover + stepMs / 2)
  const hovered = hover === undefined || hoveredGap !== undefined ? undefined : nearest(buckets, hover)
  // A band covers the break in the line: from the last read before it to the first one after it (`chartGaps`: their
  // times where the buckets say them, else the edges of their buckets), inside the plot. `x` places a bucket's start
  // at its middle, so a moment `at` is `x(at - stepMs / 2)`. A gap split at the gateway's start does not overlap the
  // band before it.
  const plotLeft = margin.left
  const plotRight = width - margin.right
  const bands: Array<{ readonly left: number; readonly right: number }> = []
  for (const gap of gaps) {
    const left = Math.max(plotLeft, x(gap.from - stepMs / 2), bands.at(-1)?.right ?? plotLeft)
    const right = Math.min(plotRight, x(gap.to - stepMs / 2))
    bands.push({ left, right: Math.max(left, right) })
  }
  const listed = gaps.toReversed().slice(0, GAPS_LISTED)
  const units = unitLabel(unit)
  // The stretch before the first reads of this history: from the left edge to where the gateway started.
  const before = readsFrom > from ? { left: plotLeft, right: Math.max(plotLeft, x(readsFrom - stepMs / 2)) } : undefined
  const switches = boolean && series.changes !== undefined ? switchTimes(series.changes.list, to) : undefined

  return (
    <div ref={ref} className="relative">
      {buckets.length === 0 ? (
        <p className="flex h-[150px] items-center justify-center text-sm text-muted-foreground">
          No reads in this range yet.
        </p>
      ) : width === 0 ? (
        <div className="h-[150px]" />
      ) : (
        <svg
          aria-label={`${label}: ${buckets.length} buckets, ${format(yMin, boolean)} to ${format(yMax, boolean)}`}
          className="block touch-none select-none"
          height={HEIGHT}
          onPointerLeave={() => setHover(undefined)}
          onPointerMove={(event) => {
            const box = event.currentTarget.getBoundingClientRect()
            const fraction = (event.clientX - box.left - margin.left) / plotWidth
            const at = from + fraction * (to - from)
            setHover(fraction < 0 || fraction > 1 || at < readsFrom ? undefined : at - stepMs / 2)
          }}
          role="img"
          width={width}
        >
          <defs>
            <pattern height={6} id={hatch} patternTransform="rotate(45)" patternUnits="userSpaceOnUse" width={6}>
              <line stroke="var(--muted-foreground)" strokeOpacity={0.25} strokeWidth={2} x1={0} x2={0} y1={0} y2={6} />
            </pattern>
          </defs>
          {before === undefined ? null : (
            <g>
              <rect
                fill={`url(#${hatch})`}
                height={HEIGHT - margin.top - margin.bottom}
                width={before.right - before.left}
                x={before.left}
                y={margin.top}
              />
              {before.right - before.left < 64 ? null : (
                <text
                  className="fill-muted-foreground text-[11px]"
                  textAnchor="middle"
                  x={(before.left + before.right) / 2}
                  y={margin.top + (HEIGHT - margin.top - margin.bottom) / 2 + 4}
                >
                  no history
                </text>
              )}
            </g>
          )}
          {boolean || units === "" ? null : (
            <text className="fill-muted-foreground text-[11px]" textAnchor="end" x={margin.left - 6} y={11}>
              {units}
            </text>
          )}
          {bands.map((band, index) => (
            <rect
              fill="var(--muted-foreground)"
              fillOpacity={0.1}
              height={HEIGHT - margin.top - margin.bottom}
              key={gaps[index]?.from}
              width={band.right - band.left}
              x={band.left}
              y={margin.top}
            />
          ))}
          {ticks.map((tick) => (
            <g key={tick}>
              <line stroke="var(--border)" x1={margin.left} x2={width - margin.right} y1={y(tick)} y2={y(tick)} />
              <text
                className="fill-muted-foreground text-[11px] tabular-nums"
                textAnchor="end"
                x={margin.left - 6}
                y={y(tick) + 4}
              >
                {boolean ? (tick === 1 ? "on" : "off") : formatNumber(tick)}
              </text>
            </g>
          ))}
          {time.ticks.map((tick) => (
            <text
              className="fill-muted-foreground text-[11px] tabular-nums"
              key={tick}
              textAnchor="middle"
              x={margin.left + ((tick - from) / (to - from)) * plotWidth}
              y={HEIGHT - 6}
            >
              {timeLabel(tick, time.step)}
            </text>
          ))}
          {runs.map((run) => {
            // A state, or a value sent on change, holds until the next bucket, so it is drawn as steps; a measurement
            // as a line. A value sent on change also holds after the run's last change, up to the next gap or the end.
            const line = run.map((bucket, index) =>
              index === 0
                ? `M${x(bucket.t)},${y(value(bucket))}`
                : stepped
                  ? `H${x(bucket.t)}V${y(value(bucket))}`
                  : `L${x(bucket.t)},${y(value(bucket))}`
            )
            const held = heldUntil(run, gaps, to, cov)
            const holds = held !== undefined && x(held - stepMs / 2) > x(run.at(-1)?.t ?? held)
            if (holds) line.push(`H${Math.min(plotRight, x(held - stepMs / 2))}`)
            return (
              <g key={run[0]?.t}>
                {boolean
                  ? null
                  : segments(run, stepMs).map((part) => (
                      <polygon
                        fill="var(--series-1)"
                        fillOpacity={0.14}
                        key={part[0]?.t}
                        points={[
                          ...part.map((bucket) => `${x(bucket.t)},${y(bucket.max)}`),
                          ...part.toReversed().map((bucket) => `${x(bucket.t)},${y(bucket.min)}`)
                        ].join(" ")}
                      />
                    ))}
                <path
                  d={line.join(" ")}
                  fill="none"
                  stroke="var(--series-1)"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                />
                {run.length === 1 && !holds ? (
                  <circle
                    cx={x(run[0]?.t ?? 0)}
                    cy={y(run[0] === undefined ? 0 : value(run[0]))}
                    fill="var(--series-1)"
                    r={3}
                  />
                ) : null}
              </g>
            )
          })}
          {hovered === undefined ? null : (
            <g pointerEvents="none">
              <line
                stroke="var(--muted-foreground)"
                strokeDasharray="3 3"
                x1={x(hovered.t)}
                x2={x(hovered.t)}
                y1={margin.top}
                y2={HEIGHT - margin.bottom}
              />
              <circle
                cx={x(hovered.t)}
                cy={y(value(hovered))}
                fill="var(--series-1)"
                r={4}
                stroke="var(--card)"
                strokeWidth={2}
              />
            </g>
          )}
        </svg>
      )}
      {before !== undefined && startedAt !== undefined ? (
        <p className="mt-1 flex items-baseline gap-1.5 text-xs text-muted-foreground">
          <span
            aria-hidden="true"
            className="inline-block size-2.5 shrink-0 rounded-[2px] bg-[repeating-linear-gradient(45deg,var(--muted-foreground)_0_1.5px,transparent_1.5px_4px)] opacity-50"
          />
          No history before {clockTime(startedAt, to)}: the gateway started then.
        </p>
      ) : null}
      {listed.length === 0 ? null : (
        <ul className="mt-1 grid gap-0.5 text-xs text-muted-foreground">
          {listed.map((gap) => (
            <li className="flex items-baseline gap-1.5" key={gap.from}>
              <span
                aria-hidden="true"
                className="inline-block size-2.5 shrink-0 rounded-[2px] bg-muted-foreground/20"
              />
              {gapSentence(gap, device, to)}
            </li>
          ))}
          {gaps.length > listed.length ? (
            <li className="pl-4">
              and {gaps.length - listed.length} earlier {gaps.length - listed.length === 1 ? "gap" : "gaps"}
            </li>
          ) : null}
        </ul>
      )}
      {switches === undefined ? (
        boolean && buckets.length > 0 ? (
          <p className="mt-1 text-xs text-muted-foreground">
            Switch times are kept for the last day: pick 24 h or less.
          </p>
        ) : null
      ) : (
        <SwitchList switches={switches} truncated={series.changes?.truncated === true} to={to} />
      )}
      {hoveredGap === undefined || hover === undefined ? null : (
        <div
          className="pointer-events-none absolute top-0 z-10 max-w-64 rounded-md border bg-card px-2.5 py-1.5 text-xs text-muted-foreground shadow-md"
          style={{ left: Math.min(Math.max(x(hover) + 10, 0), Math.max(0, width - 256)) }}
        >
          {gapSentence(hoveredGap, device, to)}
        </div>
      )}
      {hovered === undefined ? null : (
        <div
          className="pointer-events-none absolute top-0 z-10 rounded-md border bg-card text-card-foreground px-2.5 py-1.5 text-xs shadow-md"
          style={{
            left: Math.min(Math.max(x(hovered.t) + 10, 0), Math.max(0, width - 170)),
            minWidth: 150
          }}
        >
          <div className="text-muted-foreground tabular-nums">{bucketSpan(hovered.t, stepMs)}</div>
          <div className="font-mono tabular-nums">
            {format(value(hovered), boolean)} {boolean ? "" : units}
          </div>
          {boolean || hovered.count === 1 ? null : (
            <div className="text-muted-foreground tabular-nums">
              {formatValue(Number(hovered.min.toPrecision(4)))} – {formatValue(Number(hovered.max.toPrecision(4)))}{" "}
              {units}
            </div>
          )}
          <div className="text-muted-foreground tabular-nums">
            {formatNumber(hovered.count)} {hovered.count === 1 ? "read" : "reads"}
          </div>
        </div>
      )}
    </div>
  )
}

const SwitchRow = ({ entry, to }: { readonly entry: Switch; readonly to: number }) => (
  <li className="flex items-baseline gap-2 tabular-nums">
    <span className="font-mono">{clockTime(entry.at, to)}</span>
    <span aria-hidden="true">→</span>
    <span className={`w-6 ${entry.on ? "font-medium text-foreground" : ""}`}>{entry.on ? "on" : "off"}</span>
    <span>{entry.current ? `${duration(entry.forMs)} so far` : `for ${duration(entry.forMs)}`}</span>
  </li>
)

/**
 * An on/off point's latest switches, newest first: when, to on or off, and how long it stayed so. The first few show;
 * the rest open with "more". A range with more changes than the gateway lists (`truncated`) says so, since the ones
 * it leaves out are the latest.
 */
const SwitchList = ({
  switches,
  truncated,
  to
}: {
  readonly switches: ReadonlyArray<Switch>
  readonly truncated: boolean
  readonly to: number
}) => {
  if (switches.length === 0) return <p className="mt-1 text-xs text-muted-foreground">No switches in this range.</p>
  const shown = switches.slice(0, SWITCHES_LISTED)
  const rest = switches.slice(SWITCHES_LISTED)
  return (
    <div className="mt-2 text-xs text-muted-foreground">
      <p className="font-medium text-foreground">Switches</p>
      {truncated ? <p>More changes than the gateway lists for this range: pick a shorter one for the latest.</p> : null}
      <ul className="mt-0.5 grid gap-0.5">
        {shown.map((entry) => (
          <SwitchRow entry={entry} key={entry.at} to={to} />
        ))}
      </ul>
      {rest.length === 0 ? null : (
        <details className="mt-0.5">
          <summary className="cursor-pointer select-none hover:text-foreground">
            {rest.length} more {rest.length === 1 ? "switch" : "switches"}
          </summary>
          <ul className="mt-0.5 grid gap-0.5">
            {rest.map((entry) => (
              <SwitchRow entry={entry} key={entry.at} to={to} />
            ))}
          </ul>
        </details>
      )}
    </div>
  )
}
