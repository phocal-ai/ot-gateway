import { Effect } from "effect"
import { monotonicMillis } from "./Monotonic.ts"

export interface LogLimitOptions {
  /** Lines one key may write in a window. Default 4: fails, recovers, and both once more. */
  readonly lines?: number
  /** The window, in milliseconds. Default an hour. */
  readonly withinMs?: number
}

export interface LogLimit {
  /** `key` changed, and `line` says how: written now, or held back while the key has had its lines. */
  readonly changed: (key: string, line: Effect.Effect<void>) => Effect.Effect<void>
  /** Writes the last line held back of each key whose window is over, so the log ends with how things are. */
  readonly settle: Effect.Effect<void>
}

/**
 * A limit on the lines about one thing that keeps changing back and forth: a point that fails every other cycle would
 * otherwise write a line per cycle for as long as it does. Each key (a point, a block) writes its first few lines in
 * full; the last of them says that further changes are held back. Once the window is over, the newest of those follows,
 * with how many there were. The keys are the caller's and have to be bounded, as a config's points are.
 */
export const makeLogLimit = (options: LogLimitOptions = {}): LogLimit => {
  const lines = options.lines ?? 4
  const withinMs = options.withinMs ?? 3_600_000
  const windows = new Map<string, { since: number; written: number }>()
  /** The keys with changes that were not written: how many, and the newest. */
  const held = new Map<string, { changes: number; line: Effect.Effect<void> }>()

  const write = (key: string, line: Effect.Effect<void>, now: number) => {
    let window = windows.get(key)
    if (window === undefined || now - window.since >= withinMs) {
      window = { since: now, written: 0 }
      windows.set(key, window)
    }
    const changes = (held.get(key)?.changes ?? 0) + 1
    if (window.written >= lines) {
      held.set(key, { changes, line })
      return Effect.void
    }
    held.delete(key)
    window.written++
    return line.pipe(
      Effect.annotateLogs({
        ...(changes > 1 ? { changes } : {}),
        ...(window.written === lines ? { note: "keeps changing; further changes are summed up later" } : {})
      })
    )
  }

  return {
    changed: (key, line) => Effect.flatMap(monotonicMillis, (now) => write(key, line, now)),
    settle: Effect.gen(function* () {
      if (held.size === 0) return
      const now = yield* monotonicMillis
      for (const [key, { changes, line }] of held) {
        if (now - (windows.get(key)?.since ?? 0) < withinMs) continue
        held.set(key, { changes: changes - 1, line })
        yield* write(key, line, now)
      }
    })
  }
}
