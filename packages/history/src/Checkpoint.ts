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
 * Nothing writes to the file between the steps: this connection holds it alone (`locking_mode = EXCLUSIVE`), and a
 * checkpoint runs before the write or the prune that found it due. One that was cut short by an error starts over
 * first, or the write fails and its reads wait in memory. Only step 3 has no second try: after a failed fsync Linux
 * counts the lost pages as written, and SQLite does not copy them again, so the file is given up like a corrupt one.
 */
import { SqlError, UnknownError } from "effect/sql/SqlError"
import type { SqlClient } from "effect/sql"
import { Effect, FileSystem, Path, type PlatformError } from "effect"

/** SQLite's own threshold (`wal_autocheckpoint`), as a file size: 1,000 pages of 4 KiB with their frame headers. */
export const CHECKPOINT_BYTES = 1_000 * (4_096 + 24)

/** SQLITE_CORRUPT: the history moves a file whose writes fail with it aside and starts a new one. */
const SQLITE_CORRUPT = 11

const failed = (message: string, cause: unknown) => new SqlError({ reason: new UnknownError({ cause, message }) })

/** A failed sync as the failed write it causes. */
const step = (what: string) =>
  Effect.mapError((cause: PlatformError.PlatformError) =>
    failed(`${what} did not reach the disk: ${cause.message}`, cause)
  )

/**
 * Take the waiting for the disk over from SQLite, on an open connection in WAL mode that holds the file alone.
 * Whatever closes the connection must first run `handBack`, since SQLite checkpoints once more when it closes.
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
  const syncWal = Effect.scoped(Effect.flatMap(fs.open(wal, { flag: "r+" }), (handle) => handle.sync)).pipe(
    step("the history's WAL")
  )
  // Some file systems keep a new file's name only once its folder is synced. Others cannot sync a folder, and SQLite
  // ignores that too.
  const syncName = Effect.ignore(
    Effect.scoped(Effect.flatMap(fs.open(paths.dirname(wal), { flag: "r" }), (handle) => handle.sync))
  )

  let nameSynced = false
  // Also at the start: the gateway before may have been killed after it emptied the WAL and before that was synced.
  let unfinished = true
  let lost: SqlError | undefined

  // tla:history-checkpoint begin (Due, SyncWal, Copy, SyncDatabase, Truncate, SyncTruncated, Fail, Lose)
  /** Every page of the WAL copied, or a failure: nobody else has the file, so nothing may keep SQLite from it. */
  const copyAll = Effect.fnUntraced(function* (
    ask: Effect.Effect<
      ReadonlyArray<{ readonly busy: number; readonly log: number; readonly checkpointed: number }>,
      SqlError
    >
  ) {
    const [row] = yield* ask
    if (row === undefined || row.busy !== 0 || row.checkpointed < row.log) {
      return yield* failed("SQLite did not copy the whole WAL into the history's file", row)
    }
  })

  const checkpoint = Effect.gen(function* () {
    unfinished = true
    yield* syncWal
    if (!nameSynced) {
      yield* syncName
      nameSynced = true
    }
    yield* copyAll(sql`PRAGMA wal_checkpoint(PASSIVE)`)
    yield* database.sync.pipe(
      Effect.mapError((cause) => {
        lost = failed(`the disk lost a part of the history's file: ${cause.message}`, {
          errcode: SQLITE_CORRUPT,
          cause
        })
        return lost
      })
    )
    yield* copyAll(sql`PRAGMA wal_checkpoint(TRUNCATE)`)
    yield* syncWal
    unfinished = false
    // Cut short between its steps, the next write would start the WAL again before the database is on the disk.
  }).pipe(Effect.uninterruptible)

  /** Checkpoint when the WAL has grown past the threshold, or when the one before was cut short. */
  const whenDue = Effect.gen(function* () {
    if (lost !== undefined) return yield* lost
    if (!unfinished) {
      const size = yield* fs.stat(wal).pipe(
        Effect.map((info) => Number(info.size)),
        step("the history's WAL")
      )
      if (size < checkpointBytes) return
    }
    yield* checkpoint
  })
  // tla:history-checkpoint end

  return { whenDue }
})

/** SQLite does the waiting again: for the checkpoint it makes when the connection closes. */
export const handBack = (sql: SqlClient.SqlClient) => Effect.ignore(sql`PRAGMA synchronous = NORMAL`)
