/**
 * Checkpoints of the history's file that do not wait for the disk on the event loop.
 *
 * SQLite copies its WAL into the database every 1,000 pages, inside a commit, and waits for the disk twice while it
 * does (with `synchronous = NORMAL`). `node:sqlite` is synchronous, so on a Pi's SD card that commit held up every
 * device, keepalive and deadline for a few hundred milliseconds, and now and then for more than a second. Here SQLite
 * never waits for the disk (`synchronous = OFF`, no checkpoint of its own), and the gateway does the waiting on
 * Node's thread pool, in the order that keeps the file whole through a power cut:
 *
 * 1. fsync the WAL: a cut during step 2 leaves a half-written database, which the WAL repairs.
 * 2. Copy the WAL into the database (writes to the page cache only).
 * 3. fsync the database: from here on the WAL is not needed.
 * 4. Truncate the WAL. Before step 3 that would throw away the only whole copy.
 * 5. fsync the WAL's new length. A WAL that starts again over its old frames can reach the disk out of order, and a
 *    cut then replays old frames over a newer database (https://sqlite.org/src/info/ff5be73dee): that is why SQLite
 *    waits for the header of a restarted WAL. An empty file has no old frames.
 *
 * Nothing writes to the file between the steps: a checkpoint runs before the write or the prune that found it due,
 * and one that was cut short by an error is finished first, or the write fails and its reads wait in memory.
 */
import { SqlError, UnknownError } from "effect/sql/SqlError"
import type { SqlClient } from "effect/sql"
import { Effect, FileSystem, Path } from "effect"

/** SQLite's own threshold (`wal_autocheckpoint`), as a file size: 1,000 pages of 4 KiB with their frame headers. */
export const CHECKPOINT_BYTES = 1_000 * (4_096 + 24)

export interface Checkpointer {
  /** Checkpoint when the WAL has grown past the threshold, or when the one before was cut short. */
  readonly whenDue: Effect.Effect<void, SqlError>
}

/**
 * Take the waiting for the disk over from SQLite, on an open connection in WAL mode. Whatever closes the connection
 * must first run `handBack`, since SQLite checkpoints once more when it closes. Without a file of its own to sync
 * (`:memory:`, or one that cannot be opened for writing) SQLite keeps doing it.
 */
export const takeOverCheckpoints = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  /** A handle on the database file, opened before SQLite's and closed after it: closing one drops SQLite's locks. */
  database: FileSystem.File,
  databasePath: string,
  checkpointBytes: number
) {
  const fs = yield* FileSystem.FileSystem
  const paths = yield* Path.Path
  // SQLite keeps the WAL beside the file a symlink points to.
  const wal = `${yield* fs.realPath(databasePath)}-wal`
  yield* sql`PRAGMA wal_autocheckpoint = 0`
  yield* sql`PRAGMA synchronous = OFF`

  // "r+": Windows flushes only a handle that may write. SQLite holds no locks on the WAL, so closing it drops none.
  const syncWal = Effect.scoped(Effect.flatMap(fs.open(wal, { flag: "r+" }), (handle) => handle.sync))
  // Some file systems keep a new file's name only once its folder is synced. Windows does not let a folder be synced
  // (EPERM) and does not need it; a folder that may not be read (EACCES) never will be.
  const syncName = Effect.scoped(
    Effect.flatMap(fs.open(paths.dirname(wal), { flag: "r" }), (handle) => handle.sync)
  ).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "PermissionDenied",
      () => Effect.void
    )
  )

  let nameSynced = false
  // Also at the start: the gateway before may have been killed after it emptied the WAL and before that was synced.
  let unfinished = true

  // tla:history-checkpoint begin (SyncWal, Copy, SyncDatabase, Truncate, SyncTruncated, Fail)
  const checkpoint = Effect.gen(function* () {
    unfinished = true
    yield* syncWal
    if (!nameSynced) {
      yield* syncName
      nameSynced = true
    }
    const [copied] = yield* sql<{ readonly log: number; readonly checkpointed: number }>`PRAGMA wal_checkpoint(PASSIVE)`
    // Another process reads an older state of the file: SQLite keeps the WAL as it is until all of it is copied.
    if (copied === undefined || copied.checkpointed < copied.log) {
      unfinished = false
      return
    }
    yield* database.sync
    const [truncated] = yield* sql<{ readonly busy: number }>`PRAGMA wal_checkpoint(TRUNCATE)`
    // A reader kept the WAL from being emptied, so the next write starts it again over its old frames: SQLite waits
    // for that header itself until a later checkpoint has emptied it.
    if (truncated?.busy !== 0) {
      yield* sql`PRAGMA synchronous = NORMAL`
      unfinished = false
      return
    }
    yield* syncWal
    yield* sql`PRAGMA synchronous = OFF`
    unfinished = false
  }).pipe(
    // Cut short between its steps, the next write would start the WAL again before the database is on the disk.
    Effect.uninterruptible,
    Effect.catchTag("PlatformError", (cause) =>
      Effect.fail(new SqlError({ reason: new UnknownError({ cause, message: `checkpoint: ${cause.message}` }) }))
    )
  )

  const whenDue = Effect.gen(function* () {
    if (!unfinished) {
      const size = yield* fs.stat(wal).pipe(
        Effect.map((info) => Number(info.size)),
        // No WAL yet.
        Effect.orElseSucceed(() => 0)
      )
      if (size < checkpointBytes) return
    }
    yield* checkpoint
  })
  // tla:history-checkpoint end

  return { whenDue } satisfies Checkpointer
})

/** SQLite does the waiting again: for the checkpoint it makes when the connection closes. */
export const handBack = (sql: SqlClient.SqlClient) => Effect.ignore(sql`PRAGMA synchronous = NORMAL`)
