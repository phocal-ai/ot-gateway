/**
 * Turns for the requests that go through a BACnet router. The network behind it (MS/TP at 9.6 to 115.2 kbit/s, one
 * message at a time) answers far slower than the gateway asks: with every device's poll on the same tick, the
 * requests queue in the router until they time out, are resent into the same queue, and no device gets an answer in
 * time any more. So only a few requests are under way at once per network behind a router, and the others wait here,
 * where waiting counts neither against the request's timeout nor against the polling cycle's deadline.
 *
 * A request keeps its turn until it ends, its resends included: a turn given back earlier would let the next request
 * in while this one's messages are still in the router. When several devices in a row take most of the request timeout
 * to answer, a few at once are too many for their network: it then gets one turn fewer, before requests are resent
 * into a queue that only grows, and gets it back once answers are quick enough for one more. One slow device among
 * quick ones changes nothing.
 *
 * Devices that are off must not hold up the others. One that did not answer its last request is sent the next one
 * once, without resends, in the one turn that all such devices of the network share, beside the turns of the devices
 * that answer. That turn goes on to the next after the request timeout, while the request waits on for a late answer.
 */
import { makeLogLimit, monotonicMillis, waitingForTurn } from "@ot-gateway/core"
import { Duration, Effect, Exit, Scope, Semaphore } from "effect"

/** Requests under way at once to one network behind a router, at most: enough to keep a serial trunk busy. */
export const ROUTER_TURNS = 4

/** The share of the request timeout an answer may take before it counts as slow. */
const SLOW_ANSWER = 0.75

/** Answers that would have been quick enough with one more turn, before the network gets it. */
const QUICK_ANSWERS = 20

/**
 * The longest a request waits for its turn. Every request before it ends by its own deadline (about 9 s), so only a
 * network with hundreds of devices, most of them off, gets near it.
 */
export const TURN_WITHIN = Duration.minutes(10)

/** Routed networks remembered while nothing is asked of them; past this, idle ones are forgotten. */
const MAX_IDLE_ROUTES = 256

interface Route {
  readonly turns: Semaphore.Semaphore
  /** How many turns there are now, 1 to `ROUTER_TURNS`. */
  limit: number
  /** Quick answers since the last change of `limit` or the last answer too slow for one more turn. */
  quick: number
  /** The device whose answer was slow, when the last one was. */
  slow: string | undefined
  /** The one turn of the devices in `silent`. */
  readonly silentTurn: Semaphore.Semaphore
  /** The devices (their MAC addresses there) that did not answer their last request. */
  readonly silent: Set<string>
  /** Requests waiting or under way. */
  active: number
}

export interface TurnOptions<A, E> {
  /** The router's address and the number of the network behind it. */
  readonly route: string
  /** The device's MAC address on that network. */
  readonly station: string
  /** How long the request waits for an answer before it is resent (ms). */
  readonly attemptMillis: number
  /** The request; `once`, without resends, to a device that did not answer its last one. */
  readonly request: (once: boolean) => Effect.Effect<A, E>
  /** What a failure says about the device: it answered, it did not, or nothing (the request was never sent). */
  readonly heard: (error: E) => "answered" | "silent" | "unknown"
  /** The failure of a request that had no turn within `TURN_WITHIN`. */
  readonly noTurn: () => E
}

export interface RouterTurns {
  /** Run the request when its turn comes. */
  readonly inTurn: <A, E>(options: TurnOptions<A, E>) => Effect.Effect<A, E>
}

export const makeRouterTurns = (): RouterTurns => {
  const routes = new Map<string, Route>()
  const logLimit = makeLogLimit()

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
        limit: ROUTER_TURNS,
        quick: 0,
        slow: undefined,
        silentTurn: Semaphore.makeUnsafe(1),
        silent: new Set(),
        active: 1
      }
      routes.set(key, made)
      return made
    })

  // tla:router-turns begin (Shrink and Grow)
  const setLimit = (key: string, route: Route, limit: number) => {
    route.limit = limit
    route.quick = 0
    route.slow = undefined
    return Semaphore.resize(route.turns, limit).pipe(
      Effect.andThen(
        logLimit.changed(
          key,
          Effect.logInfo("requests under way at once to a network behind a BACnet router, by how fast it answers").pipe(
            Effect.annotateLogs({ route: key, requests: limit })
          )
        )
      ),
      Effect.andThen(logLimit.settle)
    )
  }

  /** Fit the number of turns to an answer that took `took` ms, waiting behind the others under way included. */
  const adapt = (
    route: Route,
    took: number,
    { route: key, station, attemptMillis }: Pick<TurnOptions<unknown, unknown>, "route" | "station" | "attemptMillis">
  ) => {
    const slow = attemptMillis * SLOW_ANSWER
    if (took > slow) {
      const again = route.slow !== undefined && route.slow !== station
      route.slow = station
      return again && route.limit > 1 ? setLimit(key, route, route.limit - 1) : Effect.void
    }
    route.slow = undefined
    if (route.limit === ROUTER_TURNS) return Effect.void
    route.quick = (took * (route.limit + 1)) / route.limit < slow ? route.quick + 1 : 0
    return route.quick < QUICK_ANSWERS ? Effect.void : setLimit(key, route, route.limit + 1)
  }
  // tla:router-turns end

  // tla:router-turns begin (Start, Take, Answered, Unanswered, NotSent, HandOn and Interrupt)
  const inTurn = <A, E>(options: TurnOptions<A, E>): Effect.Effect<A, E> => {
    const { station, attemptMillis } = options
    return Effect.acquireUseRelease(
      enter(options.route),
      (route) =>
        Effect.scoped(
          Effect.gen(function* () {
            const requestScope = yield* Effect.scope
            const turn = yield* Scope.fork(requestScope)
            const once = route.silent.has(station)
            yield* Semaphore.takeScoped(once ? route.silentTurn : route.turns, 1).pipe(
              Scope.provide(turn),
              Effect.timeoutOrElse({ duration: TURN_WITHIN, orElse: () => Effect.fail(options.noTurn()) }),
              waitingForTurn
            )
            if (once) {
              yield* Effect.sleep(attemptMillis).pipe(
                Effect.andThen(Scope.close(turn, Exit.void)),
                Effect.forkIn(requestScope)
              )
            }
            const askedAt = yield* monotonicMillis
            const answered = Effect.gen(function* () {
              route.silent.delete(station)
              if (!once) yield* adapt(route, (yield* monotonicMillis) - askedAt, options)
            })
            return yield* options.request(once).pipe(
              Effect.tap(() => answered),
              Effect.tapError((error) =>
                Effect.suspend(() => {
                  const heard = options.heard(error)
                  if (heard === "answered") return answered
                  if (heard === "silent") route.silent.add(station)
                  return Effect.void
                })
              )
            )
          })
        ),
      (route) => Effect.sync(() => route.active--)
    )
  }
  // tla:router-turns end

  return { inTurn }
}
