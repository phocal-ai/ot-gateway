/**
 * Reads on the clock, as cron does: a device read every minute is read at hh:mm:00, every 5 s at :00, :05, :10…,
 * every 15 minutes at :00, :15, :30 and :45. Ticks are counted from the start of the UTC day, so an interval that
 * divides a day (every one that divides a minute or an hour does) lands on the same instants on every gateway and
 * lines up with the publish windows (`Publish.ts`), and one that does not (7 s) starts again at midnight. Pure:
 * the pipeline (`Pipeline.ts`) waits on a monotonic clock and asks again after every wait, so a clock that NTP
 * steps re-aligns at the next tick instead of drifting.
 */

const DAY_MS = 86_400_000

/** The first tick after `nowMs` (Unix ms) for a device read every `intervalMs`. */
export const nextTick = (nowMs: number, intervalMs: number): number => {
  const dayStart = Math.floor(nowMs / DAY_MS) * DAY_MS
  const next = dayStart + (Math.floor((nowMs - dayStart) / intervalMs) + 1) * intervalMs
  return Math.min(next, dayStart + DAY_MS)
}

/**
 * How long to wait from `nowMs` before the next read, when the last one started `sinceLastMs` ago (monotonic;
 * undefined before the first). A tick less than half an interval after the last read is skipped: a wait that ended
 * a little early, or a first read just before a tick, would otherwise read the device twice in a row. A cycle that
 * ran past one or more ticks skips them and reads at the next, as cron does, rather than catching up.
 */
export const delayToNextTick = (nowMs: number, intervalMs: number, sinceLastMs: number | undefined): number => {
  const first = nextTick(nowMs, intervalMs) - nowMs
  if (sinceLastMs === undefined || sinceLastMs + first >= intervalMs / 2) return first
  return nextTick(nowMs + first, intervalMs) - nowMs
}
