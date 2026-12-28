/** One planted bug (`../mutants.config.ts`) against the simulation: some seed must find it. */
import { expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { TestClock } from "effect/testing"
import { checkInvariants } from "../Invariants.ts"
import { simulate } from "../Simulation.ts"

const bug = process.env["MUTANT_BUG"] ?? ""
const breaks = process.env["MUTANT_BREAKS"] ?? ""

/** Many faults in little time. Seeds divisible by four have a small outbox, which overflows (`Simulation.ts`). */
const seeds = [1, 2, 3, 4, 5, 6, 7, 8]
const options = { hours: 3, meanFaultGapMinutes: 4, meanCommandGapMinutes: 4 }

const violationsOf = (seed: number) =>
  simulate({ seed, ...options }).pipe(
    Effect.map((run) => checkInvariants(run, options.hours * 3_600_000).violations),
    // A clock of its own per run, since each starts at the beginning.
    Effect.provide(TestClock.layer())
  )

it.effect(
  bug === "" ? "the code as it is passes every seed" : `finds it: ${bug}`,
  () =>
    Effect.gen(function* () {
      const seen: Array<string> = []
      for (const seed of seeds) {
        const violations = yield* violationsOf(seed)
        seen.push(...violations.map((violation) => `seed ${seed}: ${violation}`))
        if (bug !== "" && violations.some((violation) => violation.includes(breaks))) {
          return console.log(`found by seed ${seed}: ${violations.join("; ").slice(0, 300)}`)
        }
      }
      if (bug === "") return expect(seen).toEqual([])
      return expect.fail(`no seed broke "${breaks}"; what they broke: ${seen.join("; ").slice(0, 1000) || "nothing"}`)
    }),
  { timeout: 900_000 }
)
