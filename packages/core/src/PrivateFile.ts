/** Files the gateway keeps for itself: the outbox and the history. */
import { Effect, FileSystem } from "effect"

/** What every SQLite database starts with. */
const sqliteHeader = "SQLite format 3"

/**
 * The SQLite file at `path`, made when it is missing, for this user alone: SQLite gives its -wal and -shm files the
 * same mode, and whoever may open one may lock it, which keeps the gateway from starting. A name SQLite reads itself
 * (`:memory:`, `file:`), a file that is no database, one of another user and a file system without modes stay as they
 * are.
 *
 * Only before the database is opened: closing any handle of a file drops the locks this process holds on it.
 */
export const keepDatabasePrivate = Effect.fnUntraced(
  function* (path: string) {
    if (path === ":memory:" || path.startsWith("file:")) return
    const fs = yield* FileSystem.FileSystem
    const ours = yield* Effect.scoped(fs.open(path, { flag: "ax", mode: 0o600 })).pipe(
      Effect.as(true),
      Effect.catch(() =>
        Effect.gen(function* () {
          const info = yield* fs.stat(path)
          if (info.type !== "File") return false
          if (info.size === 0n) return true
          const file = yield* fs.open(path, { flag: "r" })
          const start = new Uint8Array(sqliteHeader.length)
          yield* file.read(start)
          return new TextDecoder().decode(start) === sqliteHeader
        }).pipe(Effect.scoped)
      )
    )
    if (ours) yield* fs.chmod(path, 0o600)
  },
  (made) => Effect.ignore(made)
)
