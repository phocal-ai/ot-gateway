/**
 * A checkpoint of the history's file waits for the disk beside the event loop, in the order that keeps the file whole
 * through a power cut. The power cut here: each file is, on its own, as it was when it was last synced, as it is now, or
 * a mix of both, 4 KiB block by block, since a disk takes unsynced writes in any order.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { describe, expect, it } from "@effect/vitest"
import { historyFailures } from "@ot-gateway/core"
import { Effect, FileSystem, Metric, PlatformError } from "effect"
import { TestClock } from "effect/testing"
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
const watchedDisk = (database: string) => {
  const wal = `${database}-wal`
  const syncs: Array<Sync> = []
  const faults: { fails: ((sync: Sync) => boolean) | undefined } = { fails: undefined }
  const synced = new Map<string, Uint8Array>([
    [database, empty],
    [wal, empty]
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
  const opened = () => synced.set(database, contentOf(database))
  return { files, opened, syncs, faults, cutPower, cuts: () => cuts }
}

/** Everything the flush under way does is real I/O, which `TestClock.adjust` does not wait for; a read waits for it. */
const settle = (history: History) =>
  Effect.ignore(history.series({ device: "settle", point: "settle", from: 0, to: 1 }))

const POINTS = 40

describe("a checkpoint of the history", () => {
  const setup = Effect.gen(function* () {
    const real = yield* FileSystem.FileSystem
    const dir = yield* real.makeTempDirectoryScoped({ prefix: "ot-gateway-checkpoint-" })
    const database = path.join(yield* real.realPath(dir), "history.sqlite")
    const disk = watchedDisk(database)
    const history = yield* openHistory(
      { path: database, retentionDays: 7 },
      // 40 points in a write: every second one or so finds a checkpoint due.
      { flushEveryMs: 60_000, checkpointBytes: 100_000 }
    ).pipe(Effect.provideService(FileSystem.FileSystem, yield* disk.files))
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
    return { database, disk, history, write, counted }
  })

  it.effect("syncs the WAL, then the database, then the emptied WAL, and survives a power cut at every step", () =>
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
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  const steps: Record<string, (sync: Sync) => boolean> = {
    "the WAL": (sync) => sync.file.endsWith("-wal") && sync.wal > 0,
    "the database": (sync) => sync.file === "history.sqlite",
    "the emptied WAL": (sync) => sync.wal === 0
  }
  for (const [what, fails] of Object.entries(steps)) {
    it.effect(`keeps the reads waiting when ${what} does not reach the disk, and starts over before it writes`, () =>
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
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
    )
  }

  it.effect(
    "leaves the WAL alone while another process reads the file, and never waits for the disk itself after",
    () =>
      Effect.gen(function* () {
        const { database, disk, write, counted } = yield* setup
        yield* write
        const reader = new DatabaseSync(database, { readOnly: true })
        reader.exec("BEGIN")
        reader.prepare("SELECT COUNT(*) FROM readings").get()
        for (let i = 0; i < 6; i++) {
          yield* write
          disk.cutPower()
        }
        expect(contentOf(`${database}-wal`).length).toBeGreaterThan(100_000)
        reader.exec("COMMIT")
        reader.close()
        for (let i = 0; i < 6; i++) yield* write
        expect(yield* counted).toBe(13)
        expect(disk.syncs.at(-1)?.wal).toBe(0)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )
})
