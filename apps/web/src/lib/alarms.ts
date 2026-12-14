/**
 * The alarms as the header's badge and its dialog show them, from the status poll's `alarms` (`alarms=recent`: the
 * alarm points that are active, flapping or were raised in the last 15 minutes). Pure, so it is tested without a
 * browser.
 */
import type { AlarmStatus, DeviceStatus } from "@ot-gateway/api"
import { formatNumber } from "./format"
import { clockTime, duration } from "./status"

/**
 * An alarm as the dialog lists it: `active` (on, and its device answers), `lastKnown` (on when its device last
 * answered: it may have cleared since), or `recent` (off now, but raised in the last 15 minutes or flapping).
 */
export interface AlarmRow {
  readonly alarm: AlarmStatus
  readonly state: "active" | "lastKnown" | "recent"
  /** What the row says after the point's name: since when, why it is only last known, how often it tripped. */
  readonly note: string
}

/** A time to the minute, "15:58" (with the date on another day). */
const minuteTime = (at: number, now: number) => clockTime(at, now).slice(0, -3)

const timesText = (count: number) => `${formatNumber(count)} ${count === 1 ? "time" : "times"}`

const tripsText = (alarm: AlarmStatus) =>
  alarm.flapping
    ? `flapping, raised ${timesText(alarm.raised)} in 15 min`
    : alarm.raised >= 2
      ? `raised ${timesText(alarm.raised)} in 15 min`
      : undefined

const join = (parts: ReadonlyArray<string | undefined>) => parts.filter((part) => part !== undefined).join(", ")

/**
 * The rows of the dialog: the active alarms first, then the ones only last known to be active (their device does
 * not answer, or the page does not reach the gateway), then the recent ones, each group in config order.
 */
export const alarmRows = (
  alarms: ReadonlyArray<AlarmStatus>,
  devices: ReadonlyArray<DeviceStatus>,
  now: number,
  unreachable: boolean
): ReadonlyArray<AlarmRow> => {
  const failing = new Map(
    devices.filter((device) => device.status === "failing").map((device) => [device.id, device] as const)
  )
  const rows = alarms.map((alarm): AlarmRow => {
    if (alarm.active !== true) {
      return {
        alarm,
        state: "recent",
        note: join([
          alarm.since === undefined ? "off now" : `off since ${minuteTime(alarm.since, now)}`,
          tripsText(alarm)
        ])
      }
    }
    const device = failing.get(alarm.device)
    if (unreachable || device !== undefined) {
      const why = unreachable
        ? "gateway not answering"
        : `device not answering since ${minuteTime(device?.failingSince ?? device?.lastSuccess ?? now, now)}`
      return { alarm, state: "lastKnown", note: join([`last known active, ${why}`, tripsText(alarm)]) }
    }
    return {
      alarm,
      state: "active",
      note: join([alarm.since === undefined ? "active" : `active for ${duration(now - alarm.since)}`, tripsText(alarm)])
    }
  })
  const order = { active: 0, lastKnown: 1, recent: 2 } as const
  return rows.toSorted((left, right) => order[left.state] - order[right.state])
}

/** How many alarms the badge counts: the ones on, known now or last known. */
export const activeAlarmCount = (rows: ReadonlyArray<AlarmRow>) => rows.filter((row) => row.state !== "recent").length

/** The dialog's headline: "1 alarm active", "No alarm active, 2 raised lately", "No alarm active". */
export const alarmsHeadline = (rows: ReadonlyArray<AlarmRow>) => {
  const active = activeAlarmCount(rows)
  const recent = rows.length - active
  if (active > 0) return `${formatNumber(active)} ${active === 1 ? "alarm" : "alarms"} active`
  return recent === 0 ? "No alarm active" : `No alarm active, ${formatNumber(recent)} raised in the last 15 min`
}
