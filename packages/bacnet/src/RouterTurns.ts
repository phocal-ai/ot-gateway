/**
 * Turns for the requests that go through a BACnet router. The network behind it (MS/TP at 9.6 to 115.2 kbit/s, one
 * message at a time) answers far slower than the gateway asks: with every device's poll on the same tick, the
 * requests queue in the router until they time out, are resent into the same queue, and no device gets an answer in
 * time any more. So only a few requests are under way at once per network behind a router, and the others wait here,
 * where waiting does not count as the device not answering.
 *
 * A device that is off must not keep the others waiting for its whole timeout. One that did not answer its last
 * request, or was not asked yet, gives its turn back after a second, answered or not.
 */
import { monotonicMillis } from "@ot-gateway/core"
import { Duration, Effect, Exit, Scope, Semaphore } from "effect"

/** Requests under way at once to one network behind a router: enough to keep a serial trunk busy. */
export const ROUTER_TURNS = 4

/** How long a request to a device not known to answer keeps its turn. */
export const UNPROVEN_HOLD = Duration.seconds(1)

/** The longest a request waits for its turn before it fails: longer than a sound network needs for a full tick. */
export const TURN_WITHIN = Duration.seconds(30)

/** Routed networks remembered while nothing is asked of them; past this, idle ones are forgotten. */
const MAX_IDLE_ROUTES = 256

interface Route {
  readonly turns: Semaphore.Semaphore
  /** The devices (their MAC addresses there) that answered their last request. */
  readonly answering: Set<string>
  /** Requests waiting or under way. */
  active: number
}

export interface TurnOptions<E> {
  /** The router's address and the number of the network behind it. */
  readonly route: string
  /** The device's MAC address on that network. */
  readonly station: string
  /** Whether a failure means that the device did not answer. */
  readonly unanswered: (error: E) => boolean
  /** The failure of a request whose turn did not come within `TURN_WITHIN`. */
  readonly noTurn: () => E
}

export interface RouterTurns {
  /** Run `request` when its turn comes. */
  readonly inTurn: <A, E>(options: TurnOptions<E>, request: Effect.Effect<A, E>) => Effect.Effect<A, E>
}

export const makeRouterTurns = (): RouterTurns => {
  const routes = new Map<string, Route>()

  const enter = (key: string) =>
    Effect.sync(() => {
      const known = routes.get(key)
      if (known !== undefined) {
        known.active++
        return known
      }
      if (routes.size >= MAX_IDLE_ROUTES) {
        for (const [other, route] of routes) if (route.active === 0) routes.delete(other)
      }
      const made: Route = { turns: Semaphore.makeUnsafe(ROUTER_TURNS), answering: new Set(), active: 1 }
      routes.set(key, made)
      return made
    })

  const inTurn = <A, E>(options: TurnOptions<E>, request: Effect.Effect<A, E>): Effect.Effect<A, E> =>
    Effect.acquireUseRelease(
      enter(options.route),
      (route) =>
        Effect.scoped(
          Effect.gen(function* () {
            const requestScope = yield* Effect.scope
            const turn = yield* Scope.fork(requestScope)
            const waitingSince = yield* monotonicMillis
            yield* Semaphore.takeScoped(route.turns, 1).pipe(
              Scope.provide(turn),
              Effect.timeoutOrElse({ duration: TURN_WITHIN, orElse: () => Effect.fail(options.noTurn()) })
            )
            yield* Effect.annotateCurrentSpan({
              "bacnet.turn_wait_seconds": Math.max(0, (yield* monotonicMillis) - waitingSince) / 1000
            })
            if (!route.answering.has(options.station)) {
              yield* Effect.sleep(UNPROVEN_HOLD).pipe(
                Effect.andThen(Scope.close(turn, Exit.void)),
                Effect.forkIn(requestScope)
              )
            }
            return yield* request.pipe(
              Effect.tap(() => Effect.sync(() => route.answering.add(options.station))),
              Effect.tapError((error) =>
                Effect.sync(() => {
                  if (options.unanswered(error)) route.answering.delete(options.station)
                  else route.answering.add(options.station)
                })
              )
            )
          })
        ),
      (route) => Effect.sync(() => route.active--)
    )

  return { inTurn }
}
