/**
 * A checkpoint of the history's file waits for the disk beside the event loop, in the order that keeps the file whole
 * through a power cut. The power cut here: each file is, on its own, as it was when it was last synced, as it is now, or
 * a mix of both, 4 KiB block by block, since a disk takes unsynced writes in any order.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { describe, expect, it } from "@effect/vitest"
import { historyFailures } from "@ot-gateway/core"
import { Effect, Exit, FileSystem, Metric, PlatformError, Scope } from "effect"
import { TestClock } from "effect/testing"
import { spawnSync } from "node:child_process"
import * as fs from "node:fs"
import * as path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { type History, openHistory } from "../src/index.ts"

const empty = new Uint8Array()
const contentOf = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file) : empty)

const BLOCK = 4_096
/** What the disk may hold of a file that was `before` when it was last synced and is `now`. */
const survivors = (before: Uint8Array, now: Uint8Array) => {
  const mixed = (isNew: (block: number) => boolean) => {
    const file = new Uint8Array(now.length)
    for (let at = 0; at < now.length; at += BLOCK) {
      file.set((isNew(at / BLOCK) ? now : before).slice(at, Math.min(at + BLOCK, now.length)), at)
    }
    return file
  }
  const half = now.length / BLOCK / 2
  return [before, now, ...[0, 1].map((odd) => mixed((block) => block % 2 === odd)), mixed((block) => block > half)]
}

interface Sync {
  readonly file: string
  /** How long the WAL was when the sync began. */
  readonly wal: number
}

/** The real files, with every sync noted, the first that `fails` picks failing, and a power cut tried before and after each. */
const watchedDisk = (database: string, onDisk: ReadonlyArray<Uint8Array> = []) => {
  const wal = `${database}-wal`
  const syncs: Array<Sync> = []
  const faults: { fails: ((sync: Sync) => boolean) | undefined } = { fails: undefined }
  const synced = new Map<string, Uint8Array>([
    [database, onDisk[0] ?? empty],
    [wal, onDisk[1] ?? empty]
  ])
  let cuts = 0
  const cutPower = () => {
    for (const main of survivors(synced.get(database) ?? empty, contentOf(database))) {
      for (const log of survivors(synced.get(wal) ?? empty, contentOf(wal))) {
        const after = path.join(path.dirname(database), `after-cut-${cuts++}.sqlite`)
        fs.writeFileSync(after, main)
        fs.writeFileSync(`${after}-wal`, log)
        const reopened = new DatabaseSync(after)
        const [check] = reopened.prepare("PRAGMA integrity_check").all()
        reopened.close()
        expect(check, `after ${JSON.stringify(syncs)}`).toEqual({ integrity_check: "ok" })
        for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(after + suffix, { force: true })
      }
    }
  }
  const files = Effect.map(FileSystem.FileSystem, (real): FileSystem.FileSystem => ({
    ...real,
    open: (file, options) =>
      Effect.map(real.open(file, options), (handle) => ({
        [FileSystem.FileTypeId]: FileSystem.FileTypeId,
        stat: handle.stat,
        seek: (offset, from) => handle.seek(offset, from),
        read: (buffer, readOptions) => handle.read(buffer, readOptions),
        readAlloc: (size, readOptions) => handle.readAlloc(size, readOptions),
        truncate: (length) => handle.truncate(length),
        write: (buffer) => handle.write(buffer),
        writeAll: (buffer) => handle.writeAll(buffer),
        sync: Effect.gen(function* () {
          cutPower()
          const now = { file: path.basename(file), wal: contentOf(wal).length }
          syncs.push(now)
          if (faults.fails?.(now) === true) {
            faults.fails = undefined
            return yield* PlatformError.systemError({
              _tag: "Unknown",
              module: "FileSystem",
              method: "sync",
              pathOrDescriptor: file
            })
          }
          yield* handle.sync
          if (synced.has(file)) synced.set(file, contentOf(file))
          cutPower()
        })
      }))
  }))
  /** SQLite synced the file itself when it made it, before the history took over; its WAL it did not. */
  const opened = () => synced.set(database, contentOf(database)).set(wal, onDisk[1] ?? empty)
  const syncedOf = (file: string) => synced.get(file) ?? empty
  return { files, opened, syncedOf, syncs, faults, cutPower, cuts: () => cuts }
}

/** Everything the flush under way does is real I/O, which `TestClock.adjust` does not wait for; a read waits for it. */
const settle = (history: History) =>
  Effect.ignore(history.series({ device: "settle", point: "settle", from: 0, to: 1 }))

const POINTS = 40
/** Each power cut opens 25 databases: seconds here, longer on a busy CI runner. */
const SLOW = 30_000
const DAY = 86_400_000

