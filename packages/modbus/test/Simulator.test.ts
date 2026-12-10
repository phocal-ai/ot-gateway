/**
 * The simulator's connection limits, on an in-memory network under the test clock: a client that goes silent is let
 * go after `idleTimeout`, and only when one is set.
 */
import { describe, expect, it } from "@effect/vitest"
import { makeMemoryNetwork } from "@ot-gateway/core"
import { type Duration, Effect } from "effect"
import { TestClock } from "effect/testing"
import { makeRegisterBank, makeSimulatorControl, serveModbus } from "../src/index.ts"

const device = "10.0.1.1"

/** A simulator with `idleTimeout`, and one client connected to it that never sends anything. */
const silentClient = Effect.fnUntraced(function* (idleTimeout?: Duration.Input) {
  const network = makeMemoryNetwork()
  const control = makeSimulatorControl()
  if (idleTimeout !== undefined) control.idleTimeout = idleTimeout
  yield* serveModbus(yield* network.listen(device, 502), makeRegisterBank(), control).pipe(Effect.forkScoped)
  const socket = yield* network.host("10.0.0.1").tcp({ host: device, port: 502, openTimeout: "3 seconds" })
  yield* socket.reader
  yield* TestClock.adjust("1 second")
  return { network, control }
})

describe("simulator connections", () => {
  it.effect("closes a connection that sent nothing for idleTimeout", () =>
    Effect.gen(function* () {
      const { network, control } = yield* silentClient("5 minutes")
      expect(control.open).toBe(1)
      yield* TestClock.adjust("4 minutes")
      expect(control.open).toBe(1)
      yield* TestClock.adjust("2 minutes")
      expect(control.open).toBe(0)
      expect(network.stats().openEnds.get(device) ?? 0).toBe(0)
    }).pipe(Effect.scoped)
  )

  it.effect("keeps a silent connection without one, as the bench does", () =>
    Effect.gen(function* () {
      const { control } = yield* silentClient()
      yield* TestClock.adjust("1 hour")
      expect(control.open).toBe(1)
    }).pipe(Effect.scoped)
  )
})
