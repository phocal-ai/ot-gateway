/**
 * Time a polling cycle spends waiting for a turn on something its device shares with others, such as the network
 * behind a BACnet router. The device is not slow meanwhile, it was not asked yet, so the cycle's deadline leaves the
 * time out. Whoever makes a cycle wait bounds the wait (R3.2).
 */
import { Context, Effect } from "effect"
import { monotonicMillis } from "./Monotonic.ts"

export interface TurnWaitShape {
  /** Waits under way: requests of one cycle may wait side by side, and their time counts once. */
  waiting: number
  since: number
  /** Waits that ended (ms). */
  ended: number
}

/** The running cycle's waits; undefined outside a cycle. */
export const TurnWait = Context.Reference<TurnWaitShape | undefined>("@ot-gateway/core/TurnWait", {
  defaultValue: () => undefined
})

export const makeTurnWait = (): TurnWaitShape => ({ waiting: 0, since: 0, ended: 0 })

/** How long the cycle waited so far, at `now`. */
export const turnWaitMillis = (wait: TurnWaitShape, now: number) =>
  wait.ended + (wait.waiting > 0 ? Math.max(0, now - wait.since) : 0)

/** Run `wait`, a wait for a turn, outside the deadline of the cycle it is part of. */
export const waitingForTurn = <A, E, R>(wait: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.flatMap(TurnWait, (cycle) =>
    cycle === undefined
      ? wait
      : Effect.acquireUseRelease(
          Effect.map(monotonicMillis, (now) => {
            if (cycle.waiting === 0) cycle.since = now
            cycle.waiting++
          }),
          () => wait,
          () =>
            Effect.map(monotonicMillis, (now) => {
              if (cycle.waiting === 1) cycle.ended = turnWaitMillis(cycle, now)
              cycle.waiting--
            })
        )
  )
