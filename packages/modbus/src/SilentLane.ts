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
  /** Whether `unitId` is silent while another unit answers: it is asked in the lane. */
  readonly takes: (unitId: number) => boolean
  /** Whether `unitId` left its last `attempts` unanswered. */
  readonly isSilent: (unitId: number) => boolean
  /** How one attempt ended. */
  readonly answered: (unitId: number) => void
  readonly unanswered: (unitId: number) => void
  /** Run `request` when the lane is free, or fail with `noTurn` after `LANE_WITHIN`. */
  readonly inLane: <A, E>(unitId: number, request: Effect.Effect<A, E>, noTurn: () => E) => Effect.Effect<A, E>
}

/**
 * A unit is silent after `attempts` in a row without an answer. `tookMillis` says how long the last request to it held
 * the link.
 */
export const makeSilentLane = (attempts: number, tookMillis: (unitId: number) => number): SilentLane => {
  const lane = Semaphore.makeUnsafe(1)
  /** Attempts without an answer in a row, per unit asked. */
  const unanswered = new Map<number, number>()
  const isSilent = (unitId: number) => (unanswered.get(unitId) ?? 0) >= attempts
  /** Until when the link is left to the units that answer (monotonic ms). */
  let restUntil = Number.NEGATIVE_INFINITY

  return {
    isSilent,
    // With no unit answering there is nobody to spare: the gateway or the whole line may be what is off.
    takes: (unitId) => isSilent(unitId) && [...unanswered.values()].includes(0),
    answered: (unitId) => {
      unanswered.set(unitId, 0)
    },
    unanswered: (unitId) => {
      unanswered.set(unitId, (unanswered.get(unitId) ?? 0) + 1)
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
                restUntil = Exit.isFailure(exit) && isSilent(unitId) ? now + REST * tookMillis(unitId) : now
              })
            )
          )
        })
      )
  }
}
