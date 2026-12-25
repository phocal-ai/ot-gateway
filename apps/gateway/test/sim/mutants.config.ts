/**
 * Bugs planted on purpose, to see that the simulation finds them:
 *
 *   pnpm --filter @ot-gateway/gateway sim:mutants            # all of them
 *   pnpm --filter @ot-gateway/gateway sim:mutants --project resend-writes
 *
 * Each is one change to the gateway's source, made in memory as Vitest loads the file: nothing on disk changes. The
 * simulation runs on it, seed after seed, until an invariant breaks (`mutants/Mutant.check.ts`). A bug that no seed
 * finds fails the run: the simulation then looks where the bug is not. `no-bug` runs every seed on the code as it is,
 * so nothing is found for the wrong reason.
 *
 * Not here: a full outbox that drops rows being delivered (`OverflowSparesInFlight` of the outbox model). Nothing is
 * lost by it that the outbox does not count, so only `BufferedPublisher.test.ts` sees it.
 *
 * The TLA+ models have the same, a planted bug per rule (test/tla/README.md); this is the check on the real code.
 * When the code a bug is planted in changes, `find` no longer matches and the run says so: plant it again.
 */
import { fileURLToPath } from "node:url"
import { defineConfig } from "vitest/config"

interface Mutant {
  /** What is wrong with it, and what in the simulation should notice. */
  readonly bug: string
  /** Edits to files under the repository's root; each `find` occurs exactly once. */
  readonly edits: ReadonlyArray<{ readonly file: string; readonly find: string; readonly replace: string }>
  /** A part of the violation it must cause. */
  readonly breaks: string
}

const publisher = "packages/buffer/src/BufferedPublisher.ts"
const database = "packages/buffer/src/Database.ts"

const mutants: Readonly<Record<string, Mutant>> = {
  "delete-undelivered": {
    bug: "a row is deleted although its delivery failed",
    edits: [
      {
        file: publisher,
        find: "failures.push({ id: row.id, inFlight: outcome.inFlight })",
        replace: "failures.push({ id: row.id, inFlight: outcome.inFlight }); delivered.push(row.id)"
      }
    ],
    breaks: "never reached the broker"
  },
  "skip-undelivered": {
    bug: "the floor moves past rows that were not delivered",
    edits: [{ file: publisher, find: "if (!handled.has(id) && !target.stale.has(id)) break", replace: "" }],
    breaks: "never reached the broker"
  },
  "forget-failed-deletes": {
    bug: "rows a full disk could not delete are forgotten, so they stay in the outbox",
    edits: [{ file: publisher, find: "for (const id of ids) target.stale.add(id)", replace: "" }],
    breaks: "left in the outbox"
  },
  "commit-on-close": {
    bug: "stored rows are committed when the database closes: a clean stop keeps them, a kill loses them",
    edits: [
      {
        file: database,
        find: "    const sql = yield* opened\n",
        replace: "    const sql = yield* opened\n    yield* Effect.orDie(sql`BEGIN`)\n"
      },
      {
        file: database,
        find: "close: Scope.close(scope, Exit.void)",
        replace: "close: Effect.andThen(Effect.ignore(sql`COMMIT`), Scope.close(scope, Exit.void))"
      }
    ],
    breaks: "never reached the broker"
  },
  "overtake-the-outbox": {
    bug: "a new value is published at once although older ones wait in the outbox",
    edits: [
      {
        file: publisher,
        find: "if (target.pending > 0) {\n      if (yield* store(",
        replace: "if (target.pending > 1e9) {\n      if (yield* store("
      }
    ],
    breaks: "arrived before older ones"
  },
  "drop-one-too-many": {
    bug: "a full outbox deletes one row more than it counts",
    edits: [
      {
        file: "packages/buffer/src/Outbox.ts",
        find: "ORDER BY id LIMIT ${count}) RETURNING id`",
        replace: "ORDER BY id LIMIT ${count} + 1) RETURNING id`"
      },
      {
        file: "packages/buffer/src/Outbox.ts",
        find: "Effect.map(dropOldestRows({ count, after }), (rows) => rows.length)",
        replace: "Effect.map(dropOldestRows({ count, after }), (rows) => rows.length - 1)"
      }
    ],
    breaks: "never reached the broker"
  },
  "ignore-limits": {
    bug: "a command outside the point's limits is written",
    edits: [
      {
        file: "packages/core/src/Command.ts",
        find: "if (limits === undefined || value < limits.min || value > limits.max) {",
        replace: "if (limits === undefined) {"
      }
    ],
    breaks: "reached the device"
  },
  "apply-retained": {
    bug: "a retained command is applied, so each reconnect writes it again",
    edits: [{ file: "packages/core/src/Command.ts", find: "if (command.retain) return", replace: "if (false) return" }],
    breaks: "(retained,"
  }
}

const root = fileURLToPath(new URL("../../../../", import.meta.url))
const gateway = fileURLToPath(new URL("../../", import.meta.url))

const project = (name: string, mutant: Mutant | undefined) => ({
  root: gateway,
  plugins:
    mutant === undefined
      ? []
      : [
          {
            name: `mutant-${name}`,
            enforce: "pre" as const,
            transform: (code: string, id: string) => {
              const edits = mutant.edits.filter(({ file }) => id.split("?")[0] === `${root}${file}`)
              return edits.reduce((text, { file, find, replace }) => {
                if (text.split(find).length !== 2) throw new Error(`${name}: ${file} holds "${find}" not exactly once`)
                return text.replace(find, () => replace)
              }, code)
            }
          }
        ],
  test: {
    name,
    include: ["test/sim/mutants/Mutant.check.ts"],
    env: { MUTANT_BUG: mutant?.bug ?? "", MUTANT_BREAKS: mutant?.breaks ?? "" }
  }
})

export default defineConfig({
  test: {
    projects: [project("no-bug", undefined), ...Object.entries(mutants).map(([name, mutant]) => project(name, mutant))]
  }
})
