/**
 * The config file, for the status page's editor: read it with its ETag, check a candidate with `parseConfig` (the
 * same check as `ot-gateway check`, every issue with its path), and save one.
 *
 * A save is refused when the file changed since the page read it (the ETag is a hash of the text, so a hand edit, a
 * `git pull` or another browser is noticed), keeps the previous version as `<file>.bak` (unless it is the empty config
 * init has just written, and there is no `.bak` yet), and replaces the file
 * atomically: the new text goes to `<file>.tmp`, is synced to disk and renamed over the file, so a power cut leaves
 * the old config or the new one, never half of each. That needs the file's folder to be writable: a single file
 * bind-mounted into a container cannot be replaced by a rename (EBUSY), which is why compose.yaml mounts the folder.
 * `editability` says whether saving can work here, and if not, why and what to change.
 *
 * Every process that writes the file (the gateway's page, the CLI, import, discover) holds `<file>.lock` from the
 * ETag check to the end of the write, so the check holds between processes too; a lock left by a process that ended
 * is broken once it is older than a save could take. A page save also writes `<file>.pending` before the file: the
 * new text's ETag and the previous text, until the new config runs or the previous one is back. A process that
 * ended in between finds it when it starts (`recoverPending`) and puts the previous text back.
 */
import { type ConfigIssue, ConfigConflict, ConfigInvalid, ConfigUnreadable, ConfigWriteFailed } from "@ot-gateway/api"
import { type GatewayConfig, parseConfig } from "@ot-gateway/core"
import {
  Clock,
  Context,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Predicate,
  Result,
  Schema,
  SchemaIssue,
  Semaphore
} from "effect"
import type { PlatformError } from "effect/PlatformError"
import { createHash } from "node:crypto"

/** The file's text and its ETag. */
export interface ConfigText {
  readonly text: string
  readonly etag: string
}

/** A save that went through: the new ETag, the text it replaced, the config it holds now, and whether `.bak` has it. */
export interface SavedConfig {
  readonly etag: string
  readonly previous: string
  readonly config: GatewayConfig
  /** Whether the replaced text went to `<file>.bak`: not for init's empty config, the first time (`keepsBackup`). */
  readonly backedUp: boolean
}

/** What a restore did: the previous text is back, or the file had changed since the save and was left as it is. */
export type Restored = "restored" | "changed"

/** A page save cut off between its write and its end, put right when the gateway starts. */
export interface Recovered {
  readonly message: string
}

/** How long a save may wait for another process's lock, and when a lock counts as left behind by one that ended. */
export const LOCK_WAIT_MS = 5_000
export const LOCK_STALE_MS = 10_000
const LOCK_RETRY = "50 millis"

/** `<file>.pending`: the ETag of the text a page save wrote, and the text it replaced. */
const Pending = Schema.fromJsonString(Schema.Struct({ etag: Schema.String, previous: Schema.String }))

/** Whether a save can work here; when not, why and the change that makes it work. */
export type Editability =
  | { readonly writable: true }
  | { readonly writable: false; readonly reason: string; readonly fix: string }

/** A hash of the text: equal texts, equal tags; any change to the file, another tag. */
export const etagOf = (text: string) => createHash("sha256").update(text).digest("base64url").slice(0, 27)

const formatIssues = SchemaIssue.makeFormatterStandardSchemaV1()

/** Every issue of a failed `parseConfig`, each with its path (`["mqtt", "url"]`), as `ot-gateway check` lists them. */
export const configIssues = (issue: SchemaIssue.Issue): ReadonlyArray<ConfigIssue> =>
  formatIssues(issue).issues.map((each) => ({
    path: (each.path ?? []).map((segment) => {
      const key = Predicate.isObject(segment) && "key" in segment ? segment.key : segment
      return typeof key === "number" ? key : String(key)
    }),
    message: each.message
  }))

/** The candidate parsed, or every issue it has. */
export const checkConfigText = (text: string) =>
  parseConfig(text).pipe(
    Effect.map((config) => Result.succeed(config)),
    Effect.catchTag("SchemaError", (error) => Effect.succeed(Result.fail(configIssues(error.issue))))
  )

/** One issue per line, `mqtt.url: must start with mqtts:// or mqtt://`, for a message. */
export const describeIssues = (issues: ReadonlyArray<ConfigIssue>) =>
  issues.map((issue) => (issue.path.length === 0 ? issue.message : `${issue.path.join(".")}: ${issue.message}`))

/** The errno code of a failed file operation (`EROFS`, `EACCES`), when the platform gave one. */
const errnoOf = (error: PlatformError): string | undefined => {
  const cause = error.reason.cause
  return Predicate.hasProperty(cause, "code") && typeof cause.code === "string" ? cause.code : undefined
}

