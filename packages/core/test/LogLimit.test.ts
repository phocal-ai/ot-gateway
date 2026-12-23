import { describe, expect, it } from "@effect/vitest"
import { Effect, Logger, References } from "effect"
import { TestClock } from "effect/testing"
import { makeLogLimit } from "../src/index.ts"

describe("a limit on the lines about one thing", () => {
  it.effect("writes the first few in full, counts the rest, and says how many once the window is over", () => {
    const lines: Array<Record<string, unknown>> = []
    const logger = Logger.make((options) => {
      lines.push({ message: String(options.message), ...options.fiber.getRef(References.CurrentLogAnnotations) })
    })
    return Effect.gen(function* () {
      const limit = makeLogLimit({ lines: 2, withinMs: 60_000 })
      for (let i = 0; i < 5; i++) yield* limit("a", Effect.log("changed"))
      yield* limit("b", Effect.log("other"))
      expect(lines.map((line) => line["message"])).toEqual(["changed", "changed", "other"])
      expect(lines[0]).not.toHaveProperty("note")
      expect(lines[1]).toHaveProperty("note")

      yield* TestClock.adjust("60 seconds")
      yield* limit("a", Effect.log("changed"))
      expect(lines.at(-1)).toMatchObject({ message: "changed", unloggedChanges: 3 })
      yield* TestClock.adjust("60 seconds")
      yield* limit("a", Effect.log("changed"))
      expect(lines.at(-1)).not.toHaveProperty("unloggedChanges")
    }).pipe(Effect.provide(Logger.layer([logger])))
  })
})
