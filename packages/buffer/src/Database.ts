/**
 * Opening the outbox file. The connection is configured for an SD card on a
 * Pi that one gateway owns:
 *
 * - `locking_mode = EXCLUSIVE`: the first write takes the file's lock and
 *   keeps it until the connection closes, so a second gateway on the same
 *   config cannot drain the same outbox. It fails to open with
 *   `BufferLocked` instead.
 * - `busy_timeout` 200 ms: `node:sqlite` is synchronous, so a busy wait
 *   blocks the event loop. A lock is either ours for good or someone else's,
 *   so waiting longer does not help.
 * - WAL with `synchronous = NORMAL`: commits do not wait for an fsync, only
 *   checkpoints do. Safe against the gateway crashing, without stalling an SD
 *   card with one fsync per buffered value. A checkpoint comes only every
 *   1,000 pages, so `flush` bounds what a power cut can lose in between.
 * - `auto_vacuum = INCREMENTAL` on new files, so the file shrinks again after
 *   an outage. Existing files keep their mode: converting needs a full VACUUM.
 *
 * A file SQLite reports as corrupt, or whose schema the migrations cannot
 * handle, is moved aside under a timestamped name and a fresh one is opened.
 */
import { SqliteClient, SqliteMigrator } from "@effect/sql-sqlite-node"
import { keepDatabasePrivate } from "@ot-gateway/core"
import {
  Clock,
  Context,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Option,
  Path,
  type PlatformError,
  Schema,
  Scope
} from "effect"
import { SqlClient } from "effect/sql"
import type { MigrationError } from "effect/sql/Migrator"
import type { SqlError } from "effect/sql/SqlError"
import { makeOutbox, outboxMigrations, withoutSpans } from "./Outbox.ts"
import type { Outbox } from "./Outbox.ts"

/** Another process (a second gateway on the same config, say) holds the outbox file. */
export class BufferLocked extends Schema.TaggedError<BufferLocked>()("BufferLocked", {
  path: Schema.String,
  message: Schema.String
}) {}

/** The file is damaged or has a schema the migrations cannot handle; moving it aside helps. */
export class BufferUnusable extends Schema.TaggedError<BufferUnusable>()("BufferUnusable", {
  path: Schema.String,
  message: Schema.String
}) {}

/** The file holds rows stored for another broker than the public one it is opened for. */
class BufferNotForBroker extends Schema.TaggedError<BufferNotForBroker>()("BufferNotForBroker", {
  path: Schema.String
}) {}

/** The outbox could not be opened for another reason (a read-only directory, say). */
export class BufferOpenFailed extends Schema.TaggedError<BufferOpenFailed>()("BufferOpenFailed", {
  path: Schema.String,
  message: Schema.String
}) {}

export interface OutboxDatabase {
  readonly outbox: Outbox
  /** Write a consistent copy of the database to `destination`, from this connection. */
  readonly backup: (destination: string) => Effect.Effect<void, SqlError>
  /**
   * Wait until everything committed so far is on the disk, where a power cut cannot take it: an fsync of the WAL
   * file, on Node's thread pool, so a slow card holds up neither the event loop nor SQLite. A checkpoint would do both.
   * After a power cut SQLite reads the WAL up to its last whole commit.
   */
  readonly flush: Effect.Effect<void, PlatformError.PlatformError>
  /** Device and inode of the file when it was opened; `undefined` if they could not be read. */
  readonly identity: string | undefined
  readonly close: Effect.Effect<void>
}

const busyTimeout = "200 millis"

/** SQLite's primary result code behind a failed statement, read from the `node:sqlite` error. */
const sqliteResultCode = (error: SqlError): number | undefined => {
  const cause: unknown = error.reason.cause
  if (typeof cause !== "object" || cause === null || !("errcode" in cause)) return undefined
  return typeof cause.errcode === "number" ? cause.errcode & 0xff : undefined
}

/** SQLITE_CORRUPT (11) or SQLITE_NOTADB (26): the file is damaged, or not a database at all. */
export const isCorrupt = (error: SqlError): boolean => {
  const code = sqliteResultCode(error)
  return code === 11 || code === 26
}

/** Device and inode of `path`, or `undefined` when it does not exist (or the platform has no inodes). */
export const fileIdentity = Effect.fnUntraced(function* (path: string) {
  const fs = yield* FileSystem.FileSystem
  const info = yield* Effect.option(fs.stat(path))
  return Option.match(info, {
    onNone: () => undefined,
    onSome: (stat) => Option.match(stat.ino, { onNone: () => undefined, onSome: (ino) => `${stat.dev}:${ino}` })
  })
})

const configure = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  // Before anything touches the file, so the lock and the vacuum mode apply from the start.
  yield* sql`PRAGMA locking_mode = EXCLUSIVE`
  const [pages] = yield* sql<{ readonly page_count: number }>`PRAGMA page_count`
  if (pages?.page_count === 0) yield* sql`PRAGMA auto_vacuum = INCREMENTAL`
  yield* sql`PRAGMA journal_mode = WAL`
  yield* sql`PRAGMA synchronous = NORMAL`
  // A write takes the exclusive lock now rather than at the first buffered value.
  yield* sql.withTransaction(Effect.void)
})

