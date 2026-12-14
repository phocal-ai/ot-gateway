/**
 * What the last `upgrade` (or the recovery of a stopped one) did to a folder's gateway, for the `gateway-started`
 * event of the release it started. The gateway's events live in memory and start empty with each container, so
 * without this the upgrade, a rollback or a recovery left no trace in `events` or on the status page.
 *
 * The CLI writes `.ot-gateway-deploy.json` next to the config (in config/, the folder Compose mounts) just before
 * it starts a release: `upgrade` before the new one, a rollback before the old one again, a recovery before the
 * release it puts back. The gateway reads it as it starts and tells it only when it names the gateway's own release, was written in the last
 * `DEPLOY_RECORD_FRESH_MS` and no run of the gateway started since (its run file, PreviousRun.ts), so a restart
 * later does not tell the upgrade again.
 *
 * Best effort on both sides: a file that cannot be written or read costs the line in `events`, never an upgrade or
 * the gateway's start. Each read and write has a deadline, as the run file's do (PreviousRun.ts).
 */
import { Effect, FileSystem, Option, Schema } from "effect"
import { temporaryBeside } from "./TempFile.ts"

/** `by`: what started this release. `from`: the release it replaced (upgrade) or that failed or was stopped. */
export const DeployRecord = Schema.Struct({
  by: Schema.Literals(["upgrade", "rollback", "recovery"]),
  from: Schema.String,
  to: Schema.String,
  at: Schema.Number,
  reason: Schema.optionalKey(Schema.String)
})
export type DeployRecord = typeof DeployRecord.Type

const decodeRecord = Schema.decodeUnknownOption(Schema.fromJsonString(DeployRecord))

export const DEPLOY_FILE = ".ot-gateway-deploy.json"

/** How long a record counts for the release it names: an upgrade's wait for values is two minutes by default. */
export const DEPLOY_RECORD_FRESH_MS = 15 * 60_000

const DEADLINE = "5 seconds"

/** `v0.27.0` and `0.27.0` are the same release. */
const sameRelease = (a: string, b: string) => a.replace(/^v/, "") === b.replace(/^v/, "")

/** Writes the record through a new file renamed over it; a failure is ignored (the upgrade goes on). */
export const writeDeployRecord = (file: string, record: DeployRecord) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const pending = temporaryBeside(file)
    yield* fs.writeFileString(pending, `${JSON.stringify(record)}\n`, { flag: "wx" })
    yield* fs.rename(pending, file).pipe(Effect.tapError(() => fs.remove(pending).pipe(Effect.ignore)))
  }).pipe(
    Effect.timeoutOrElse({ duration: DEADLINE, orElse: () => Effect.void }),
    Effect.catch((error) => Effect.logDebug(`could not write ${file}: ${error.message}`))
  )

/**
 * The record that started this release, when it names it, is fresh and no run since has told it (`previousStart`,
 * when the run before this one started: after the record, that run was the one it started); none otherwise or when
 * it cannot be read.
 */
export const readDeployRecord = (file: string, version: string, startedAt: number, previousStart?: number) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const record = decodeRecord(yield* fs.readFileString(file))
    return Option.filter(
      record,
      (each) =>
        sameRelease(each.to, version) &&
        each.at <= startedAt + 60_000 &&
        startedAt - each.at <= DEPLOY_RECORD_FRESH_MS &&
        (previousStart === undefined || previousStart < each.at)
    )
  }).pipe(
    Effect.timeoutOrElse({ duration: DEADLINE, orElse: () => Effect.succeedNone }),
    Effect.catch(() => Effect.succeedNone)
  )
