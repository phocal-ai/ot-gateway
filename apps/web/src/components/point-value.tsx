"use client"
/**
 * A point's value, lit up for a moment when it changes, so a list shows that data moves without a column of
 * counting seconds. The first value on screen does not light up; hovering says when it last changed. On and off are
 * plain words, as a running compressor is neither good nor bad; an alarm point that is on (lib/glance.ts) is red.
 * A stale value (its device fails, or the page does not reach the gateway) is the last one known: muted, never lit
 * up and never red, with "last read" and its time on hover.
 */
import { useState } from "react"
import { alarmOn, type PointFreshness, readLabel } from "@/lib/glance"
import type { LastRead } from "@/lib/points"
import { clockTime, formatValue, unitLabel } from "@/lib/status"

export const PointValue = ({
  value,
  unit,
  now,
  alarm,
  stale = false,
  className = "",
  onChange = false
}: {
  readonly value: LastRead | undefined
  readonly unit: string | undefined
  readonly now: number
  /** When the point's alarm is active (lib/glance.ts `alarmWhen`), if it is an alarm: such a value shows as one. */
  readonly alarm?: "on" | "off" | undefined
  readonly className?: string
  /** The value is the last one known, not a live one (`pointFreshness` says `stale`). */
  readonly stale?: boolean
  /** The point is sent on change of value (`readsOnChange`): its time is its last change. */
  readonly onChange?: boolean
}) => {
  const [firstTs] = useState(value?.ts)
  const changed = !stale && value?.ts !== undefined && value.ts !== firstTs
  const active = alarm !== undefined && alarmOn(value?.value, alarm)
  const tone = stale ? "text-muted-foreground" : active ? "font-semibold text-destructive" : ""
  const read = readLabel(value?.ts, now, stale, onChange)
  // The value keeps the width of the widest it has shown (in characters, as the digits are tabular), and an on/off
  // one the width of "off" from the start: a value that gets shorter (9.5 after 10.25, on after off) does not pull
  // the unit and everything after it to the left, and back again on the next read.
  const text = formatValue(value?.value)
  const chars = Math.max(text.length, typeof value?.value === "boolean" ? 3 : 0)
  const [widest, setWidest] = useState(chars)
  if (chars > widest) setWidest(chars)
  return (
    <span
      key={value?.ts}
      className={`rounded px-1 ${changed ? "motion-safe:animate-[value-changed_600ms_ease-out]" : ""} ${tone} ${className}`}
      data-stale={stale ? "" : undefined}
      title={read}
    >
      <span className="inline-block text-right" style={{ minWidth: `${widest}ch` }}>
        {text}
      </span>{" "}
      <span className={active && !stale ? "" : stale ? "text-muted-foreground/70" : "text-muted-foreground"}>
        {unitLabel(unit)}
      </span>
      {active ? <span className="sr-only"> (alarm)</span> : null}
      {stale && value?.ts !== undefined ? <span className="sr-only"> ({read})</span> : null}
    </span>
  )
}

/** Said when hovering a COV point's time: why an old time is not a problem. */
export const ON_CHANGE_HINT =
  "Sent by the device when it changes (change of value), so it can stay the same for a long time while the device answers."

/**
 * When a point was read: a clock time, or for a COV point that has not changed for a while, "unchanged since" that
 * time, so it does not look stale next to the polled ones.
 */
export const PointRead = ({
  state,
  now,
  short = false
}: {
  readonly state: PointFreshness
  readonly now: number
  /** For a narrow column: the time alone, the words on hover (the Publishes column says "on change"). */
  readonly short?: boolean
}) => {
  if (state._tag === "none") return <>–</>
  if (state._tag === "stale") return <span title={readLabel(state.ts, now, true)}>{clockTime(state.ts, now)}</span>
  if (state._tag !== "unchanged") return <>{clockTime(state.ts, now)}</>
  return (
    <span title={`Unchanged since ${clockTime(state.ts, now)}. ${ON_CHANGE_HINT}`}>
      {short ? clockTime(state.ts, now) : `unchanged since ${clockTime(state.ts, now)}`}
    </span>
  )
}
