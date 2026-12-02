/**
 * How a drafted point is read and sent, from what discovery knows of it: its BACnet object type and its unit.
 *
 * - **Events** (binary and multi-state objects: on/off, run status, alarms, modes) go out when they change, by
 *   BACnet change of value where the device offers it, so a switch is on the broker within a second.
 * - **Measurements** (analog objects: temperatures, power, flow) are read every `DRAFT_POLL_INTERVAL_MS`, on the
 *   clock, and sent once per `DRAFT_PUBLISH_INTERVAL_MS`: an input as the minute's aggregate (average, minimum,
 *   maximum, last), a value or output (a setpoint, a command) as its value at the minute.
 * - **Counters** (energy in Wh, kWh, MWh or J, volume in m³, run hours) are sent as their reading at the minute,
 *   never averaged: a meter's reading is what a consumer subtracts.
 *
 * A point that publishes on a timer is not subscribed to by change of value (`takesChangeOfValue` in core), so its
 * window holds a read on every tick.
 */
import type { Publish } from "@ot-gateway/core"

/** How often a drafted device is read: every 10 s, on the clock. */
export const DRAFT_POLL_INTERVAL_MS = 10_000

/** How often a drafted measurement is sent: once a minute, on the minute. */
export const DRAFT_PUBLISH_INTERVAL_MS = 60_000

/**
 * Units of counters, in QUDT and as a points list may write them, in lower case: energy, volume (gas and water
 * meters) and run hours. A counter is sent as its reading.
 */
const counterUnits = new Set([
  "unit:w-hr",
  "unit:kilow-hr",
  "unit:megaw-hr",
  "unit:kiloj",
  "unit:megaj",
  "unit:gigaj",
  "unit:m3",
  "unit:hr",
  "wh",
  "kwh",
  "mwh",
  "m³",
  "m3"
])

/** Whether `unit` is a counter's: energy, volume or run hours, which is sent as the meter's reading. */
export const isCounterUnit = (unit: string | undefined) => unit !== undefined && counterUnits.has(unit.toLowerCase())

/** Object types whose present value is a state, not a measurement: binary and multi-state ones. */
const isStateType = (objectType: string) => objectType.startsWith("binary-") || objectType.startsWith("multi-state-")

/** The publish mode a drafted BACnet point gets (see the module comment). */
export const draftPublishFor = (objectType: string, unit: string | undefined): Publish => {
  if (isStateType(objectType)) return { mode: "change" }
  if (isCounterUnit(unit) || objectType !== "analog-input") {
    return { mode: "sample", intervalMs: DRAFT_PUBLISH_INTERVAL_MS }
  }
  return { mode: "aggregate", intervalMs: DRAFT_PUBLISH_INTERVAL_MS }
}
