/**
 * What a point's value means at a glance: whether it is an alarm and on, whether an old read is stale or only
 * unchanged (a COV point), and which few points a device row on the Status tab shows. Pure, so it is tested without
 * a browser.
 */
import {
  type AlarmFields,
  type AlarmPolarity,
  effectiveAlarmWhen,
  isAlarmActive,
  type PointInfo,
  type PointReading
} from "@ot-gateway/api"
import { type LivePoint, pointKey } from "./points"
import { clockTime, freshness, lateAfterMs } from "./status"

/**
 * When a point's alarm is active, or `undefined` for a point that is no alarm: the gateway's own rule
 * (`effectiveAlarmWhen` in @ot-gateway/api), so the page and `ot-gateway status` agree on which points are alarms.
 */
export const alarmWhen = (point: AlarmFields): AlarmPolarity | undefined => effectiveAlarmWhen(point)

/** Whether a point is an alarm: its value is then a condition someone should see. */
export const isAlarm = (point: AlarmFields) => effectiveAlarmWhen(point) !== undefined

/** Whether an alarm point's value says the alarm is active (`isAlarmActive`), never before its first read. */
export const alarmOn = (value: number | boolean | string | undefined, when: AlarmPolarity = "on") =>
  value !== undefined && typeof value !== "string" && isAlarmActive(when, value)

/** An alarm point that is active. */
export const alarmActive = (point: AlarmFields, value: number | boolean | string | undefined) => {
  const when = effectiveAlarmWhen(point)
  return when !== undefined && alarmOn(value, when)
}

/**
 * Whether the gateway asks the device to send the point on change of value (BACnet COV) rather than only polling it,
 * as the catalog's `cov` says (apps/gateway/src/PointCatalog.ts).
 */
export const readsOnChange = (point: Pick<PointInfo, "cov">) => point.cov

/**
 * How current a point's last read is, for dimming it and saying when it came:
 * - `none`: nothing read since the gateway started;
 * - `fresh`: read on schedule, or its device is only starting;
 * - `unchanged`: a COV point that has not changed for a while, while its device answers. The device sends a value
 *   only when it changes, so an old read is the current value, not a stale one;
 * - `stale`: the page does not reach the gateway, the point's device fails or is late, or a polled point was not
 *   read for a few intervals although its device answers.
 */
export type PointFreshness =
  | { readonly _tag: "none" }
  | { readonly _tag: "fresh"; readonly ts: number }
  | { readonly _tag: "unchanged"; readonly ts: number }
  | { readonly _tag: "stale"; readonly ts: number }

export const pointFreshness = (
  point: Pick<PointInfo, "cov" | "readIntervalMs">,
  live: LivePoint,
  now: number,
  unreachable: boolean
): PointFreshness => {
  const ts = live.value?.ts
  if (ts === undefined) return { _tag: "none" }
  if (unreachable) return { _tag: "stale", ts }
  const device = live.device
  if (device === undefined) return { _tag: "fresh", ts }
  const state = freshness(device, now)
  if (state._tag === "failing" || state._tag === "late") return { _tag: "stale", ts }
  if (state._tag === "starting" || now - ts <= lateAfterMs(point.readIntervalMs ?? device.pollIntervalMs))
    return { _tag: "fresh", ts }
  return readsOnChange(point) ? { _tag: "unchanged", ts } : { _tag: "stale", ts }
}

/**
 * When a value was read, for its hover and the panels: "read 14:05:09", or "last read 14:05:09" for a stale one (the
 * last value known while its device fails), "nothing read yet" without a read. A point sent on change of value
 * (`onChange`) carries the time it last changed, which can be long before the device stopped answering, so a stale
 * one says "last change".
 */
export const readLabel = (ts: number | undefined, now: number, stale: boolean, onChange = false) =>
  ts === undefined
    ? "nothing read yet"
    : `${stale ? (onChange ? "last change" : "last read") : "read"} ${clockTime(ts, now)}`