const writeFailed = (what: string) => (error: PlatformError) =>
  new ConfigWriteFailed({ message: `could not write ${what}: ${error.message}` })

/** The image's config folder: a path there means the gateway runs in the container, set up by compose.yaml. */
const containerFolder = "/etc/ot-gateway"

/** What makes the config editable under Docker Compose: the folder mounted, not the file. */
export const composeFix =
  "In compose.yaml, mount the gateway's folder instead of the file: replace the ot-gateway.json volume with " +
  "`- .:/etc/ot-gateway` and add `command: [/etc/ot-gateway/ot-gateway.json]` to the gateway service, then run " +
  "docker compose up -d (docs/operations.md, “Editing in the status page”)."

/**
 * Why the file at `path` cannot be saved here, if it cannot: a read-only mount, a file or folder the gateway's user
 * may not write. The folder matters as much as the file: the new text and the backup are written next to it.
 */
export const checkEditability = Effect.fn("ConfigStore.editability")(function* (path: string) {
  const fs = yield* FileSystem.FileSystem
  const paths = yield* Path.Path
  const folder = paths.dirname(path)
  const inContainer = folder === containerFolder
  const fileAccess = yield* Effect.result(fs.access(path, { writable: true }))
  if (Result.isFailure(fileAccess)) {
    const code = errnoOf(fileAccess.failure)
    if (code === "EROFS")
      return {
        writable: false,
        reason: `The config file ${path} is mounted read-only, so the gateway cannot save it.`,
        fix: inContainer ? composeFix : `Mount ${folder} writable, or edit ${path} by hand and restart the gateway.`
      } satisfies Editability
    return {
      writable: false,
      reason: `The gateway's user may not write the config file ${path}${code === undefined ? "" : ` (${code})`}.`,
      fix: inContainer
        ? composeFix
        : `Give the user the gateway runs as write access to ${path}, or edit it by hand and restart the gateway.`
    } satisfies Editability
  }
  const folderAccess = yield* Effect.result(fs.access(folder, { writable: true }))
  if (Result.isFailure(folderAccess))
    return {
      writable: false,
      reason: `The gateway may not write in ${folder}, where it saves the new config and keeps the previous one as a backup.`,
      fix: inContainer
        ? composeFix
        : `Give the user the gateway runs as write access to ${folder} (on a Raspberry Pi: sudo chown 1000 ${folder}).`
    } satisfies Editability
  return { writable: true } satisfies Editability
})

export interface ConfigStoreShape {
  /** The file's absolute path. */
  readonly path: string
  readonly read: Effect.Effect<ConfigText, ConfigUnreadable>
  /** The candidate parsed, or every issue with its path. */
  readonly check: (text: string) => Effect.Effect<Result.Result<GatewayConfig, ReadonlyArray<ConfigIssue>>>
  /**
   * Write `text` if the file still has `etag` and `text` is a valid config: the previous text to `<file>.bak`, then
   * the new one atomically, all under the lock file. Nothing is written when any check fails. With `pending`, a
   * `<file>.pending` goes before the new text, for a save that is applied next (`clearPending` when it ends).
   */
  readonly save: (
    text: string,
    etag: string,
    options?: { readonly pending?: boolean }
  ) => Effect.Effect<SavedConfig, ConfigConflict | ConfigInvalid | ConfigUnreadable | ConfigWriteFailed>
  /**
   * Put `previous` back after `saved` did not start, while the file still holds `saved`: the file holds what runs.
   * A file that changed since (an edit from the CLI) is left as it is. Either way `.pending` goes.
   */
  readonly restore: (previous: string, saved: string) => Effect.Effect<Restored, ConfigWriteFailed>
  /** `.pending` goes once the save of `saved` has ended (its config runs), unless another save's took its place. */
  readonly clearPending: (saved: string) => Effect.Effect<void>
  /** At the start, before the config is read: a page save cut off before it ended gets its previous text back. */
  readonly recoverPending: Effect.Effect<Option.Option<Recovered>>
  readonly editability: Effect.Effect<Editability>
}

export class ConfigStore extends Context.Service<ConfigStore, ConfigStoreShape>()("@ot-gateway/gateway/ConfigStore") {
  /** The store for the config file at `path`. */
  static readonly layer = (path: string) => Layer.effect(ConfigStore, makeConfigStore(path))
}