describe("a checkpoint of the history", () => {
  const setup = Effect.gen(function* () {
    const real = yield* FileSystem.FileSystem
    const dir = yield* real.makeTempDirectoryScoped({ prefix: "ot-gateway-checkpoint-" })
    const database = path.join(yield* real.realPath(dir), "history.sqlite")
    const disk = watchedDisk(database)
    const gateway = yield* Scope.fork(yield* Effect.scope)
    const history = yield* openHistory(
      { path: database, retentionDays: 7 },
      // 40 points in a write: every second one or so finds a checkpoint due.
      { flushEveryMs: 60_000, checkpointBytes: 100_000 }
    ).pipe(Effect.provideService(FileSystem.FileSystem, yield* disk.files), Scope.provide(gateway))
    disk.opened()
    let minute = 0
    /** One read of each point, and the write that takes them. */
    const write = Effect.gen(function* () {
      for (let point = 0; point < POINTS; point++) history.sink.record("m", `p${point}`, minute, minute * 60_000)
      minute++
      yield* TestClock.adjust("1 minute")
      yield* settle(history)
    })
    /** How many reads of each point the rollups count: a batch written twice counts twice. */
    const counted = Effect.map(history.series({ device: "m", point: "p7", from: 0, to: 7 * 86_400_000 }), (series) =>
      series.buckets.reduce((sum, bucket) => sum + bucket.count, 0)
    )
    return { database, disk, gateway, history, write, counted }
  })

  it.effect(
    "syncs the WAL, then the database, then the emptied WAL, and survives a power cut at every step",
    () =>
      Effect.gen(function* () {
        const { disk, write, counted } = yield* setup
        for (let i = 0; i < 12; i++) {
          yield* write
          disk.cutPower()
        }
        expect(yield* counted).toBe(12)
        const wal = "history.sqlite-wal"
        // The folder once, for the WAL's name.
        const names = disk.syncs.map((sync) => sync.file).filter((file) => file.startsWith("history.sqlite"))
        expect(disk.syncs).toHaveLength(names.length + 1)
        expect(names.length).toBeGreaterThanOrEqual(9)
        expect(names).toEqual(names.map((_, index) => [wal, "history.sqlite", wal][index % 3]))
        const lengths = disk.syncs.filter((sync) => sync.file.startsWith("history.sqlite")).map((sync) => sync.wal > 0)
        expect(lengths).toEqual(lengths.map((_, index) => index % 3 !== 2))
        expect(disk.cuts()).toBeGreaterThan(500)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    SLOW
  )

  const steps: Record<string, (sync: Sync) => boolean> = {
    "the WAL": (sync) => sync.file.endsWith("-wal") && sync.wal > 0,
    "the emptied WAL": (sync) => sync.wal === 0
  }
  for (const [what, fails] of Object.entries(steps)) {
    it.effect(
      `keeps the reads waiting when ${what} does not reach the disk, and starts over before it writes`,
      () =>
        Effect.gen(function* () {
          const { disk, write, counted } = yield* setup
          const failures = Metric.withAttributes(historyFailures, { operation: "write" })
          const before = (yield* Metric.value(failures)).count
          yield* write
          disk.faults.fails = fails
          let writes = 1
          while (disk.faults.fails !== undefined) {
            yield* write
            writes++
          }
          expect((yield* Metric.value(failures)).count).toBe(before + 1)
          const failedAt = disk.syncs.length
          yield* write
          writes++
          // The checkpoint starts over: the WAL first.
          expect(disk.syncs[failedAt]?.file).toBe("history.sqlite-wal")
          disk.cutPower()
          expect(yield* counted).toBe(writes)
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
      SLOW
    )
  }

  it.effect(
    "gives up a file the disk lost a part of, and keeps the reads for a new one",
    () =>
      Effect.gen(function* () {
        const { database, disk, write, counted, gateway } = yield* setup
        for (let i = 0; i < 3; i++) yield* write
        disk.faults.fails = (sync) => sync.file === "history.sqlite"
        let writes = 3
        while (disk.faults.fails !== undefined) {
          yield* write
          writes++
        }
        const before = disk.syncs.length
        // Syncing it again would succeed and prove nothing: the file is not touched again.
        const asides = fs
          .readdirSync(path.dirname(database))
          .filter((name) => name.includes(".corrupt-") && name.endsWith("Z"))
        expect(asides).toHaveLength(1)
        disk.opened()
        yield* write
        yield* write
        expect(disk.syncs[before]?.file).toBe("history.sqlite-wal")
        // The batch that found it and the two after are in the new file; what was stored before went aside.
        expect(yield* counted).toBe(3)
        expect(writes).toBeGreaterThan(3)
        // Again within the hour: no second new file, and nothing more goes into the damaged one.
        disk.faults.fails = (sync) => sync.file === "history.sqlite"
        while (disk.faults.fails !== undefined) yield* write
        const touched = disk.syncs.length
        for (let i = 0; i < 3; i++) yield* write
        expect(disk.syncs).toHaveLength(touched)
        // When the gateway stops, the damaged file goes aside too: the next one must not take it for a whole one.
        yield* Scope.close(gateway, Exit.void)
        expect(fs.existsSync(database)).toBe(false)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    SLOW
  )

  it.effect(
    "starts over after a gateway that was killed before the emptied WAL was synced",
    () =>
      Effect.gen(function* () {
        const { database, disk, write } = yield* setup
        const killed = path.join(path.dirname(database), "killed.sqlite")
        const onDisk: Array<Uint8Array> = []
        for (let i = 0; i < 2; i++) yield* write
        disk.faults.fails = (sync) => {
          if (sync.wal > 0 || onDisk.length > 0) return false
          onDisk.push(disk.syncedOf(database), disk.syncedOf(`${database}-wal`))
          fs.copyFileSync(database, killed)
          fs.copyFileSync(`${database}-wal`, `${killed}-wal`)
          return false
        }
        while (onDisk.length === 0) yield* write
        const next = watchedDisk(killed, onDisk)
        const history = yield* openHistory({ path: killed, retentionDays: 7 }, { flushEveryMs: 60_000 }).pipe(
          Effect.provideService(FileSystem.FileSystem, yield* next.files)
        )
        for (let i = 0; i < 3; i++) {
          for (let point = 0; point < POINTS; point++) history.sink.record("m", `p${point}`, i, DAY + i * 60_000)
          yield* TestClock.adjust("1 minute")
          yield* settle(history)
          next.cutPower()
        }
        expect(next.cuts()).toBeGreaterThan(75)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    SLOW
  )

  it.effect(
    "writes where a folder cannot be synced",
    () =>
      Effect.gen(function* () {
        const { disk, write } = yield* setup
        const failures = Metric.withAttributes(historyFailures, { operation: "write" })
        const before = (yield* Metric.value(failures)).count
        disk.faults.fails = (sync) => !sync.file.startsWith("history.sqlite")
        yield* write
        expect(disk.faults.fails).toBeUndefined()
        // The checkpoint went on to its last step, at once.
        expect(disk.syncs.map((sync) => sync.wal > 0)).toEqual([true, true, true, false])
        expect((yield* Metric.value(failures)).count).toBe(before)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    SLOW
  )

  it.effect(
    "holds the file alone: another program can neither write to it nor open it as a second gateway would",
    () =>
      Effect.gen(function* () {
        // The real files alone: reading the database here, as the watched disk does, would drop SQLite's lock.
        const real = yield* FileSystem.FileSystem
        const database = path.join(yield* real.makeTempDirectoryScoped(), "history.sqlite")
        const history = yield* openHistory({ path: database, retentionDays: 7 }, { checkpointBytes: 1 })
        const write = Effect.gen(function* () {
          history.sink.record("m", "p", 1, 0)
          yield* TestClock.adjust("1 minute")
          yield* settle(history)
        })
        yield* write
        // Another process: within this one, SQLite keeps track of its own locks and never asks the file's.
        const other = (statement: string) =>
          spawnSync(process.execPath, [
            "-e",
            `new (require("node:sqlite").DatabaseSync)(process.argv[1]).exec(process.argv[2])`,
            database,
            statement
          ]).stderr.toString()
        expect(other("DELETE FROM readings")).toContain("database is locked")
        expect(other("PRAGMA wal_checkpoint(TRUNCATE)")).toContain("database is locked")
        yield* write
        expect(other("DELETE FROM readings")).toContain("database is locked")
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    SLOW
  )

  it.effect("says that another process has the file", () =>
    Effect.gen(function* () {
      const real = yield* FileSystem.FileSystem
      const database = path.join(yield* real.makeTempDirectoryScoped(), "history.sqlite")
      const holder = new DatabaseSync(database)
      holder.exec("PRAGMA locking_mode = EXCLUSIVE; CREATE TABLE t (a); INSERT INTO t VALUES (1)")
      const history = yield* openHistory({ path: database, retentionDays: 7 })
      const refused = yield* Effect.flip(history.series({ device: "m", point: "p", from: 0, to: 60_000 }))
      expect(refused.message).toContain("is locked by another process")
      holder.close()
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )
})
