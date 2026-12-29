/**
 * Store-and-forward against a controllable inner publisher, on a real SQLite
 * file in a temporary directory.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { SqliteClient } from "@effect/sql-sqlite-node"
import { describe, expect, it } from "@effect/vitest"
import {
  bufferDrained,
  bufferDropped,
  bufferFailures,
  bufferRows,
  bufferWritten,
  Publisher,
  PublishError,
  withMetricAttributes
} from "@ot-gateway/core"
import {
  Context,
  Deferred,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Logger,
  Metric,
  PlatformError,
  Queue,
  Scope,
  Tracer
} from "effect"
import { SqlClient } from "effect/sql"
import { TestClock } from "effect/testing"
import { DatabaseSync } from "node:sqlite"
import { BufferedPublisher, type BufferedPublisherOptions, openDatabase } from "../src/index.ts"

/** A broker stand-in: up or down, optionally refusing one topic. */
const makeBroker = () => {
  const state = { up: true, rejectTopic: undefined as string | undefined, delivered: [] as Array<string> }
  const layer = Layer.succeed(Publisher, {
    publish: (topic, payload) =>
      Effect.suspend(() => {
        if (!state.up) return Effect.fail(new PublishError({ topic, reason: "unavailable", message: "broker down" }))
        if (topic === state.rejectTopic) {
          return Effect.fail(new PublishError({ topic, reason: "rejected", message: "not authorized" }))
        }
        state.delivered.push(payload)
        return Effect.void
      })
  })
  return { state, layer }
}

/** A buffered publisher over `broker`, in `scope`, on `path`. */
const openBuffer = (
  path: string,
  broker: { readonly layer: Layer.Layer<Publisher> },
  scope: Scope.Scope,
  maxRows = 1000,
  options: BufferedPublisherOptions = {}
) =>
  BufferedPublisher({ path, maxRows }, { retryDelay: "20 millis", ...options }).pipe(
    Layer.provide(broker.layer),
    Layer.provide(NodeServices.layer),
    (layer) => Layer.buildWithScope(layer, scope),
    Effect.map((context) => Context.get(context, Publisher))
  )

const tempDatabase = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "ot-gateway-buffer-" })
  // A subdirectory that does not exist yet, to check it is created.
  return `${directory}/nested/buffer.sqlite`
}).pipe(Effect.provide(NodeServices.layer))

/**
 * For a test on virtual time. The check looks at the real file, which `TestClock.adjust` does not wait for. And the
 * drainer retries as seldom as the gateway's: 50 times a second, a virtual minute is 3,000 real queries.
 */
const virtualTime = { checkInterval: "1 day", retryDelay: "5 seconds" } as const

/** Poll until `condition` holds, failing the test after `timeoutMs`. */
const eventually = (condition: () => boolean, timeoutMs = 3000) =>
  Effect.gen(function* () {
    const deadline = Date.now() + timeoutMs
    while (!condition()) {
      if (Date.now() > deadline) return yield* Effect.die(new Error("condition not met in time"))
      yield* Effect.sleep("10 millis")
    }
  })

const counter = (metric: Metric.Counter<number>, attributes: Record<string, string>) =>
  Effect.map(Metric.value(Metric.withAttributes(metric, attributes)), (state) => state.count)