/**
 * Whether a point has no value only because the gateway has not been asked for it yet: a device's sheet asks for its
 * points past the row's first few when it opens, and they are on their way, not "nothing read yet". Not while the
 * gateway is unreachable or the last request for values failed: then nothing is on its way.
 */
export const awaitingFirstAnswer = (
  value: PointReading | undefined,
  answered: boolean,
  request: { readonly unreachable: boolean; readonly failing: boolean }
) => value === undefined && !answered && !request.unreachable && !request.failing

/** Points a device row on the Status tab shows before "+n more". */
export const GLANCE_POINTS = 4

/** A catalog's points by device, each device's in config order. */
export const pointsByDevice = (points: ReadonlyArray<PointInfo>): ReadonlyMap<string, ReadonlyArray<PointInfo>> => {
  const byDevice = new Map<string, Array<PointInfo>>()
  for (const point of points) {
    const list = byDevice.get(point.device)
    if (list === undefined) byDevice.set(point.device, [point])
    else list.push(point)
  }
  return byDevice
}

/**
 * The points whose values the Status tab asks for: the first `max` of each listed device, and its alarm points, which
 * its row shows first whether or not they are among the first few. The alarms of the whole gateway come with the
 * status (`alarms=recent`), for the header's badge.
 */
export const glanceKeys = (
  points: ReadonlyArray<PointInfo>,
  devices: ReadonlyArray<string>,
  max: number = GLANCE_POINTS
): ReadonlyArray<string> => {
  const byDevice = pointsByDevice(points)
  const keys = new Set<string>()
  for (const device of devices) {
    const own = byDevice.get(device) ?? []
    for (const point of own.slice(0, max)) keys.add(pointKey(point))
    for (const point of own) if (isAlarm(point)) keys.add(pointKey(point))
  }
  return [...keys]
}

/** The alarm points that are on, in config order. */
export const activeAlarms = (
  points: ReadonlyArray<PointInfo>,
  readings: ReadonlyMap<string, PointReading>
): ReadonlyArray<PointInfo> => points.filter((point) => alarmActive(point, readings.get(pointKey(point))?.value))

/**
 * What a device row shows: its alarm points first, on or off, then its other points, each in config order, `max` in
 * all, and how many are left for the Points tab. The order does not follow the values, so an alarm that trips or
 * clears changes its value in place rather than moving the values beside it. Only a device with more alarm points
 * than `max` puts the ones that are on first, so none of them is left out.
 */
export const glancePoints = (
  points: ReadonlyArray<PointInfo>,
  readings: ReadonlyMap<string, PointReading>,
  max: number = GLANCE_POINTS
): { readonly shown: ReadonlyArray<PointInfo>; readonly more: number } => {
  const alarms = points.filter(isAlarm)
  const rest = points.filter((point) => !isAlarm(point))
  const first = [...alarms, ...rest].slice(0, max)
  const active = activeAlarms(alarms, readings)
  const shown = active.every((point) => first.includes(point))
    ? first
    : [...active, ...alarms.filter((point) => !active.includes(point)), ...rest].slice(0, max)
  return { shown, more: points.length - shown.length }
}

/**
 * A point's name without its device's name in front, as the device's row already says it: "Flow temperature" for
 * "Heat pump flow temperature" on heat-pump. The name stays whole unless the id has two words or more (on "main",
 * "Main breaker tripped" is the breaker's own name), when it does not start with them, or when what is left would be
 * nothing or start with a digit ("Heat pump 2 flow" names the second pump). The rest's first letter is raised only in
 * an all lower-case first word that is not a unit ("kWh import", "pH" and "mW output" stay as written).
 */
export const nameInDevice = (name: string, device: string) => {
  const words = device
    .replace(/[-_.]+/g, " ")
    .trim()
    .toLowerCase()
  if (!words.includes(" ") || !name.toLowerCase().startsWith(`${words} `)) return name
  const rest = name.slice(words.length + 1).trimStart()
  if (rest === "" || /^\d/.test(rest)) return name
  const first = rest.split(" ", 1)[0] ?? ""
  return /^[a-z]{3,}$/.test(first) ? `${rest.charAt(0).toUpperCase()}${rest.slice(1)}` : rest
}