export interface OpenDatabaseOptions {
  /** The most the file may hold, in bytes; at the limit it takes no more rows, as on a full disk. Default: no limit. */
  readonly maxBytes?: number
  /**
   * The rows go to a public test broker, where anyone reads them. A file with rows from before the config named one is
   * moved aside: they may be values of a real site, which must not go there.
   */
  readonly publicBroker?: boolean
  /** Told the new name of a file that was moved aside for that, so that a config that does not start can put it back. */
  readonly onMovedAside?: (aside: string) => void
}

/** `PRAGMA user_version`: whose rows the file holds. 0 is a file from before the gateway noted it. */
const rowsFor = { ownBroker: 2, publicBroker: 1 } as const

const limitSize = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, maxBytes: number) {
  const [page] = yield* sql<{ readonly page_size: number }>`PRAGMA page_size`
  // A pragma takes no parameter; the value is a number of ours. SQLite never goes below the size the file has.
  yield* sql.unsafe(`PRAGMA max_page_count = ${Math.max(1, Math.floor(maxBytes / (page?.page_size ?? 4096)))}`)
})

/**
 * Whether the file holds rows that were not stored for a public broker, or may not have been: a file from before the
 * gateway noted it counts as such. Otherwise notes the broker it is opened for.
 */
const holdsPrivateRows = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, publicBroker: boolean) {
  const mark = publicBroker ? rowsFor.publicBroker : rowsFor.ownBroker
  const [version] = yield* sql<{ readonly user_version: number }>`PRAGMA user_version`
  if (version?.user_version === mark) return false
  if (publicBroker) {
    const [rows] = yield* sql<{ readonly n: number }>`SELECT COUNT(*) AS n FROM outbox`
    if ((rows?.n ?? 0) > 0) return true
  }
  yield* sql.unsafe(`PRAGMA user_version = ${mark}`)
  return false
})

/** Open, configure and migrate the database at `path`, once. */
const openOnce = (
  path: string,
  options: OpenDatabaseOptions
): Effect.Effect<
  OutboxDatabase,
  BufferLocked | BufferUnusable | BufferNotForBroker | BufferOpenFailed,
  FileSystem.FileSystem | Path.Path
> =>
  Effect.gen(function* () {
    const paths = yield* Path.Path
    const scope = yield* Scope.make()
    const opened = Effect.gen(function* () {
      yield* keepDatabasePrivate(path)
      const context = yield* Layer.buildWithScope(
        // Fresh: a reopen must get a new connection, not the memoized one.
        Layer.fresh(SqliteClient.layer({ filename: path, busyTimeout, disableWAL: true })),
        scope
      )
      const sql = Context.get(context, SqliteClient.SqliteClient)
      yield* configure(sql)
      yield* SqliteMigrator.run({ loader: outboxMigrations }).pipe(Effect.provideService(SqlClient.SqlClient, sql))
      if (options.maxBytes !== undefined) yield* limitSize(sql, options.maxBytes)
      if (yield* holdsPrivateRows(sql, options.publicBroker === true)) return yield* new BufferNotForBroker({ path })
      return sql
    }).pipe(
      Effect.catchTags({
        SqlError: (error) => {
          if (error.reason._tag === "LockTimeoutError") {
            return Effect.fail(
              new BufferLocked({
                path,
                message: `buffer file ${path} is locked by another process (a second gateway on the same config?)`
              })
            )
          }
          return Effect.fail(
            isCorrupt(error)
              ? new BufferUnusable({ path, message: error.message })
              : new BufferOpenFailed({ path, message: error.message })
          )
        },
        MigrationError: (error: MigrationError) =>
          Effect.fail(new BufferUnusable({ path, message: `migrations failed (${error.kind}): ${error.message}` }))
      }),
      withoutSpans,
      Effect.onExit((exit) => (Exit.isFailure(exit) ? Scope.close(scope, exit) : Effect.void))
    )
    const sql = yield* opened
    const fs = yield* FileSystem.FileSystem
    // SQLite keeps the WAL beside the file a symlink points to.
    const wal = `${yield* fs.realPath(path).pipe(Effect.orElseSucceed(() => path))}-wal`
    const syncFile = (file: string, flag: "r" | "r+") =>
      Effect.scoped(Effect.flatMap(fs.open(file, { flag }), (handle) => handle.sync))
    let entrySynced = false
    return {
      outbox: makeOutbox(sql),
      backup: (destination: string) => Effect.asVoid(sql.backup(destination)).pipe(withoutSpans),
      // Another handle on the same file flushes it as well. "r+": Windows flushes only a handle that may write.
      flush: Effect.gen(function* () {
        yield* syncFile(wal, "r+")
        if (entrySynced) return
        // SQLite makes a new WAL at each open, and some file systems keep a new file's name only once its folder is
        // synced. Windows does not let a folder be synced (EPERM) and does not need it; a folder that may not be read
        // (EACCES) never will be.
        yield* syncFile(paths.dirname(wal), "r").pipe(
          Effect.catchIf(
            (error) => error.reason._tag === "PermissionDenied",
            () => Effect.void
          )
        )
        entrySynced = true
      }).pipe(withoutSpans),
      identity: yield* fileIdentity(path),
      close: Scope.close(scope, Exit.void)
    }
  })

