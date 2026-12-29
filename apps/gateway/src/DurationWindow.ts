/**
 * How long something took over about the last five minutes (the current minute and the four before it): the median, the
 * slowest and how many. Fixed memory and an increment per duration, so a gateway that sends thousands of values a
 * second can note each one. Durations are counted in steps of a quarter of a doubling, so the median is right to about a
 * tenth; the slowest is exact. The minutes run on the monotonic clock, so an NTP step does not move them.
 */
import type { RecentDuration } from "@ot-gateway/api"

const MINUTE_MS = 60_000
const MINUTES = 5
const STEPS_PER_DOUBLING = 4
/** Under 1 ms, then up to 2^19 ms (almost nine minutes); anything longer counts in the last step. */
const STEPS = 1 + 19 * STEPS_PER_DOUBLING

const stepOf = (milliseconds: number) =>
  milliseconds < 1 ? 0 : Math.min(STEPS - 1, 1 + Math.floor(Math.log2(milliseconds) * STEPS_PER_DOUBLING))
/** The middle of a step, in whole ms. */
const middleOf = (step: number) => (step === 0 ? 0 : Math.round(2 ** ((step - 0.5) / STEPS_PER_DOUBLING)))

export interface DurationWindow {
  /** Something took `milliseconds`, noted at monotonic `nowMs`. */
  readonly record: (milliseconds: number, nowMs: number) => void
  /** The last minutes up to monotonic `nowMs`; undefined when nothing was noted in them. */
  readonly recent: (nowMs: number) => RecentDuration | undefined
}

export const makeDurationWindow = (): DurationWindow => {
  const slots = Array.from({ length: MINUTES }, () => ({
    minute: Number.NEGATIVE_INFINITY,
    max: 0,
    steps: new Uint32Array(STEPS)
  }))
  return {
    record: (milliseconds, nowMs) => {
      const minute = Math.floor(nowMs / MINUTE_MS)
      const slot = slots[((minute % MINUTES) + MINUTES) % MINUTES]
      if (slot === undefined) return
      if (slot.minute !== minute) {
        slot.minute = minute
        slot.max = 0
        slot.steps.fill(0)
      }
      const step = stepOf(milliseconds)
      slot.steps[step] = (slot.steps[step] ?? 0) + 1
      slot.max = Math.max(slot.max, milliseconds)
    },
    recent: (nowMs) => {
      const first = Math.floor(nowMs / MINUTE_MS) - MINUTES + 1
      const recent = slots.filter((slot) => slot.minute >= first)
      const steps = Array.from({ length: STEPS }, (_, step) =>
        recent.reduce((sum, slot) => sum + (slot.steps[step] ?? 0), 0)
      )
      const count = steps.reduce((sum, each) => sum + each, 0)
      if (count === 0) return undefined
      const maxMs = Math.max(...recent.map((slot) => slot.max))
      let below = 0
      const median = steps.findIndex((each) => (below += each) * 2 >= count)
      return { medianMs: Math.min(middleOf(median), maxMs), maxMs, count }
    }
  }
}