export const makeConfigStore = Effect.fn("makeConfigStore")(function* (configPath: string) {
  const fs = yield* FileSystem.FileSystem
  const paths = yield* Path.Path
  const path = paths.resolve(configPath)
  // tla:config-save begin (test/tla/config-save/ConfigSave.tla: the store's permit, Save's ETag check, WriteBak, WriteFile, Restore)
  // One save at a time: two browsers saving at once cannot both pass the ETag check. The lock file does the same
  // between processes: the page and the CLI.
  const writing = yield* Semaphore.make(1)
  const lockPath = `${path}.lock`
  const pendingPath = `${path}.pending`

  const unreadable = (error: PlatformError) =>
    new ConfigUnreadable({ message: `could not read ${path}: ${error.message}` })

  const read = fs.readFileString(path).pipe(
    Effect.map((text): ConfigText => ({ text, etag: etagOf(text) })),
    Effect.mapError(unreadable)
  )

  /** `text` into `target` through `<target>.tmp`: written, synced, given `mode`, renamed over the target. */
  const replaceFile = (target: string, text: string, mode: number) => {
    const temporary = `${target}.tmp`
    return Effect.gen(function* () {
      yield* Effect.scoped(
        Effect.gen(function* () {
          const file = yield* fs.open(temporary, { flag: "w", mode })
          yield* file.writeAll(new TextEncoder().encode(text))
          yield* file.sync
        })
      )
      // The mode of a file that was there already is not changed by open: set it.
      yield* fs.chmod(temporary, mode)
      yield* fs.rename(temporary, target)
    }).pipe(
      Effect.mapError(writeFailed(target)),
      // A temporary file left by a failed write is in the way of nothing, but is not left lying around either.
      Effect.tapError(() =>
        fs
          .remove(temporary)
          .pipe(
            Effect.catchTag("PlatformError", (error) =>
              error.reason._tag === "NotFound"
                ? Effect.void
                : Effect.logWarning("could not remove a temporary config file").pipe(
                    Effect.annotateLogs({ path: temporary, error: error.message })
                  )
            )
          )
      )
    )
  }

  /** The file's permission bits, so a config readable by its owner only stays that way. */
  const modeOf = fs.stat(path).pipe(
    Effect.map((info) => info.mode & 0o777),
    Effect.orElseSucceed(() => 0o644)
  )

  /** Remove `file`; one that is gone already is fine, any other failure is logged. */
  const removeQuietly = (file: string) =>
    fs
      .remove(file)
      .pipe(
        Effect.catchTag("PlatformError", (error) =>
          error.reason._tag === "NotFound"
            ? Effect.void
            : Effect.logWarning("could not remove a config file").pipe(
                Effect.annotateLogs({ path: file, error: error.message })
              )
        )
      )

  const lockBusy = new ConfigWriteFailed({
    message: `could not write ${path}: another save holds ${lockPath} (the status page, or an ot-gateway command); run it again`
  })

  /**
   * `<file>.lock`, created only if it is not there (O_EXCL). One that is there is waited for, up to LOCK_WAIT_MS; one
   * older than LOCK_STALE_MS was left by a process that ended (a save holds it for milliseconds) and is broken.
   */
  const takeLock: Effect.Effect<void, ConfigWriteFailed> = Effect.gen(function* () {
    const started = yield* Clock.currentTimeMillis
    while (true) {
      const created = yield* Effect.result(
        Effect.scoped(
          Effect.flatMap(fs.open(lockPath, { flag: "wx" }), (file) =>
            file.writeAll(new TextEncoder().encode(`${process.pid}\n`))
          )
        )
      )
      if (Result.isSuccess(created)) return
      if (created.failure.reason._tag !== "AlreadyExists") return yield* writeFailed(lockPath)(created.failure)
      const now = yield* Clock.currentTimeMillis
      const modified = yield* fs.stat(lockPath).pipe(
        Effect.map((info) => Option.map(info.mtime, (date) => date.getTime())),
        Effect.orElseSucceed(() => Option.none<number>())
      )
      if (Option.isSome(modified) && now - modified.value > LOCK_STALE_MS) {
        yield* Effect.logWarning("broke a config lock left by a process that ended").pipe(
          Effect.annotateLogs({ path: lockPath, ageMs: now - modified.value })
        )
        yield* removeQuietly(lockPath)
        continue
      }
      if (now - started >= LOCK_WAIT_MS) return yield* lockBusy
      yield* Effect.sleep(LOCK_RETRY)
    }
  })

  /** `body` under the process's permit and the lock file. */
  const locked = <A, E>(body: Effect.Effect<A, E>) =>
    Effect.scoped(
      Effect.andThen(
        Effect.acquireRelease(takeLock, () => removeQuietly(lockPath)),
        body
      )
    ).pipe(Semaphore.withPermit(writing))

  /**
   * Whether a save keeps `previous` as the `.bak`: always, except for a config without devices in a folder without a
   * `.bak` yet, which is the one init has just written. Its first devices (import, discover --save) then leave no
   * backup of an empty config behind; any later save backs up as before, and undo works from there.
   */
  const keepsBackup = (previous: string) =>
    Effect.gen(function* () {
      if (yield* fs.exists(`${path}.bak`).pipe(Effect.orElseSucceed(() => true))) return true
      const parsed = yield* checkConfigText(previous)
      return Result.isFailure(parsed) || parsed.success.devices.length > 0
    })

  const saveLocked = Effect.fn("ConfigStore.save")(function* (
    text: string,
    etag: string,
    options?: { readonly pending?: boolean }
  ) {
    const current = yield* read
    if (current.etag !== etag) {
      return yield* new ConfigConflict({
        message: `${path} changed since it was read (edited by hand or from another browser): load it again and redo the change`,
        etag: current.etag
      })
    }
    const checked = yield* checkConfigText(text)
    if (Result.isFailure(checked)) {
      return yield* new ConfigInvalid({
        message: `not a valid config:\n${describeIssues(checked.failure).join("\n")}`,
        issues: checked.failure
      })
    }
    const mode = yield* modeOf
    const backedUp = yield* keepsBackup(current.text)
    if (backedUp) yield* replaceFile(`${path}.bak`, current.text, mode)
    if (options?.pending === true) {
      yield* replaceFile(pendingPath, JSON.stringify({ etag: etagOf(text), previous: current.text }), mode)
    }
    yield* replaceFile(path, text, mode)
    return { etag: etagOf(text), previous: current.text, config: checked.success, backedUp } satisfies SavedConfig
  })
  const save = (text: string, etag: string, options?: { readonly pending?: boolean }) =>
    locked(saveLocked(text, etag, options))

  /** The `.pending` there now, if there is one and it reads. */
  const readPending = fs.readFileString(pendingPath).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Pending)),
    Effect.map(Option.some),
    Effect.catchTags({
      PlatformError: (error) =>
        error.reason._tag === "NotFound"
          ? Effect.succeed(Option.none())
          : Effect.as(
              Effect.logWarning("could not read a pending config save").pipe(
                Effect.annotateLogs({ path: pendingPath, error: error.message })
              ),
              Option.none()
            ),
      SchemaError: () =>
        Effect.as(
          Effect.logWarning("a pending config save that does not read").pipe(
            Effect.annotateLogs({ path: pendingPath })
          ),
          Option.none()
        )
    })
  )

  const clearOwnPending = (saved: string) =>
    Effect.flatMap(readPending, (found) =>
      Option.isSome(found) && found.value.etag !== etagOf(saved) ? Effect.void : removeQuietly(pendingPath)
    )

  const restore = Effect.fn("ConfigStore.restore")(function* (previous: string, saved: string) {
    return yield* locked(
      Effect.gen(function* () {
        const now = yield* read.pipe(Effect.mapError((error) => new ConfigWriteFailed({ message: error.message })))
        const outcome: Restored = now.etag === etagOf(saved) ? "restored" : "changed"
        if (outcome === "restored") yield* replaceFile(path, previous, yield* modeOf)
        yield* clearOwnPending(saved)
        return outcome
      })
    )
  })

  const recoverPending = Effect.gen(function* () {
    // Cheap when there is nothing: no lock taken.
    if (!(yield* fs.exists(pendingPath).pipe(Effect.orElseSucceed(() => false)))) return Option.none<Recovered>()
    return yield* locked(
      Effect.gen(function* () {
        const found = yield* readPending
        const now = yield* read.pipe(Effect.mapError((error) => new ConfigWriteFailed({ message: error.message })))
        let recovered = Option.none<Recovered>()
        if (Option.isSome(found) && found.value.etag === now.etag) {
          yield* replaceFile(path, found.value.previous, yield* modeOf)
          recovered = Option.some({
            message: `The gateway ended while it applied a config saved from the status page, before it ran. ${path} holds the config from before that save again, and the gateway starts with it. Save the change again on the status page once the gateway runs.`
          })
        }
        yield* removeQuietly(pendingPath)
        return recovered
      })
    )
  }).pipe(
    // The start goes on with the file as it is: a lock held too long or a failed write is logged, not fatal.
    Effect.catchTag("ConfigWriteFailed", (error) =>
      Effect.as(
        Effect.logWarning("could not check for a config save cut off before it ended").pipe(
          Effect.annotateLogs({ path: pendingPath, error: error.message })
        ),
        Option.none<Recovered>()
      )
    ),
    Effect.withSpan("ConfigStore.recoverPending")
  )
  // tla:config-save end

  return ConfigStore.of({
    path,
    read,
    check: checkConfigText,
    save,
    restore,
    clearPending: (saved) => Semaphore.withPermit(writing)(clearOwnPending(saved)),
    recoverPending,
    editability: checkEditability(path).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, paths)
    )
  })
})
