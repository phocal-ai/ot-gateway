import { Effect } from "effect"
import { monotonicMillis } from "./Monotonic.ts"

export interface LogLimitOptions {
  /** Lines one key may write in a window. Default 4: fails, recovers, and both once more. */
  readonly lines?: number
  /** The window, in milliseconds. Default an hour. */
  readonly withinMs?: number
}

/**
 * A limit on the lines about one thing that keeps changing back and forth: a point that fails every other cycle would
 * otherwise write a line per cycle for as long as it does. Each key (a point, a block) writes its first few lines in
 * full; the last of them says that further ones are only counted, and the first line of the next window says how many
 * were. The keys are the caller's and have to be bounded, as a config's points are.
 */
export const makeLogLimit = (options: LogLimitOptions = {}) => {
  const lines = options.lines ?? 4
  const withinMs = options.withinMs ?? 3_600_000
  const windows = new Map<string, { since: number; written: number; unlogged: number }>()
  return (key: string, line: Effect.Effect<void>): Effect.Effect<void> =>
    Effect.gen(function* () {
      const now = yield* monotonicMillis
      let window = windows.get(key)
      let unlogged = 0
      if (window === undefined || now - window.since >= withinMs) {
        unlogged = window?.unlogged ?? 0
        window = { since: now, written: 0, unlogged: 0 }
        windows.set(key, window)
      }
      if (window.written >= lines) {
        window.unlogged++
        return
      }
      window.written++
      yield* line.pipe(
        Effect.annotateLogs({
          ...(unlogged > 0 ? { unloggedChanges: unlogged } : {}),
          ...(window.written === lines
            ? { note: "keeps changing; further changes are counted, not logged, for a while" }
            : {})
        })
      )
    })
}