/** The 16 bytes every SQLite database starts with (https://sqlite.org/fileformat.html, 1.3 "The database header"). */
const SQLITE_HEADER = new TextEncoder().encode("SQLite format 3\0")

/**
 * Whether the file at `path` may be moved aside: it starts with SQLite's header or with zeros (a page a power cut
 * left unwritten), it is empty, or SQLite's WAL file is beside it, so it was a database. Any other file is not one
 * this gateway made (a config edit pointed the path at it), and it stays as it is.
 */
export const isDatabaseFile = Effect.fnUntraced(function* (path: string) {
  const fs = yield* FileSystem.FileSystem
  if (yield* fs.exists(`${path}-wal`).pipe(Effect.orElseSucceed(() => false))) return true
  const head = yield* fs.open(path, { flag: "r" }).pipe(
    Effect.flatMap((file) => file.readAlloc(SQLITE_HEADER.length)),
    Effect.scoped,
    Effect.orElseSucceed(() => Option.none<Uint8Array>())
  )
  return Option.match(head, {
    onNone: () => true,
    onSome: (bytes) =>
      bytes.every((byte) => byte === 0) ||
      (bytes.length === SQLITE_HEADER.length && bytes.every((byte, index) => byte === SQLITE_HEADER[index]))
  })
})

/** Rename the database and its WAL files to `<path>.<why>-<timestamp>`; returns the new name. */
const moveAside = Effect.fnUntraced(function* (path: string, why: "corrupt" | "other-broker") {
  const fs = yield* FileSystem.FileSystem
  const stamp = new Date(yield* Clock.currentTimeMillis).toISOString().replace(/[:.]/g, "-")
  const aside = `${path}.${why}-${stamp}`
  for (const suffix of ["", "-wal", "-shm"]) {
    if (yield* fs.exists(path + suffix)) yield* fs.rename(path + suffix, aside + suffix)
  }
  return aside
})

/** Undo a move aside: the file `aside` takes its place at `path` again, over the new one started there. */
export const putBack = Effect.fnUntraced(function* (path: string, aside: string) {
  const fs = yield* FileSystem.FileSystem
  // The new file's own WAL first: beside the old database it would be read as that one's.
  for (const suffix of ["-wal", "-shm", ""]) yield* fs.remove(path + suffix, { force: true })
  for (const suffix of ["-wal", "-shm", ""]) {
    if (yield* fs.exists(aside + suffix)) yield* fs.rename(aside + suffix, path + suffix)
  }
})

/**
 * Open the outbox at `path`, creating its directory. An unusable file is
 * moved aside and replaced by a fresh one, as is one whose rows must not go to
 * the public broker it is opened for. Fails with the reason when even that
 * does not work, so the caller can run without a buffer.
 */
export const openDatabase = (
  path: string,
  options: OpenDatabaseOptions = {}
): Effect.Effect<OutboxDatabase, BufferLocked | BufferOpenFailed, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const paths = yield* Path.Path
    yield* fs
      .makeDirectory(paths.dirname(path), { recursive: true })
      .pipe(
        Effect.catchTag("PlatformError", (error) =>
          Effect.fail(new BufferOpenFailed({ path, message: `cannot create the directory: ${error.message}` }))
        )
      )
    /** Move the file aside, say so, and open a new one in its place. */
    const startAnew = Effect.fnUntraced(function* (why: "corrupt" | "other-broker", line: string, error: string) {
      const aside = yield* moveAside(path, why).pipe(
        Effect.catchTag("PlatformError", (failure) =>
          Effect.fail(new BufferOpenFailed({ path, message: `${error}; moving it aside failed: ${failure.message}` }))
        )
      )
      yield* Effect.logError(line).pipe(Effect.annotateLogs({ path, movedTo: aside, error }))
      if (why === "other-broker") options.onMovedAside?.(aside)
      return yield* openOnce(path, options).pipe(
        Effect.catchTags({
          BufferUnusable: (again) => Effect.fail(new BufferOpenFailed({ path, message: again.message })),
          BufferNotForBroker: () => Effect.fail(new BufferOpenFailed({ path, message: error }))
        })
      )
    })
    return yield* openOnce(path, options).pipe(
      Effect.catchTags({
        BufferUnusable: (unusable) =>
          Effect.gen(function* () {
            if (!(yield* isDatabaseFile(path))) {
              return yield* new BufferOpenFailed({
                path,
                message: `${path} is not a SQLite database, so the gateway leaves it as it is: give buffer.path a file of its own`
              })
            }
            return yield* startAnew(
              "corrupt",
              "buffer file was unusable, moved it aside and started a new one",
              unusable.message
            )
          }),
        BufferNotForBroker: () =>
          startAnew(
            "other-broker",
            "buffer file holds values that may have been stored for another broker; they are not sent to a public test broker, so it was moved aside",
            "its rows may have been stored for another broker"
          )
      })
    )
  })
