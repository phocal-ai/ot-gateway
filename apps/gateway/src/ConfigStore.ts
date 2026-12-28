/**
 * The config file, for the status page's editor: read it with its ETag, check a candidate with `parseConfig` (the
 * same check as `ot-gateway check`, every issue with its path), and save one.
 *
 * A save is refused when the file changed since the page read it (the ETag is a hash of the text, so a hand edit, a
 * `git pull` or another browser is noticed), keeps the previous version as `<file>.bak` (unless it is the empty config
 * init has just written, and there is no `.bak` yet), and replaces the file
 * atomically: the new text goes to a new `<file>.<random>.tmp`, is synced to disk and renamed over the file, so a power cut leaves
 * the old config or the new one, never half of each. That needs the file's folder to be writable: a single file
 * bind-mounted into a container cannot be replaced by a rename (EBUSY), which is why compose.yaml mounts the folder.
 * `editability` says whether saving can work here, and if not, why and what to change.
 *
 * Every process that writes the file (the gateway's page, the CLI, import, discover) holds `<file>.lock` from the
 * ETag check to the end of the write, so the check holds between processes too; a lock left by a process that ended
 * is broken once it is older than a save could take. A page save also writes `<file>.pending` before the file: the
 * new text's ETag, the previous text and what `.bak` held before, until the new config runs or the previous one is
 * back. A process that ended in between finds it when it starts (`recoverPending`) and puts the previous text back.
 * A save that is rolled back, either way, also gets `.bak` back as it was before it: the `.bak` is the config from
 * before the last change that took, which is what undo goes back to.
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
import { createHash, randomUUID } from "node:crypto"
import { notePath, notesWith } from "./ConfigNote.ts"
import { ownFilesOnly } from "./SafeFile.ts"
import { temporaryBeside, writeNewFile } from "./TempFile.ts"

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
  /** What `<file>.bak` held before this save wrote it, for a rollback to put back (`BackupBefore`). */
  readonly backupBefore: BackupBefore
}

/**
 * What `<file>.bak` held before a save replaced it: its text, `null` when there was none, and undefined when the
 * save wrote no `.bak` or could not read the one there, so a rollback leaves `.bak` alone.
 */
export type BackupBefore = string | null | undefined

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

/**
 * `<file>.pending`: the ETag of the text a page save wrote, the text it replaced, and what `.bak` held before that
 * save (`BackupBefore`; left out by a release before it, which a start then reads as "leave `.bak` alone").
 */
const Pending = Schema.fromJsonString(
  Schema.Struct({
    etag: Schema.String,
    previous: Schema.String,
    backup: Schema.optionalKey(Schema.NullOr(Schema.String))
  })
)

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

/** What makes the config editable under Docker Compose: config/ mounted, not the file (and never the whole folder). */
export const composeFix =
  "In compose.yaml, mount the gateway's config/ folder instead of the file: move ot-gateway.json and " +
  "ot-gateway.env into config/, replace the ot-gateway.json volume with `- ./config:/etc/ot-gateway` and add " +
  "`command: [/etc/ot-gateway/ot-gateway.json]` to the gateway service, then run docker compose up -d " +
  "(docs/status-page.md, “Editing in the status page”)."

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
   * A file that changed since (an edit from the CLI) is left as it is. Either way `.pending` goes. With
   * `backupBefore` (the save's), `.bak` gets back what it held before that save too, while it still holds
   * `previous`: the folder is as it was before the save, so undo still goes back one change.
   */
  readonly restore: (
    previous: string,
    saved: string,
    backupBefore?: BackupBefore
  ) => Effect.Effect<Restored, ConfigWriteFailed>
  /** `.pending` goes once the save of `saved` has ended (its config runs), unless another save's took its place. */
  readonly clearPending: (saved: string) => Effect.Effect<void>
  /** `<file>.bak`'s text, what the last save replaced; none while no save has kept one. */
  readonly previous: Effect.Effect<Option.Option<string>, ConfigUnreadable>
  /** At the start, before the config is read: a page save cut off before it ended gets its previous text back. */
  readonly recoverPending: Effect.Effect<Option.Option<Recovered>>
  readonly editability: Effect.Effect<Editability>
}

export class ConfigStore extends Context.Service<ConfigStore, ConfigStoreShape>()("@ot-gateway/gateway/ConfigStore") {
  /** The store for the config file at `path`. */
  static readonly layer = (path: string) => Layer.effect(ConfigStore, makeConfigStore(path))
}

// tla:config-save begin (test/tla/config-save/ConfigSave.tla: the permit and the lock file of a save)
/**
 * One writer at a time of the file at `path`, in this process (a permit) and between processes (`<path>.lock`): the
 * config's, and the env file's beside it.
 */
