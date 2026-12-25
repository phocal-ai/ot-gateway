/**
 * How the units that do not answer are asked while others on their link do. The units behind one Modbus TCP gateway
 * share its link, one request at a time, so a request to a unit that is off holds up all the others until it times
 * out: with three such units, a line read every 5 s spends more time waiting for them than reading the rest.
 *
 * So they are asked one after another, in the order they come, each once and without resends, and the link is left to
 * the others for four times as long as each took. Waiting in that lane does not count against the polling cycle's
 * deadline (`TurnWait` in core). One that answers lets the next go right away, since what brought it back (power, a
 * cable) may have brought back more.
 */
import { monotonicMillis, waitingForTurn } from "@ot-gateway/core"
import { Duration, Effect, Exit, Scope, Semaphore } from "effect"

/** How long the link is the others' after a unit in the lane was asked: this many times what that took. */
const REST = 4

/**
 * The longest a request waits in the lane: one round of all the units a link can have (247), each 2 s and its rest,
 * takes 41 minutes.
 */
const LANE_WITHIN = Duration.hours(1)

export interface SilentLane {
  /** Whether `unitId` did not answer its last request while another unit did: it is asked in the lane. */
  readonly takes: (unitId: number) => boolean
  /** Whether `unitId` did not answer its last request, resends included. */
  readonly isSilent: (unitId: number) => boolean
  readonly answered: (unitId: number) => void
  readonly unanswered: (unitId: number) => void
  /** Run `request` when the lane is free, or fail with `noTurn` after `LANE_WITHIN`. */
  readonly inLane: <A, E>(unitId: number, request: Effect.Effect<A, E>, noTurn: () => E) => Effect.Effect<A, E>
}

/** `tookMillis` says how long the last request to a unit held the link. */
export const makeSilentLane = (tookMillis: (unitId: number) => number): SilentLane => {
  const lane = Semaphore.makeUnsafe(1)
  /** The units that answered their last request, and those that did not. */
  const answering = new Set<number>()
  const silent = new Set<number>()
  /** Until when the link is left to the units that answer (monotonic ms). */
  let restUntil = Number.NEGATIVE_INFINITY

  return {
    isSilent: (unitId) => silent.has(unitId),
    // With no unit answering there is nobody to spare: the gateway or the whole line may be what is off.
    takes: (unitId) => silent.has(unitId) && answering.size > 0,
    answered: (unitId) => {
      silent.delete(unitId)
      answering.add(unitId)
    },
    unanswered: (unitId) => {
      answering.delete(unitId)
      silent.add(unitId)
    },
    inLane: (unitId, request, noTurn) =>
      Effect.scoped(
        Effect.gen(function* () {
          const scope = yield* Effect.scope
          yield* Semaphore.takeScoped(lane, 1).pipe(
            Effect.andThen(monotonicMillis),
            Effect.flatMap((now) => Effect.sleep(Duration.millis(Math.max(0, restUntil - now)))),
            Scope.provide(scope),
            Effect.timeoutOrElse({ duration: LANE_WITHIN, orElse: () => Effect.fail(noTurn()) }),
            waitingForTurn
          )
          return yield* request.pipe(
            Effect.onExit((exit) =>
              Effect.map(monotonicMillis, (now) => {
                restUntil = Exit.isFailure(exit) && silent.has(unitId) ? now + REST * tookMillis(unitId) : now
              })
            )
          )
        })
      )
  }
}
