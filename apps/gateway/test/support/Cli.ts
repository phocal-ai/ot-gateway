/**
 * The command line as a person types it, for tests: `runCli` with the arguments, what it printed on stdout and
 * stderr, and how it ended. Each call gets its own console, so a test reads one command's output at a time.
 */
import { Effect, Exit, FileSystem, Layer, Schema } from "effect"
import { TestConsole } from "effect/testing"
import { runCli } from "../../src/Cli.ts"

export interface CliRun {
  readonly exit: Exit.Exit<unknown, unknown>
  /** What went to stdout through the console, one entry per print (a JSON document is one entry). */
  readonly out: ReadonlyArray<string>
  readonly err: ReadonlyArray<string>
  /** The last thing printed on stdout, parsed: the `--json` answer, `{ ok: false, … }` for a failure too. */
  readonly json: () => Record<string, unknown>
}

const asRecord = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown))

/** Runs `ot-gateway <args>` to its end, failed or not, and returns what it printed. */
export const cli = (args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const exit = yield* Effect.exit(runCli(args))
    const out = (yield* TestConsole.logLines).map(String)
    const err = (yield* TestConsole.errorLines).map(String)
    return {
      exit,
      out,
      err,
      json: () => {
        const last = out.at(-1)
        if (last === undefined) throw new Error(`ot-gateway ${args.join(" ")} printed nothing on stdout`)
        return asRecord(JSON.parse(last))
      }
    } satisfies CliRun
  }).pipe(
    // A fresh console for each command: a layer provided twice in one test is otherwise built once.
    Effect.provide(Layer.fresh(TestConsole.layer))
  )

/** Runs `ot-gateway <args> --json` and returns its answer; the command must succeed. */
export const cliJson = (args: ReadonlyArray<string>) =>
  Effect.flatMap(cli([...args, "--json"]), (run) =>
    Exit.isSuccess(run.exit)
      ? Effect.succeed(run.json())
      : Effect.die(new Error(`ot-gateway ${args.join(" ")} --json failed: ${run.out.join("\n")}${run.err.join("\n")}`))
  )

/** Runs `ot-gateway <args> --json`, which must fail, and returns its `{ ok: false, … }` answer. */
export const cliJsonFailure = (args: ReadonlyArray<string>) =>
  Effect.flatMap(cli([...args, "--json"]), (run) =>
    Exit.isFailure(run.exit)
      ? Effect.succeed(run.json())
      : Effect.die(new Error(`ot-gateway ${args.join(" ")} --json succeeded: ${run.out.join("\n")}`))
  )

/** A JSON file read back as a record. */
export const readJson = (path: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    return asRecord(JSON.parse(yield* fs.readFileString(path)))
  })

/** A field of an answer that is a list of strings (`replaced`, `devices`). */
export const strings = Schema.decodeUnknownSync(Schema.Array(Schema.String))

/** A field of an answer that is a list of records (`rows`, `codes`). */
export const records = Schema.decodeUnknownSync(Schema.Array(Schema.Record(Schema.String, Schema.Unknown)))

/** A field of an answer that is a record (`schemas`). */
export const record = asRecord