export const makeFileLock = Effect.fnUntraced(function* (path: string) {
  const fs = ownFilesOnly(yield* FileSystem.FileSystem)
  const writing = yield* Semaphore.make(1)
  const lockPath = `${path}.lock`
  // This boot of the machine (Linux; containers share it with the host), so a lock from before a power cut is stale.
  const bootId = yield* fs.readFileString("/proc/sys/kernel/random/boot_id").pipe(
    Effect.map((text) => text.trim()),
    Effect.orElseSucceed(() => "")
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
   * Whether the lock that holds `held` (its text) and was last written at `modified` was left by a process that
   * ended: written in an earlier boot of this machine (a power cut; Linux names each boot), written "in the future"
   * (the clock went back, as on a Pi without a clock after a power cut), or older than a save could take.
   */
  const isStale = (held: string, modified: number, now: number) => {
    const boot = held.split(" ")[0] ?? ""
    return (bootId !== "" && boot !== "" && boot !== bootId) || modified > now + 1_000 || now - modified > LOCK_STALE_MS
  }

  /**
   * One try at `<file>.lock`, created only if it is not there (O_EXCL) and holding this save's own text, so its
   * release removes only its own. True when it is ours; a file made but not written is removed again.
   */
  const tryLock = (mine: string) =>
    Effect.gen(function* () {
      // Written through the file wx created, never by its name again: a link put there meanwhile is not followed.
      const opened = yield* Effect.result(
        Effect.scoped(
          Effect.flatMap(fs.open(lockPath, { flag: "wx" }), (file) =>
            // Only a lock this save created is removed when writing it fails: one that could not be opened (taken,
            // or no file descriptor left) may be another save's.
            file.writeAll(new TextEncoder().encode(mine)).pipe(
              Effect.tapError(() => removeQuietly(lockPath)),
              Effect.as(file)
            )
          )
        )
      )
      if (Result.isFailure(opened)) {
        if (opened.failure.reason._tag === "AlreadyExists") return false
        return yield* writeFailed(lockPath)(opened.failure)
      }
      return true
    })

  /** When `file` was last written, in milliseconds; none when it is gone or cannot be read. */
  const modifiedAt = (file: string) =>
    fs.stat(file).pipe(
      Effect.map((info) => Option.map(info.mtime, (date) => date.getTime())),
      Effect.orElseSucceed(() => Option.none<number>())
    )

  /**
   * A stale lock set aside under a name of this save's own, then removed, but only when it is still the one judged
   * stale: when another save broke it first and took a new one, that one is put back (link fails if the name is
   * taken again meanwhile). The text alone does not tell: a process that ended before it wrote its lock leaves an
   * empty one, and so does every new lock until its text is written. When it was written does.
   */
  const breakStale = (held: string, modified: number, token: string) =>
    Effect.gen(function* () {
      const aside = `${lockPath}.${token}.broken`
      const moved = yield* Effect.result(fs.rename(lockPath, aside))
      if (Result.isFailure(moved)) return
      const text = yield* fs.readFileString(aside).pipe(Effect.orElseSucceed(() => held))
      const written = Option.getOrElse(yield* modifiedAt(aside), () => modified)
      if (text === held && written === modified) {
        yield* Effect.logWarning("broke a config lock left by a process that ended").pipe(
          Effect.annotateLogs({ path: lockPath })
        )
      } else {
        yield* fs.link(aside, lockPath).pipe(Effect.ignore)
      }
      yield* removeQuietly(aside)
    })

  /** Removes the lock only while it holds `mine`: a lock broken as stale and taken by another save stays theirs. */
  const releaseLock = (mine: string) =>
    fs.readFileString(lockPath).pipe(
      Effect.flatMap((held) =>
        held === mine
          ? removeQuietly(lockPath)
          : Effect.logWarning("the config lock was taken over while a save held it").pipe(
              Effect.annotateLogs({ path: lockPath })
            )
      ),
      Effect.catchTag("PlatformError", () => Effect.void)
    )

  /**
   * `body` under the process's permit and the lock file. A lock that is there is waited for, up to `wait` ms, and one
   * left by a process that ended is broken. The waiting can be interrupted; taking the lock and registering its
   * release cannot be torn apart.
   */
  const locked = <A, E>(body: Effect.Effect<A, E>, wait = LOCK_WAIT_MS) =>
    Effect.scoped(
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const token = randomUUID()
          const mine = `${bootId} ${process.pid} ${token}\n`
          const started = yield* Clock.currentTimeMillis
          let broke = false
          while (!(yield* tryLock(mine))) {
            const now = yield* Clock.currentTimeMillis
            const held = yield* fs.readFileString(lockPath).pipe(Effect.option)
            const modified = yield* modifiedAt(lockPath)
            // Broken once at most: a stale lock that does not go is waited for like any other, up to the limit.
            if (!broke && Option.isSome(held) && Option.isSome(modified) && isStale(held.value, modified.value, now)) {
              broke = true
              yield* breakStale(held.value, modified.value, token)
              continue
            }
            // One that cannot be read counts as held: only a try that takes it says it is free.
            if (now - started >= wait) return yield* lockBusy
            yield* restore(Effect.sleep(LOCK_RETRY))
          }
          yield* Effect.addFinalizer(() => releaseLock(mine))
          return yield* restore(body)
        })
      )
    ).pipe(Semaphore.withPermit(writing))

  return { locked, writing, removeQuietly }
})
// tla:config-save end

