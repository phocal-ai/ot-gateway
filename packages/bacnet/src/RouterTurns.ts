/**
 * Turns for the requests that go through a BACnet router. The network behind it (MS/TP at 9.6 to 115.2 kbit/s, one
 * message at a time) answers far slower than the gateway asks: with every device's poll on the same tick, the
 * requests queue in the router until they time out, are resent into the same queue, and no device gets an answer in
 * time any more. So only a few requests are under way at once per network behind a router, and the others wait here,
 * where waiting does not count as the device not answering.
 *
 * Devices that are off must not hold up the others. A request keeps its turn until it is answered, and at most for
 * its first attempt. A device that did not answer its last request is asked in a turn of its own kind: one for all
 * such devices of the network, for a second each, beside the turns of the devices that answer.
 *
 * The wait for a turn ends: every turn is given back after `firstAttempt` at the latest, in the order asked. What
 * bounds it for a poll is the cycle's deadline, which grows with the poll interval as a fixed limit would not.
 */
import { monotonicMillis } from "@ot-gateway/core"
import { Duration, Effect, Exit, Scope, Semaphore } from "effect"

/** Requests under way at once to one network behind a router: enough to keep a serial trunk busy. */
export const ROUTER_TURNS = 4

/** How long a request to a device that did not answer its last one keeps the turn such devices share. */
export const SILENT_HOLD = Duration.seconds(1)

/**
 * The longest a request to such a device waits: then it counts as unanswered once more, before a cycle's deadline
 * (at least 30 s) would call it hung. The ones asked wait out their timeout besides, so those that had no turn are
 * back in the queue before them.
 */
export const SILENT_WITHIN = Duration.seconds(20)

/** Routed networks remembered while nothing is asked of them; past this, idle ones are forgotten. */
const MAX_IDLE_ROUTES = 256

interface Route {
  readonly turns: Semaphore.Semaphore
  /** The one turn of the devices in `silent`. */
  readonly silentTurn: Semaphore.Semaphore
  /** The devices (their MAC addresses there) that did not answer their last request. */
  readonly silent: Set<string>
  /** Requests waiting or under way. */
  active: number
}

export interface TurnOptions<E> {
  /** The router's address and the number of the network behind it. */
  readonly route: string
  /** The device's MAC address on that network. */
  readonly station: string
  /** How long the request's first attempt waits for its answer. */
  readonly firstAttempt: Duration.Input
  /** What a failure says about the device: it answered, it did not, or nothing (the request was never sent). */
  readonly heard: (error: E) => "answered" | "silent" | "unknown"
  /** The failure of a request to a device that did not answer its last one either, when no turn came for it. */
  readonly stillSilent: () => E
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
      const made: Route = {
        turns: Semaphore.makeUnsafe(ROUTER_TURNS),
        silentTurn: Semaphore.makeUnsafe(1),
        silent: new Set(),
        active: 1
      }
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
            const silent = route.silent.has(options.station)
            yield* silent
              ? Semaphore.takeScoped(route.silentTurn, 1).pipe(
                  Scope.provide(turn),
                  Effect.timeoutOrElse({ duration: SILENT_WITHIN, orElse: () => Effect.fail(options.stillSilent()) })
                )
              : Semaphore.takeScoped(route.turns, 1).pipe(Scope.provide(turn))
            yield* Effect.annotateCurrentSpan({
              "bacnet.turn_wait_seconds": Math.max(0, (yield* monotonicMillis) - waitingSince) / 1000
            })
            yield* Effect.sleep(silent ? SILENT_HOLD : options.firstAttempt).pipe(
              Effect.andThen(Scope.close(turn, Exit.void)),
              Effect.forkIn(requestScope)
            )
            return yield* request.pipe(
              Effect.tap(() => Effect.sync(() => route.silent.delete(options.station))),
              Effect.tapError((error) =>
                Effect.sync(() => {
                  const heard = options.heard(error)
                  if (heard === "answered") route.silent.delete(options.station)
                  else if (heard === "silent") route.silent.add(options.station)
                })
              )
            )
          })
        ),
      (route) => Effect.sync(() => route.active--)
    )

  return { inTurn }
}
