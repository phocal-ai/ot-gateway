/**
 * Which units on a link do not answer, and when each is asked again. The units behind one Modbus TCP gateway share its
 * link, one request at a time, so a request to a unit that is off holds up all the others until it times out: with
 * three such units, a line that reads every 5 s spends more time waiting for them than reading the rest.
 *
 * So while others on the link answer, the units that do not get a fifth of its time together, and take turns with it,
 * the one that waited longest first. In between, their reads fail at once with the failure they had. When one of them
 * answers again, the next is asked right away, since what brought it back (power, a cable) may have brought back more.
 */

/** Requests in a row a unit that answered before leaves unanswered until it is silent: a noisy line loses some. */
const SILENT_AFTER = 3

/** The silent units get one part in this many of the link's time. */
const SHARE = 5

/** How far back (ms) time the silent units did not use still counts, for units that are polled seldom. */
const SAVED_MS = 300_000

/** How long (ms) a unit that was held keeps its place before the others: longer than most poll intervals. */
const PLACE_MS = 90_000

interface Unit<E> {
  /** Requests in a row without an answer, and how the last one failed. */
  unanswered: number
  error: E | undefined
  /** Whether it ever answered on this link: one that never did is silent after its first request. */
  known: boolean
  /** Since when it waits to be asked again, and when it last tried (monotonic ms). */
  waitingSince: number | undefined
  triedAt: number
}

export interface SilentUnits<E> {
  readonly answered: (unitId: number, now: number) => void
  readonly unanswered: (unitId: number, now: number, tookMillis: number, error: E) => void
  /** The failure of a read that is not sent now, since its unit is silent and it is not its turn to be asked again. */
  readonly held: (unitId: number, now: number) => E | undefined
}

export const makeSilentUnits = <E>(): SilentUnits<E> => {
  const units = new Map<number, Unit<E>>()
  /** From when the silent units have time on the link again. */
  let nextAt = Number.NEGATIVE_INFINITY

  const isSilent = (unit: Unit<E>) => unit.unanswered >= (unit.known ? SILENT_AFTER : 1)

  return {
    answered: (unitId, now) => {
      const before = units.get(unitId)
      units.set(unitId, { unanswered: 0, error: undefined, known: true, waitingSince: undefined, triedAt: now })
      if (before !== undefined && isSilent(before)) nextAt = Math.min(nextAt, now)
    },
    unanswered: (unitId, now, tookMillis, error) => {
      const before = units.get(unitId)
      const known = before?.known ?? false
      const unit = { unanswered: (before?.unanswered ?? 0) + 1, error, known, waitingSince: undefined, triedAt: now }
      // Time is saved only while a unit is silent: the first one starts with none.
      const from = [...units.values()].some(isSilent) ? Math.max(nextAt, now - SAVED_MS) : now - tookMillis
      units.set(unitId, unit)
      if (isSilent(unit)) nextAt = from + SHARE * tookMillis
    },
    held: (unitId, now) => {
      const unit = units.get(unitId)
      if (unit === undefined || !isSilent(unit)) return undefined
      // With none answering there is nobody to spare: the gateway or the whole line may be what is off.
      if (![...units.values()].some((other) => other.unanswered === 0)) return undefined
      const since = (unit.waitingSince ??= now)
      unit.triedAt = now
      if (now < nextAt) return unit.error
      const another = [...units.values()].some(
        (other) => other.waitingSince !== undefined && other.waitingSince < since && now - other.triedAt < PLACE_MS
      )
      return another ? unit.error : undefined
    }
  }
}