const noteFailed = (message: string) =>
  Effect.logDebug("could not note what saves the config").pipe(Effect.annotateLogs({ error: message }))

export const makeConfigStore = Effect.fn("makeConfigStore")(function* (configPath: string) {
  // What is read here is written back into the folder (as the .bak, or by undo): only the folder's own files.
  const fs = ownFilesOnly(yield* FileSystem.FileSystem)
  const paths = yield* Path.Path
  const path = paths.resolve(configPath)
  // tla:config-save begin (test/tla/config-save/ConfigSave.tla: the store's permit, Save's ETag check, WriteBak, WriteFile, Restore)
  // One save at a time: two browsers saving at once cannot both pass the ETag check. The lock file does the same
  // between processes: the page and the CLI.
  const { locked, writing, removeQuietly } = yield* makeFileLock(path)
  const pendingPath = `${path}.pending`

  const unreadable = (error: PlatformError) =>
    new ConfigUnreadable({ message: `could not read ${path}: ${error.message}` })

  const read = fs.readFileString(path).pipe(
    Effect.map((text): ConfigText => ({ text, etag: etagOf(text) })),
    Effect.mapError(unreadable)
  )

  /** `text` into `target` through a new `<target>.<random>.tmp`: written, synced, given `mode`, renamed over it. */
  const replaceFile = (
    target: string,
    text: string,
    mode: number,
    /** Runs once the new file is written and before it is `target`. */
    before: (temporary: string) => Effect.Effect<void> = () => Effect.void
  ) => {
    const temporary = temporaryBeside(target)
    return writeNewFile(temporary, text, { mode }).pipe(
      Effect.andThen(before(temporary)),
      Effect.andThen(fs.rename(temporary, target)),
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

  /** What saves `text`, for the gateway's audit log (ConfigNote.ts). A save goes on without it. */
  const leaveNote = (text: string, mode: number, fromPage: boolean) => (temporary: string) =>
    Effect.gen(function* () {
      const mtime = Option.getOrUndefined((yield* fs.stat(temporary)).mtime)?.getTime()
      if (mtime === undefined) return
      const notes = yield* notesWith(path, { etag: etagOf(text), mtime }, fromPage).pipe(
        Effect.provideService(FileSystem.FileSystem, fs)
      )
      yield* replaceFile(notePath(path), notes, mode)
    }).pipe(
      Effect.catchTags({
        PlatformError: (error) => noteFailed(error.message),
        ConfigWriteFailed: (error) => noteFailed(error.message)
      })
    )

  /**
   * The file's permission bits, so a config readable by its owner only stays that way; never more than reading for
   * the others, whatever the file has now.
   */
  const modeOf = fs.stat(path).pipe(
    Effect.map((info) => info.mode & 0o664),
    Effect.orElseSucceed(() => 0o644)
  )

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

  /**
   * After a rollback put `previous` back into the file, or a save did not get to write it: `.bak` gets back what it held before the save that is
   * rolled back, while it still holds `previous`, the text that save put there. So a save that did not start leaves
   * the backup as it was, and undo still goes back one change. A `.bak` that cannot be put back is logged: the file,
   * which says what runs, is right either way.
   */
  const restoreBackup = (previous: string, backupBefore: BackupBefore) =>
    Effect.gen(function* () {
      if (backupBefore === undefined) return
      const backup = `${path}.bak`
      const held = yield* fs.readFileString(backup).pipe(
        Effect.map(Option.some),
        Effect.catchTag("PlatformError", (error) =>
          error.reason._tag === "NotFound"
            ? Effect.succeed(Option.none<string>())
            : Effect.as(
                Effect.logWarning("could not read the config backup to put it back after a rolled back save").pipe(
                  Effect.annotateLogs({ path: backup, error: error.message })
                ),
                Option.none<string>()
              )
        )
      )
      if (Option.isNone(held) || held.value !== previous) return
      if (backupBefore === null) return yield* removeQuietly(backup)
      yield* replaceFile(backup, backupBefore, yield* modeOf).pipe(
        Effect.catchTag("ConfigWriteFailed", (error) =>
          Effect.logWarning("could not put the config backup from before a rolled back save back").pipe(
            Effect.annotateLogs({ path: backup, error: error.message })
          )
        )
      )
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
    // What .bak holds now, before this save replaces it: a rollback puts it back.
    const backupBefore: BackupBefore = backedUp
      ? yield* fs
          .readFileString(`${path}.bak`)
          .pipe(
            Effect.catchTag("PlatformError", (error) =>
              Effect.succeed(error.reason._tag === "NotFound" ? null : undefined)
            )
          )
      : undefined
    const pending = options?.pending === true
    // .pending first: a power cut after the .bak is written then finds what the .bak held, and the start puts it back.
    if (pending) {
      yield* replaceFile(
        pendingPath,
        JSON.stringify({
          etag: etagOf(text),
          previous: current.text,
          ...(backupBefore === undefined ? {} : { backup: backupBefore })
        }),
        mode
      )
    }
    // A save that did not write the file leaves no .pending behind, or the next start would take it for a cut off
    // save, and leaves the .bak as it was.
    const forget = pending ? removeQuietly(pendingPath) : Effect.void
    if (backedUp) yield* replaceFile(`${path}.bak`, current.text, mode).pipe(Effect.tapError(() => forget))
    yield* replaceFile(path, text, mode, leaveNote(text, mode, pending)).pipe(
      Effect.tapError(() => Effect.andThen(restoreBackup(current.text, backupBefore), forget))
    )
    // The file is this save's now: a .pending still there is from a page save that was cut off, and the start would
    // take the same text saved here (config undo after a page's Undo that was cut off) for that one and put it back.
    if (!pending) yield* removeQuietly(pendingPath)
    return {
      etag: etagOf(text),
      previous: current.text,
      config: checked.success,
      backedUp,
      backupBefore
    } satisfies SavedConfig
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

  const restore = Effect.fn("ConfigStore.restore")(function* (
    previous: string,
    saved: string,
    backupBefore?: BackupBefore
  ) {
    return yield* locked(
      Effect.gen(function* () {
        const now = yield* read.pipe(Effect.mapError((error) => new ConfigWriteFailed({ message: error.message })))
        const outcome: Restored = now.etag === etagOf(saved) ? "restored" : "changed"
        if (outcome === "restored") {
          yield* replaceFile(path, previous, yield* modeOf)
          yield* restoreBackup(previous, backupBefore)
        }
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
        // The file holds the previous text: put back here, or by a rollback cut off before it got to the .bak, or
        // never replaced by a save cut off after its .bak. In each the .bak goes back to what it held before.
        if (Option.isSome(found) && (Option.isSome(recovered) || now.text === found.value.previous)) {
          yield* restoreBackup(found.value.previous, found.value.backup)
        }
        yield* removeQuietly(pendingPath)
        return recovered
      }),
      // Longer than a lock takes to go stale: a process that ended holding it is restarted within seconds.
      LOCK_STALE_MS + 2_000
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

  const backupPath = `${path}.bak`
  const previous = fs.readFileString(backupPath).pipe(
    Effect.map(Option.some),
    Effect.catchTag("PlatformError", (error) =>
      error.reason._tag === "NotFound"
        ? Effect.succeed(Option.none<string>())
        : Effect.fail(new ConfigUnreadable({ message: `could not read ${backupPath}: ${error.message}` }))
    )
  )

  return ConfigStore.of({
    path,
    read,
    previous,
    check: checkConfigText,
    save,
    restore,
    clearPending: (saved) =>
      Semaphore.withPermit(writing)(
        Effect.flatMap(readPending, (found) =>
          Option.isSome(found) && found.value.etag !== etagOf(saved)
            ? Effect.void
            : fs
                .remove(pendingPath)
                .pipe(
                  Effect.catchTag("PlatformError", (error) =>
                    error.reason._tag === "NotFound"
                      ? Effect.void
                      : Effect.logError(
                          `could not remove ${pendingPath}: the next start would put the config from before this save back into ${path}; remove it by hand`
                        ).pipe(Effect.annotateLogs({ error: error.message }))
                  )
                )
        )
      ),
    recoverPending,
    editability: checkEditability(path).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, paths)
    )
  })
})
