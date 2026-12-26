/**
 * One life of the simulated gateway's process: its network, its files and its outbox, all of which stop at the
 * instant it is killed.
 *
 * A `gateway-restart` interrupts the gateway, which then says goodbye to the broker, deletes the rows it knows were
 * delivered and closes its files. A `gateway-kill` gives it none of that, as `kill -9`, the kernel's out-of-memory
 * killer or a crash do. It strikes at a call, not at a time: the n-th thing the gateway asks of the outside world
 * (a row stored or deleted, a file written, bytes sent), either before the call takes effect or after it did but
 * before the gateway hears back. So a seed can land between a value's acknowledgement and the deletion of its row.
 *
 * In here a killed gateway is an interrupted fiber too, and its finalizers do run. They reach nothing: every call
 * fails, the network drops what they send, and the outbox's files are put back as they were when it died, with the
 * WAL that closing the database would have folded in.
 */
import { openDatabase } from "@ot-gateway/buffer"
import type { MemoryNetwork, Network } from "@ot-gateway/core"
import { Deferred, Effect, Fiber, PlatformError } from "effect"
import * as Socket from "effect/socket/Socket"
import { classifySqliteError, SqlError } from "effect/sql/SqlError"
import * as fs from "node:fs"
import { DatabaseSync } from "node:sqlite"
import { synchronousFiles } from "./Files.ts"

/** Which call from now a kill strikes at, and whether that call still takes effect. */
export interface Strike {
  readonly calls: number
  readonly applied: boolean
}

/**
 * What the gateway's lives did to their outbox and how they ended, counted where it happens: a run that never got
 * there tested less than it says (`checkCoverage` in `Invariants.ts`).
 */
export interface OutboxCounts {
  stored: number
  /** Rows deleted because the outbox was over its limit. */
  overflowed: number
  /** How often each value (`valueKey`) was among them: the only values the gateway may lose. */
  readonly dropped: Map<string, number>
  /** Deletes that failed on a full disk. */
  deletesFailed: number
  /** Kills that struck at a call, not at the deadline, and those that left rows behind for the next life. */
  strikes: number
  killedWithRows: number
  /** Of those, the ones whose WAL the next life had to recover. */
  walsLeft: number
}

export const outboxCounts = (): OutboxCounts => ({
  stored: 0,
  overflowed: 0,
  dropped: new Map(),
  deletesFailed: 0,
  strikes: 0,
  killedWithRows: 0,
  walsLeft: 0
})

/** A gateway that asks nothing of the outside world that often within this time is killed where it stands. */
const STRIKE_DEADLINE = "1 minute"

const sqliteError = (message: string, errcode: number) =>
  new SqlError({
    reason: classifySqliteError(Object.assign(new Error(message), { code: "ERR_SQLITE_ERROR", errcode }), {
      message: "Failed to execute statement",
      operation: "execute"
    })
  })
/** What SQLite raises when the disk is full (SQLITE_FULL, 13), and for a file that is gone (SQLITE_IOERR, 10). */
const diskFull = () => sqliteError("database or disk is full", 13)
const diskGone = () => sqliteError("disk I/O error", 10)

/** The outbox's files: SQLite's database and its write-ahead log. */
const filesOf = (path: string) => [path, `${path}-wal`]

/** A value as the outbox and the broker both know it. */
export const valueKey = (message: { readonly topic: string; readonly payload: string }) =>
  `${message.topic} ${message.payload}`

/** The rows an outbox nobody has open holds. Opening and closing it folds its WAL in. */
export const rowsIn = (path: string) => {
  const database = new DatabaseSync(path)
  try {
    return Number(database.prepare("SELECT COUNT(*) AS n FROM outbox").get()?.["n"] ?? -1)
  } finally {
    database.close()
  }
}