describe("BufferedPublisher", () => {
  it.live("passes values through while the broker is up", () =>
    Effect.gen(function* () {
      const broker = makeBroker()
      const publisher = yield* openBuffer(yield* tempDatabase, broker, yield* Effect.scope)
      yield* publisher.publish("t", "1")
      expect(broker.state.delivered).toEqual(["1"])
      expect(yield* counter(bufferWritten, { test: "through" })).toBe(0)
    }).pipe(withMetricAttributes({ test: "through" }))
  )

  it.live("says when a value was ready only for one that goes straight out, not for one it stored", () =>
    Effect.gen(function* () {
      let up = true
      const seen: Array<readonly [string, number | undefined]> = []
      const layer = Layer.succeed(Publisher, {
        publish: (topic, payload, options) =>
          Effect.suspend(() => {
            if (!up) return Effect.fail(new PublishError({ topic, reason: "unavailable", message: "broker down" }))
            seen.push([payload, options?.readyAt])
            return Effect.void
          })
      })
      const publisher = yield* openBuffer(yield* tempDatabase, { layer }, yield* Effect.scope)
      yield* publisher.publish("t", "straight", { readyAt: 1 })
      up = false
      yield* publisher.publish("t", "stored", { readyAt: 2 })
      up = true
      yield* eventually(() => seen.length === 2)
      expect(seen).toEqual([
        ["straight", 1],
        ["stored", undefined]
      ])
    })
  )

  it.live("keeps the database for the gateway's user alone, one from an earlier version too", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* tempDatabase
      yield* fs.makeDirectory(path.slice(0, path.lastIndexOf("/")))
      yield* fs.writeFileString(path, "", { mode: 0o644 })
      const broker = makeBroker()
      broker.state.up = false
      const publisher = yield* openBuffer(path, broker, yield* Effect.scope)
      yield* publisher.publish("t", "1")
      for (const file of [path, `${path}-wal`]) expect((yield* fs.stat(file)).mode & 0o077).toBe(0)
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.live("stores values while the broker is down and delivers them in order once it is back", () =>
    Effect.gen(function* () {
      const broker = makeBroker()
      const publisher = yield* openBuffer(yield* tempDatabase, broker, yield* Effect.scope)

      broker.state.up = false
      yield* publisher.publish("t", "1")
      yield* publisher.publish("t", "2")
      const rows = yield* Metric.value(Metric.withAttributes(bufferRows, { test: "outage" }))
      expect(rows.value).toBe(2)

      broker.state.up = true
      // Queued behind the stored values, even though the broker is up again.
      yield* publisher.publish("t", "3")
      yield* eventually(() => broker.state.delivered.length === 3)
      expect(broker.state.delivered).toEqual(["1", "2", "3"])
      expect(yield* counter(bufferWritten, { test: "outage" })).toBe(3)
      expect(yield* counter(bufferDrained, { test: "outage" })).toBe(3)
      const after = yield* Metric.value(Metric.withAttributes(bufferRows, { test: "outage" }))
      expect(after.value).toBe(0)
    }).pipe(withMetricAttributes({ test: "outage" }))
  )

  it.live("says when the backlog is out, once per outage", () =>
    Effect.gen(function* () {
      const broker = makeBroker()
      let drained = 0
      const publisher = yield* openBuffer(yield* tempDatabase, broker, yield* Effect.scope, 1000, {
        onDrained: Effect.sync(() => drained++)
      })
      yield* publisher.publish("t", "through")
      broker.state.up = false
      yield* publisher.publish("t", "1")
      yield* publisher.publish("t", "2")
      expect(drained).toBe(0)
      broker.state.up = true
      yield* eventually(() => drained === 1)
      expect(broker.state.delivered).toEqual(["through", "1", "2"])
    })
  )

  it.live("counts what waits under the buffer's own attributes, whichever device stored it", () =>
    Effect.gen(function* () {
      const broker = makeBroker()
      const publisher = yield* openBuffer(yield* tempDatabase, broker, yield* Effect.scope)
      broker.state.up = false
      // Each device's pipeline publishes inside its own `device` attribute.
      yield* publisher.publish("t/a", "1").pipe(withMetricAttributes({ device: "a" }))
      yield* publisher.publish("t/b", "2").pipe(withMetricAttributes({ device: "b" }))
      const rows = yield* Metric.value(Metric.withAttributes(bufferRows, { test: "per-device" }))
      expect(rows.value).toBe(2)
    }).pipe(withMetricAttributes({ test: "per-device" }))
  )

  it.live("does not buffer retained messages or messages the broker rejects", () =>
    Effect.gen(function* () {
      const broker = makeBroker()
      const publisher = yield* openBuffer(yield* tempDatabase, broker, yield* Effect.scope)

      broker.state.rejectTopic = "forbidden"
      const rejected = yield* Effect.flip(publisher.publish("forbidden", "x"))
      expect(rejected.reason).toBe("rejected")

      broker.state.up = false
      const retained = yield* Effect.flip(publisher.publish("s/b/d/p/$meta", "{}", { retain: true }))
      expect(retained.reason).toBe("unavailable")
      expect(yield* counter(bufferWritten, { test: "not-buffered" })).toBe(0)
    }).pipe(withMetricAttributes({ test: "not-buffered" }))
  )

  it.live("drops a stored message the broker rejects instead of blocking the queue", () =>
    Effect.gen(function* () {
      const broker = makeBroker()
      const publisher = yield* openBuffer(yield* tempDatabase, broker, yield* Effect.scope)

      broker.state.up = false
      yield* publisher.publish("ok", "1")
      yield* publisher.publish("forbidden", "2")
      yield* publisher.publish("ok", "3")
      broker.state.rejectTopic = "forbidden"
      broker.state.up = true

      yield* eventually(() => broker.state.delivered.length === 2)
      expect(broker.state.delivered).toEqual(["1", "3"])
      expect(yield* counter(bufferDropped, { test: "poison", reason: "rejected" })).toBe(1)
    }).pipe(withMetricAttributes({ test: "poison" }))
  )

  it.live("drops the oldest rows past maxRows, and says so once", () => {
    const lines: Array<string> = []
    return Effect.gen(function* () {
      const broker = makeBroker()
      const publisher = yield* openBuffer(yield* tempDatabase, broker, yield* Effect.scope, 3)

      broker.state.up = false
      yield* Effect.forEach(["1", "2", "3", "4", "5"], (value) => publisher.publish("t", value), { discard: true })
      expect(yield* counter(bufferDropped, { test: "overflow", reason: "overflow" })).toBe(2)
      expect(lines.filter((line) => line.includes("buffer is full"))).toHaveLength(1)

      broker.state.up = true
      yield* eventually(() => broker.state.delivered.length === 3)
      expect(broker.state.delivered).toEqual(["3", "4", "5"])
    }).pipe(
      withMetricAttributes({ test: "overflow" }),
      Effect.provide(Logger.layer([Logger.make(({ message }) => lines.push(String(message)))]))
    )
  })

  // test/tla/outbox OverflowSparesInFlight: overflow while a batch is out drops newer rows, never the batch's.
  it.live("spares the rows being delivered when the outbox overflows during a drain", () =>
    Effect.gen(function* () {
      const state = { up: false, refused: 0, started: 0, delivered: [] as Array<string> }
      const release = yield* Deferred.make<void>()
      // A broker that takes the batch and answers only once the test lets it.
      const broker = {
        layer: Layer.succeed(Publisher, {
          publish: (topic, payload) =>
            Effect.suspend(() => {
              if (!state.up) {
                state.refused += 1
                return Effect.fail(new PublishError({ topic, reason: "unavailable", message: "broker down" }))
              }
              state.started += 1
              return Effect.map(Deferred.await(release), () => {
                state.delivered.push(payload)
              })
            })
        })
      }
      let drained = 0
      const publisher = yield* openBuffer(yield* tempDatabase, broker, yield* Effect.scope, 3, {
        onDrained: Effect.sync(() => drained++)
      })

      yield* Effect.forEach(["1", "2", "3"], (value) => publisher.publish("t", value), { discard: true })
      // Two more refused attempts: the second is of a batch read after row 3 was stored, so the next one is 1, 2, 3.
      const refused = state.refused
      yield* eventually(() => state.refused >= refused + 2)
      state.up = true
      yield* eventually(() => state.started === 3)
      // The batch 1, 2, 3 is out and unanswered; two more values take the outbox past maxRows.
      yield* Effect.forEach(["4", "5"], (value) => publisher.publish("t", value), { discard: true })
      expect(yield* counter(bufferDropped, { test: "overflow-in-flight", reason: "overflow" })).toBe(2)

      yield* Deferred.succeed(release, undefined)
      yield* eventually(() => drained === 1)
      // The outbox is empty and only the batch arrived: 4 and 5 were the rows dropped, not 1, 2 or 3. (The broker
      // had the batch in memory, so its rows arrive either way; rows 4 or 5 arriving means the batch's were dropped.)
      expect(state.delivered).toEqual(["1", "2", "3"])
      expect(yield* counter(bufferDropped, { test: "overflow-in-flight", reason: "overflow" })).toBe(2)
    }).pipe(withMetricAttributes({ test: "overflow-in-flight" }))
  )

  it.live("drops a row that no longer decodes instead of stopping forwarding", () =>
    Effect.gen(function* () {
      const path = yield* tempDatabase
      const first = makeBroker()
      first.state.up = false
      const firstScope = yield* Scope.make()
      const before = yield* openBuffer(path, first, firstScope)
      yield* before.publish("t", "1")
      yield* Scope.close(firstScope, Exit.void)

      // A row this version cannot read (QoS 7), between two good ones.
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql`INSERT INTO outbox (topic, payload, qos, created_at) VALUES ('t', 'bad', 7, 0)`
        yield* sql`INSERT INTO outbox (topic, payload, qos, created_at) VALUES ('t', '3', 1, 0)`
      }).pipe(Effect.provide(SqliteClient.layer({ filename: path })))

      const second = makeBroker()
      yield* openBuffer(path, second, yield* Effect.scope)
      yield* eventually(() => second.state.delivered.length === 2)
      expect(second.state.delivered).toEqual(["1", "3"])
      expect(yield* counter(bufferDropped, { test: "unreadable", reason: "unreadable" })).toBe(1)
    }).pipe(withMetricAttributes({ test: "unreadable" }))
  )

  it.live("keeps stored values across a restart", () =>
    Effect.gen(function* () {
      const path = yield* tempDatabase
      const first = makeBroker()
      first.state.up = false
      const firstScope = yield* Scope.make()
      const before = yield* openBuffer(path, first, firstScope)
      yield* before.publish("t", "1")
      yield* before.publish("t", "2")
      yield* Scope.close(firstScope, Exit.void)

      const second = makeBroker()
      yield* openBuffer(path, second, yield* Effect.scope)
      yield* eventually(() => second.state.delivered.length === 2)
      expect(second.state.delivered).toEqual(["1", "2"])
    })
  )

  it.effect("loses no value to a power cut once flushed, and flushes nothing while idle", () =>
    Effect.gen(function* () {
      const real = yield* FileSystem.FileSystem
      const path = yield* tempDatabase
      const kept = `${path}.after-power-cut`
      // Reached through a symlink: SQLite keeps the WAL beside the file itself.
      const link = `${path}.link`
      yield* real.makeDirectory(path.slice(0, path.lastIndexOf("/")))
      yield* real.writeFile(path, new Uint8Array())
      yield* real.symlink(path, link)
      let started = 0
      const flushed = yield* Queue.unbounded<void>()
      // What the disk keeps when the power goes: the files as they were when the WAL was last flushed.
      const flush = (sync: Effect.Effect<void, PlatformError.PlatformError>) =>
        Effect.sync(() => started++).pipe(
          Effect.andThen(sync),
          Effect.andThen(real.copyFile(path, kept)),
          Effect.andThen(real.copyFile(`${path}-wal`, `${kept}-wal`))
        )
      const disk = FileSystem.make({
        ...real,
        open: (file, options) =>
          Effect.map(real.open(file, options), (handle) =>
            file.endsWith("-wal") ? { ...handle, sync: flush(handle.sync) } : handle
          )
      })
      const broker = makeBroker()
      const publisher = yield* openBuffer(link, broker, yield* Effect.scope, 1000, {
        ...virtualTime,
        openDatabase: (file, options) =>
          openDatabase(file, options).pipe(
            Effect.provideService(FileSystem.FileSystem, disk),
            // Told once the whole flush is over: the clock moves on only when no real file work is left.
            Effect.map((database) => ({
              ...database,
              flush: Effect.tap(database.flush, () => Queue.offer(flushed, undefined))
            }))
          )
      })
      const survivors = Effect.scoped(
        Effect.gen(function* () {
          const database = yield* Effect.acquireRelease(openDatabase(kept), (opened) => opened.close)
          return (yield* database.outbox.oldest(10, 0)).rows.map((row) => row.payload)
        })
      )

      yield* publisher.publish("t", "through")
      yield* TestClock.adjust("10 seconds")
      broker.state.up = false
      yield* publisher.publish("t", "1")
      yield* publisher.publish("t", "2")
      yield* TestClock.adjust("4 seconds")
      expect(started).toBe(0)
      yield* TestClock.adjust("1 second")
      yield* Queue.take(flushed)
      expect(yield* survivors).toEqual(["1", "2"])

      // Nothing changes, though the drainer keeps trying the broker: nothing to flush.
      yield* TestClock.adjust("1 minute")
      expect(started).toBe(1)

      // Delivered rows leave the disk as well, so a power cut after the outage sends none of them again.
      broker.state.up = true
      yield* TestClock.adjust("5 seconds")
      expect(broker.state.delivered).toEqual(["through", "1", "2"])
      yield* TestClock.adjust("5 seconds")
      yield* Queue.take(flushed)
      expect(yield* survivors).toEqual([])
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("says once that the disk does not take a flush, tries again, and says when it does", () => {
    const lines: Array<string> = []
    let outcome: Effect.Effect<void, PlatformError.PlatformError> = Effect.fail(
      PlatformError.systemError({ _tag: "Unknown", module: "FileSystem", method: "sync" })
    )
    let flushes = 0
    const flush = Effect.suspend(() => {
      flushes++
      return outcome
    })
    const failures = counter(bufferFailures, { test: "flush", operation: "flush" })
    return Effect.gen(function* () {
      const broker = makeBroker()
      broker.state.up = false
      const publisher = yield* openBuffer(yield* tempDatabase, broker, yield* Effect.scope, 1000, {
        ...virtualTime,
        openDatabase: (path, options) => Effect.map(openDatabase(path, options), (database) => ({ ...database, flush }))
      })
      yield* publisher.publish("t", "1")
      yield* TestClock.adjust("4 seconds")
      expect(flushes).toBe(0)
      yield* TestClock.adjust("6 seconds")
      expect(flushes).toBe(2)
      expect(yield* failures).toBe(2)
      expect(lines.filter((line) => line.includes("cannot flush"))).toHaveLength(1)

      outcome = Effect.void
      yield* TestClock.adjust("5 seconds")
      expect(lines.filter((line) => line.includes("flushes its file to the disk again"))).toHaveLength(1)

      // One that hangs is reported after 30 seconds and never joined by a second.
      const release = yield* Deferred.make<void>()
      outcome = Deferred.await(release)
      yield* publisher.publish("t", "2")
      yield* TestClock.adjust("1 minute")
      expect(flushes).toBe(4)
      expect(yield* failures).toBe(3)
      yield* Deferred.succeed(release, undefined)
      yield* TestClock.adjust("1 second")
      expect(lines.filter((line) => line.includes("flushes its file to the disk again"))).toHaveLength(2)
    }).pipe(
      withMetricAttributes({ test: "flush" }),
      Effect.provide(Logger.layer([Logger.make(({ message }) => lines.push(String(message)))]))
    )
  })

  it.effect("flushes rows a killed gateway left behind, though nothing new comes in", () =>
    Effect.gen(function* () {
      const path = yield* tempDatabase
      const broker = makeBroker()
      broker.state.up = false
      const before = yield* Scope.make()
      yield* (yield* openBuffer(path, broker, before)).publish("t", "1")
      yield* Scope.close(before, Exit.void)

      let flushes = 0
      const flush = Effect.sync(() => {
        flushes++
      })
      yield* openBuffer(path, broker, yield* Effect.scope, 1000, {
        ...virtualTime,
        openDatabase: (file, options) => Effect.map(openDatabase(file, options), (database) => ({ ...database, flush }))
      })
      yield* TestClock.adjust("5 seconds")
      expect(flushes).toBe(1)
    })
  )

  it.live("exports no span for its SQL statements, so the trace sampler is not bypassed", () => {
    const names: Array<string> = []
    const tracer = Tracer.make({
      span: (options) => {
        names.push(options.name)
        return new Tracer.NativeSpan(options)
      }
    })
    return Effect.gen(function* () {
      const broker = makeBroker()
      const publisher = yield* openBuffer(yield* tempDatabase, broker, yield* Effect.scope)
      broker.state.up = false
      // Buffered on the publish path, inside a poll cycle's span.
      yield* publisher.publish("t", "1").pipe(Effect.withSpan("Device.pollCycle"))
      broker.state.up = true
      yield* eventually(() => broker.state.delivered.length === 1)
      // The caller's own span stays; only the SQL statements under it are gone.
      expect(names).toContain("Device.pollCycle")
      expect(names.filter((name) => name.startsWith("sql"))).toEqual([])
    }).pipe(Effect.withTracer(tracer), withMetricAttributes({ test: "tracing" }))
  })
})

describe("openDatabase", () => {
  it.live("drops what an earlier release stored for a public broker, and nothing else", () =>
    Effect.gen(function* () {
      const path = yield* tempDatabase
      /** Marks the file as a release before this one did, then opens it, adds a row and says how many it holds. */
      const appendTo = (mark: number | undefined) =>
        Effect.gen(function* () {
          if (mark !== undefined) {
            const file = new DatabaseSync(path)
            file.exec(`PRAGMA user_version = ${mark}`)
            file.close()
          }
          const database = yield* openDatabase(path)
          yield* database.outbox.append("t", "1", 1, 0)
          const rows = yield* database.outbox.count()
          yield* database.close
          return rows
        })
      expect(yield* appendTo(undefined)).toBe(1)
      expect(yield* appendTo(undefined)).toBe(2)
      // 0: from before v0.43, which did not note whose rows they are. They may be the site's.
      expect(yield* appendTo(0)).toBe(3)
      expect(yield* appendTo(1)).toBe(1)
      const file = new DatabaseSync(path)
      expect(file.prepare("PRAGMA user_version").get()).toEqual({ user_version: 2 })
      file.close()
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.live("takes no more rows once the file has its size, and takes them again after some are gone", () =>
    Effect.gen(function* () {
      const database = yield* openDatabase(yield* tempDatabase, { maxBytes: 200_000 })
      const fill = Effect.gen(function* () {
        let stored = 0
        while (Exit.isSuccess(yield* Effect.exit(database.outbox.append("t", "x".repeat(10_000), 1, 0)))) stored++
        return stored
      })
      const stored = yield* fill
      expect(stored).toBeGreaterThan(5)
      expect(stored).toBeLessThan(20)
      yield* database.outbox.dropOldest(3, 0)
      expect(yield* fill).toBeGreaterThan(0)
      yield* database.close
    }).pipe(Effect.provide(NodeServices.layer))
  )
})
