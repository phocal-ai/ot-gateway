/**
 * A change of the config file outside the status page, recorded in the audit log when it is made. The gateway goes on
 * with the config it runs until its next start, which may be weeks away: without this the record would have the day of
 * the restart as the day of the change. The running gateway looks at the file's time and size, and reads it when they
 * changed; what wrote it is in the lines beside it (ConfigNote.ts).
 */
import { type GatewayConfig, parseConfig } from "@ot-gateway/core"
import { Effect, FileSystem, Option, Result, Schedule, Schema } from "effect"
import type { AuditLog } from "./Audit.ts"
import { configText } from "./AuditStart.ts"
import { auditDetail, describeConfigChange } from "./ConfigChange.ts"
import type { ConfigFileSource } from "./ConfigEditor.ts"
import { writerOf } from "./ConfigNote.ts"
import { etagOf } from "./ConfigStore.ts"
import { MAX_CONFIG_BYTES, readRegularFile } from "./SafeFile.ts"

/** Why a look says nothing about the file: it cannot be read, or a page save is on its way. */
class NotSeen extends Schema.TaggedError<NotSeen>()("NotSeen", { reason: Schema.String }) {}

const mtimeOf = (info: FileSystem.File.Info) => Option.getOrUndefined(info.mtime)?.getTime() ?? Number.NaN

/** What wrote the file as it is now, for the start that takes it. */
export const savedVia = Effect.fnUntraced(function* (path: string) {
  const fs = yield* FileSystem.FileSystem
  return yield* Effect.gen(function* () {
    const mtime = mtimeOf(yield* fs.stat(path))
    return yield* writerOf(path, { etag: etagOf(yield* readRegularFile(path, MAX_CONFIG_BYTES)), mtime })
  }).pipe(Effect.orElseSucceed(() => "file"))
})

/** How often the gateway looks whether the file changed: one `stat`. */
const LOOK_EVERY = "10 seconds"
/** A look in vain is normal while a page save is applied; this many in a row are said, once. */
const IN_VAIN = 12

/**
 * Records each change of the config file as it is made (`config-edited`), until interrupted. A save from the status page
 * is recorded when it is applied, and while it is on its way `<file>.pending` is there; only one that leaves the gateway
 * nothing to apply (it takes back an edit that never ran) is recorded here. Several edits between two looks are one entry.
 */
export const watchConfigFile = Effect.fnUntraced(function* (
  file: ConfigFileSource,
  running: () => GatewayConfig,
  audit: Pick<AuditLog, "record">
) {
  const fs = yield* FileSystem.FileSystem
  const stat = fs.stat(file.path).pipe(
    Effect.map((info) => {
      const mtime = mtimeOf(info)
      return { mtime, mark: `${mtime} ${info.size} ${String(Option.getOrUndefined(info.ino))}` }
    })
  )
  let ran = running()
  /** The config the record knows the file to hold, and the mark it was read at. */
  let known = ran
  let looked: string | undefined
  let refused: string | undefined
  let inVain = 0

  const record = Effect.fnUntraced(function* (via: string, result: "ok" | "failed", detail: string) {
    audit.record({ category: "config", type: "config-edited", result, source: { via }, detail })
    yield* Effect.logInfo("the config file was changed; the gateway reads it at its next start").pipe(
      Effect.annotateLogs({ via, changes: detail })
    )
  })

  const sayInVain = (reason: string) =>
    Effect.suspend(() => {
      inVain += 1
      return inVain === IN_VAIN
        ? Effect.logWarning(
            "the config file cannot be looked at, so a change of it is not in the audit log before the next start"
          ).pipe(Effect.annotateLogs({ path: file.path, error: reason }))
        : Effect.void
    })

  const look = Effect.gen(function* () {
    const now = yield* stat
    if (now.mark === looked) return
    const text = yield* readRegularFile(file.path, MAX_CONFIG_BYTES)
    // In this order: a page save's .pending is there before its text and goes only once that text runs or is taken back.
    if (yield* fs.exists(`${file.path}.pending`)) {
      return yield* new NotSeen({ reason: `${file.path}.pending is there: a save from the status page is not done` })
    }
    // Replaced while it was read: the next look has it.
    if ((yield* stat).mark !== now.mark) return
    looked = now.mark
    const via = yield* writerOf(file.path, { etag: etagOf(text), mtime: now.mtime })
    if (running() !== ran) {
      // Applied from the page, and recorded there.
      ran = running()
      known = ran
      refused = undefined
    }
    const parsed = yield* Effect.result(parseConfig(text))
    if (Result.isFailure(parsed)) {
      if (refused !== text) yield* record(via, "failed", "not a valid config: the gateway would not start with it")
      refused = text
      return
    }
    const next = file.resolve(parsed.success)
    // Back to what it was after a config that is not valid: said too, since the last entry says otherwise.
    const repaired = refused !== undefined
    refused = undefined
    if (configText(next) === configText(known) && !repaired) return
    const { changes } = describeConfigChange(known, next)
    known = next
    if (changes.length === 0 && !repaired) return
    yield* record(via, "ok", changes.length === 0 ? "a valid config again" : auditDetail(changes))
  }).pipe(
    Effect.andThen(
      Effect.sync(() => {
        inVain = 0
      })
    ),
    Effect.catchTags({ NotSeen: ({ reason }) => sayInVain(reason), PlatformError: ({ message }) => sayInVain(message) })
  )
  yield* look.pipe(Effect.repeat(Schedule.spaced(LOOK_EVERY)), Effect.withTracerEnabled(false))
})
