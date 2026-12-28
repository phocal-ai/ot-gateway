import { describe, expect, it } from "@effect/vitest"
import { Effect, Logger, References } from "effect"
import { TestClock } from "effect/testing"
import { makeLogLimit } from "../src/index.ts"

describe("a limit on the lines about one thing", () => {
  it.effect("writes the first few in full, and the newest of the rest once the window is over", () => {
    const lines: Array<Record<string, unknown>> = []
    const logger = Logger.make((options) => {
      lines.push({ message: String(options.message), ...options.fiber.getRef(References.CurrentLogAnnotations) })
    })
    return Effect.gen(function* () {
      const limit = makeLogLimit({ lines: 2, withinMs: 60_000 })
      for (let i = 1; i <= 5; i++) yield* limit.changed("a", Effect.log(`change ${i}`))
      yield* limit.changed("b", Effect.log("other"))
      yield* limit.settle
      expect(lines.map((line) => line["message"])).toEqual(["change 1", "change 2", "other"])
      expect(lines[0]).not.toHaveProperty("note")
      expect(lines[1]).toHaveProperty("note")

      // Nothing changes any more: the log still ends with the newest state, once.
      yield* TestClock.adjust("60 seconds")
      yield* limit.settle
      yield* limit.settle
      expect(lines).toHaveLength(4)
      expect(lines[3]).toMatchObject({ message: "change 5", changes: 3 })
      yield* limit.changed("a", Effect.log("change 6"))
      expect(lines[4]).toMatchObject({ message: "change 6" })
      expect(lines[4]).not.toHaveProperty("changes")
    }).pipe(Effect.provide(Logger.layer([logger])))
  })
})