export const makeGatewayProcess = (
  network: MemoryNetwork,
  host: string,
  disk: { readonly full: boolean },
  bufferPath: string,
  counts: OutboxCounts
) => {
  let alive = true
  let strike: { calls: number; readonly applied: boolean } | undefined
  let atDeath: ReadonlyArray<readonly [string, Uint8Array | undefined]> = []
  const died = Deferred.makeUnsafe<void>()
  const interrupted = Deferred.makeUnsafe<void>()

  const die = Effect.suspend(() => {
    if (alive) {
      alive = false
      network.kill(host)
      atDeath = filesOf(bufferPath).map((path) => [path, fs.existsSync(path) ? fs.readFileSync(path) : undefined])
    }
    return Deferred.succeed(died, undefined)
  })

  /** One call to the outside world: `gone` once the process is dead, and where an armed kill counts down. */
  const call = <A, E, R>(operation: Effect.Effect<A, E, R>, gone: Effect.Effect<A, E>): Effect.Effect<A, E, R> =>
    Effect.suspend(() => {
      if (!alive) return gone
      if (strike === undefined || strike.calls-- > 0) return operation
      // The process dies in here, so the call answers nobody: by the time it returns, `killAt` has interrupted the
      // gateway. It does return, since a step that cannot be interrupted would otherwise wait for it for good.
      counts.strikes++
      const dead = die.pipe(Effect.andThen(Deferred.await(interrupted)), Effect.andThen(gone))
      return strike.applied ? Effect.andThen(Effect.exit(operation), dead) : dead
    })

  const outside = network.host(host)
  const ownNetwork: Network = {
    ...outside,
    tcp: (options) =>
      Effect.map(outside.tcp(options), (socket) =>
        Socket.make({
          reader: socket.reader,
          writer: Effect.map(socket.writer, (writer) => ({
            write: (chunk) => call(writer.write(chunk), Effect.void),
            writeAll: (chunks) => call(writer.writeAll(chunks), Effect.void)
          }))
        })
      )
  }

  const files = synchronousFiles((method, path) =>
    call(
      Effect.void,
      Effect.fail(PlatformError.systemError({ _tag: "Unknown", module: "FileSystem", method, pathOrDescriptor: path }))
    )
  )

  /** A read of the outbox: nothing once the process is dead. */
  const read =
    <Args extends ReadonlyArray<unknown>, A, E>(operation: (...args: Args) => Effect.Effect<A, E>) =>
    (...args: Args) =>
      call<A, E | SqlError, never>(operation(...args), Effect.fail(diskGone()))
  /** A write: fails with SQLITE_FULL on a full disk too; `done` counts what it did, in the same step. */
  const write = <Args extends ReadonlyArray<unknown>, A, E>(
    operation: (...args: Args) => Effect.Effect<A, E>,
    done: (result: A) => void = () => {}
  ) =>
    read((...args: Args) =>
      Effect.suspend((): Effect.Effect<A, E | SqlError> =>
        disk.full
          ? Effect.fail(diskFull())
          : Effect.tap(operation(...args), (result) => Effect.sync(() => done(result)))
      )
    )
  const deletion = <A, E>(outcome: Effect.Effect<A, E>) =>
    Effect.tapError(outcome, () =>
      Effect.sync(() => {
        if (disk.full && alive) counts.deletesFailed++
      })
    )

  /**
   * The real outbox, except that every write fails with SQLITE_FULL while `disk.full` is set, as on an SD card that
   * filled up under the running gateway. Reads still work, as they do on a full disk.
   */
  const open: typeof openDatabase = (path) =>
    Effect.map(openDatabase(path), (database) => {
      const outbox = database.outbox
      return {
        ...database,
        // A dead process finds its file gone (every call fails) and would restore it over the one the next has opened,
        // on Node's thread pool, so that a busy machine ran the seed otherwise.
        backup: write(database.backup),
        outbox: {
          ...outbox,
          append: write(outbox.append, () => {
            counts.stored++
          }),
          remove: (ids) => deletion(write(outbox.remove)(ids)),
          removeThrough: (id) => deletion(write(outbox.removeThrough)(id)),
          // Read first which rows the limit takes: one more than that deleted is a value lost.
          dropOldest: write((count: number, after: number) =>
            Effect.gen(function* () {
              const { rows } = yield* outbox.oldest(count, after)
              const dropped = yield* outbox.dropOldest(count, after)
              counts.overflowed += dropped
              for (const row of rows) {
                counts.dropped.set(valueKey(row), (counts.dropped.get(valueKey(row)) ?? 0) + 1)
              }
              return dropped
            })
          ),
          oldest: read(outbox.oldest),
          count: read(outbox.count),
          vacuum: write(() => outbox.vacuum)()
        }
      }
    })

  return {
    network: ownNetwork,
    files,
    openDatabase: open,
    alive: () => alive,
    /** Kill the process at `at`, and wait until nothing of it runs any more. */
    killAt: Effect.fnUntraced(function* <A, E>(at: Strike, fiber: Fiber.Fiber<A, E>) {
      strike = { ...at }
      yield* Deferred.await(died).pipe(Effect.timeoutOrElse({ duration: STRIKE_DEADLINE, orElse: () => die }))
      const buried = yield* Effect.forkChild(Fiber.interrupt(fiber), { startImmediately: true })
      yield* Deferred.succeed(interrupted, undefined)
      yield* Fiber.join(buried)
    }),
    /** Put the outbox's files back as they were when the process died, for the next one to open. */
    leaveFiles: () => {
      for (const [path, bytes] of atDeath) {
        if (bytes === undefined) fs.rmSync(path, { force: true })
        else fs.writeFileSync(path, bytes)
      }
      // Counted on a copy: the next gateway has to find the WAL as the dead one left it.
      const copy = `${bufferPath}-copy`
      for (const [index, path] of filesOf(bufferPath).entries()) {
        if (fs.existsSync(path)) fs.copyFileSync(path, filesOf(copy)[index] ?? copy)
      }
      const rows = rowsIn(copy)
      for (const path of filesOf(copy)) fs.rmSync(path, { force: true })
      if (rows > 0) counts.killedWithRows++
      if (rows > 0 && fs.existsSync(`${bufferPath}-wal`)) counts.walsLeft++
    }
  }
}
