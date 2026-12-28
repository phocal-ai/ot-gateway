/**
 * The config file behind the status page's editor: a save is refused when the file changed since it was read or
 * the candidate is invalid (every issue with its path), keeps the previous text as `.bak`, replaces the file whole
 * and keeps its permissions; and the store says when saving cannot work here, and why.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { describe, expect, it } from "@effect/vitest"
import { Clock, Effect, Fiber, FileSystem, Option } from "effect"
import { TestClock } from "effect/testing"
import { chmodSync, existsSync, readFileSync, statSync } from "node:fs"
import { stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { checkEditability, etagOf, LOCK_STALE_MS, LOCK_WAIT_MS, makeConfigStore } from "../src/ConfigStore.ts"

const valid = (site: string) =>
  `${JSON.stringify({ site, building: "b", mqtt: { url: "mqtt://localhost:1883" }, devices: [] }, null, 2)}\n`

/** A valid config with one simulated device: one that a save backs up. */
const withDevice = (site: string) =>
  `${JSON.stringify(
    {
      site,
      building: "b",
      mqtt: { url: "mqtt://localhost:1883" },
      devices: [
        {
          id: "sim",
          protocol: "simulator",
          points: [{ id: "p", name: "P", waveform: "sine", min: 0, max: 1, periodSeconds: 60 }]
        }
      ]
    },
    null,
    2
  )}\n`

/** A folder of its own with `ot-gateway.json` in it, and the store for that file. */
const folderWithConfig = (text: string, mode = 0o644) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const folder = yield* fs.makeTempDirectoryScoped()
    const path = `${folder}/ot-gateway.json`
    yield* fs.writeFileString(path, text, { mode })
    const store = yield* makeConfigStore(path)
    return { fs, folder, path, store }
  })

/** A lock another process of this boot took: this machine's boot id (Linux), a pid and a token. */
const otherLock = (
  boot = existsSync("/proc/sys/kernel/random/boot_id")
    ? readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()
    : ""
) => `${boot} 4242 other-token\n`

/**
 * Let `fiber`, which does real file I/O and waits on the TestClock, run to its end: virtual time in 10 ms steps.
 * Each step waits for a few file system calls of its own, so virtual time never runs ahead of the fiber's: turns of
 * the event loop alone spin thousands of times while one of its calls waits on a busy machine, and ten virtual
 * seconds on, a lock taken "just now" looked stale.
 */
const untilDone = <A, E>(fiber: Fiber.Fiber<A, E>) =>
  Effect.gen(function* () {
    for (let step = 0; step < 5_000 && fiber.pollUnsafe() === undefined; step++) {
      yield* TestClock.adjust("10 millis")
      // As many calls as one turn of the fiber's wait makes, behind them in the same queue; not a timer.
      for (let call = 0; call < 8; call++) yield* Effect.promise(() => stat(tmpdir()))
      yield* Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)))
    }
    return yield* Fiber.await(fiber)
  })

describe("ConfigStore", () => {
  it.effect("reads the file with an ETag that changes with its text", () =>
    Effect.gen(function* () {
      const { store } = yield* folderWithConfig(valid("s"))
      const file = yield* store.read
      expect(file).toEqual({ text: valid("s"), etag: etagOf(valid("s")) })
      expect(etagOf(valid("s"))).not.toBe(etagOf(valid("t")))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("saves a valid config atomically and keeps the previous one as .bak, with the file's permissions", () =>
    Effect.gen(function* () {
      const { fs, folder, path, store } = yield* folderWithConfig(withDevice("before"), 0o600)
      const { etag } = yield* store.read
      const saved = yield* store.save(withDevice("after"), etag)
      expect(saved.etag).toBe(etagOf(withDevice("after")))
      expect(saved.previous).toBe(withDevice("before"))
      expect(saved.config.site).toBe("after")
      expect(saved.backedUp).toBe(true)
      expect(yield* fs.readFileString(path)).toBe(withDevice("after"))
      expect(yield* fs.readFileString(`${path}.bak`)).toBe(withDevice("before"))
      expect(statSync(path).mode & 0o777).toBe(0o600)
      expect(statSync(`${path}.bak`).mode & 0o777).toBe(0o600)
      // Nothing left behind but the config and its backup.
      expect((yield* fs.readDirectory(folder)).toSorted()).toEqual([
        "ot-gateway.json",
        "ot-gateway.json.bak",
        "ot-gateway.json.changed-by"
      ])
      // Put back after a failed apply.
      expect(yield* store.restore(saved.previous, withDevice("after"))).toBe("restored")
      expect(yield* fs.readFileString(path)).toBe(withDevice("before"))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("keeps no .bak of the empty config init wrote, the first time; every later save keeps one", () =>
    Effect.gen(function* () {
      const { fs, folder, path, store } = yield* folderWithConfig(valid("fresh"))
      const first = yield* store.save(withDevice("fresh"), (yield* store.read).etag)
      expect(first.backedUp).toBe(false)
      expect((yield* fs.readDirectory(folder)).toSorted()).toEqual(["ot-gateway.json", "ot-gateway.json.changed-by"])
      const second = yield* store.save(withDevice("second"), (yield* store.read).etag)
      expect(second.backedUp).toBe(true)
      expect(yield* fs.readFileString(`${path}.bak`)).toBe(withDevice("fresh"))
      // With a .bak there, even an empty config is backed up: undo must not jump past it.
      yield* store.save(valid("empty"), (yield* store.read).etag)
      const fourth = yield* store.save(withDevice("again"), (yield* store.read).etag)
      expect(fourth.backedUp).toBe(true)
      expect(yield* fs.readFileString(`${path}.bak`)).toBe(valid("empty"))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("refuses a save when the file changed since it was read, and writes nothing", () =>
    Effect.gen(function* () {
      const { fs, path, store } = yield* folderWithConfig(valid("before"))
      const { etag } = yield* store.read
      // A hand edit meanwhile.
      yield* fs.writeFileString(path, valid("by-hand"))
      const conflict = yield* Effect.flip(store.save(valid("from-page"), etag))
      expect(conflict._tag).toBe("ConfigConflict")
      expect(conflict).toMatchObject({ etag: etagOf(valid("by-hand")) })
      expect(yield* fs.readFileString(path)).toBe(valid("by-hand"))
      expect(yield* fs.exists(`${path}.bak`)).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("refuses an invalid config with every issue and its path, and writes nothing", () =>
    Effect.gen(function* () {
      const { fs, path, store } = yield* folderWithConfig(valid("before"))
      const { etag } = yield* store.read
      const candidate = JSON.stringify({ site: "Not A Slug", building: "b", mqtt: { url: "http://x" }, devices: [] })
      const invalid = yield* Effect.flip(store.save(candidate, etag))
      expect(invalid).toMatchObject({
        _tag: "ConfigInvalid",
        issues: [{ path: ["site"] }, { path: ["mqtt", "url"] }],
        message: expect.stringContaining("mqtt.url: must start with mqtts:// or mqtt://")
      })
      expect(yield* fs.readFileString(path)).toBe(valid("before"))
      // Broken JSON is one issue for the whole file.
      const checked = yield* store.check("{ nope")
      expect(checked).toMatchObject({ _tag: "Failure", failure: [{ path: [] }] })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("names the compose.yaml mount as the fix in the container (/etc/ot-gateway)", () =>
    Effect.gen(function* () {
      const inContainer = yield* checkEditability("/etc/ot-gateway/gateway.json")
      expect(inContainer).toMatchObject({ writable: false, fix: expect.stringContaining("- ./config:/etc/ot-gateway") })
    }).pipe(Effect.provide(NodeServices.layer))
  )
  it.effect("waits for another process's lock, and refuses once it held on too long; the file is unchanged", () =>
    Effect.gen(function* () {
      const { fs, path, store } = yield* folderWithConfig(withDevice("before"))
      const { etag } = yield* store.read
      // The CLI's lock, taken just now.
      yield* fs.writeFileString(`${path}.lock`, otherLock())
      yield* fs.utimes(`${path}.lock`, 0, 0)
      const exit = yield* untilDone(yield* Effect.forkChild(store.save(withDevice("page"), etag)))
      expect(exit._tag).toBe("Failure")
      const error = yield* Effect.flip(exit)
      expect(error._tag).toBe("ConfigWriteFailed")
      expect(error.message).toContain("another save holds")
      expect(yield* Clock.currentTimeMillis).toBeGreaterThanOrEqual(LOCK_WAIT_MS)
      expect(yield* fs.readFileString(path)).toBe(withDevice("before"))
      // Not ours: it stays for its holder.
      expect(yield* fs.exists(`${path}.lock`)).toBe(true)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("gives up on a lock it cannot read as on one that is held", () =>
    Effect.gen(function* () {
      const { fs, path, store } = yield* folderWithConfig(withDevice("before"))
      const { etag } = yield* store.read
      yield* fs.makeDirectory(`${path}.lock`)
      const exit = yield* untilDone(yield* Effect.forkChild(store.save(withDevice("page"), etag)))
      expect((yield* Effect.flip(exit)).message).toContain("another save holds")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("saves a file every user may write as one they may read", () =>
    Effect.gen(function* () {
      const { path, store } = yield* folderWithConfig(withDevice("before"))
      chmodSync(path, 0o666)
      yield* store.save(withDevice("after"), (yield* store.read).etag)
      expect(statSync(path).mode & 0o777).toBe(0o664)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("breaks a lock left by a process that ended, and saves", () =>
    Effect.gen(function* () {
      const { fs, folder, path, store } = yield* folderWithConfig(withDevice("before"))
      const { etag } = yield* store.read
      yield* fs.writeFileString(`${path}.lock`, otherLock())
      yield* fs.utimes(`${path}.lock`, 0, 0)
      yield* TestClock.setTime(LOCK_STALE_MS + 1_000)
      yield* store.save(withDevice("after"), etag)
      expect(yield* fs.readFileString(path)).toBe(withDevice("after"))
      expect((yield* fs.readDirectory(folder)).toSorted()).toEqual([
        "ot-gateway.json",
        "ot-gateway.json.bak",
        "ot-gateway.json.changed-by"
      ])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("restores only while the file holds what the save wrote: a CLI edit since is kept", () =>
    Effect.gen(function* () {
      const { fs, path, store } = yield* folderWithConfig(withDevice("before"))
      const saved = yield* store.save(withDevice("page"), (yield* store.read).etag, { pending: true })
      expect(yield* fs.exists(`${path}.pending`)).toBe(true)
      // While the page's config is applied, the CLI saves through a store of its own (another process).
      const cli = yield* makeConfigStore(path)
      yield* cli.save(withDevice("cli"), etagOf(withDevice("page")))
      expect(yield* store.restore(saved.previous, withDevice("page"))).toBe("changed")
      expect(yield* fs.readFileString(path)).toBe(withDevice("cli"))
      expect(yield* fs.exists(`${path}.pending`)).toBe(false)
      expect(yield* fs.readFileString(`${path}.bak`)).toBe(withDevice("page"))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("keeps .pending until the save ends: clearPending removes its own, not another save's", () =>
    Effect.gen(function* () {
      const { fs, path, store } = yield* folderWithConfig(withDevice("before"))
      yield* store.save(withDevice("page"), (yield* store.read).etag, { pending: true })
      yield* store.clearPending(withDevice("other"))
      expect(yield* fs.exists(`${path}.pending`)).toBe(true)
      yield* store.clearPending(withDevice("page"))
      expect(yield* fs.exists(`${path}.pending`)).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("puts the previous text back at the start when a page save was cut off before it ended", () =>
    Effect.gen(function* () {
      const { fs, path, store } = yield* folderWithConfig(withDevice("before"))
      yield* store.save(withDevice("page"), (yield* store.read).etag, { pending: true })
      // The process ends here; the next one starts with a store of its own.
      const recovered = yield* (yield* makeConfigStore(path)).recoverPending
      expect(Option.isSome(recovered)).toBe(true)
      expect(Option.getOrThrow(recovered).message).toContain("holds the config from before that save again")
      expect(yield* fs.readFileString(path)).toBe(withDevice("before"))
      expect(yield* fs.exists(`${path}.pending`)).toBe(false)
      expect(yield* fs.exists(`${path}.lock`)).toBe(false)
      // Nothing to do the next time.
      expect(Option.isNone(yield* (yield* makeConfigStore(path)).recoverPending)).toBe(true)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("a rolled back save leaves .bak as it was before it: undo still goes back one change", () =>
    Effect.gen(function* () {
      const { fs, path, store } = yield* folderWithConfig(withDevice("first"))
      yield* store.save(withDevice("second"), (yield* store.read).etag)
      // The save that does not start: .bak holds "second" until the rollback.
      const saved = yield* store.save(withDevice("third"), (yield* store.read).etag, { pending: true })
      expect(saved.backupBefore).toBe(withDevice("first"))
      expect(yield* fs.readFileString(`${path}.bak`)).toBe(withDevice("second"))
      expect(yield* store.restore(saved.previous, withDevice("third"), saved.backupBefore)).toBe("restored")
      expect(yield* fs.readFileString(path)).toBe(withDevice("second"))
      expect(yield* fs.readFileString(`${path}.bak`)).toBe(withDevice("first"))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("a rolled back save that wrote the first .bak takes it away again", () =>
    Effect.gen(function* () {
      const { fs, path, store } = yield* folderWithConfig(withDevice("first"))
      const saved = yield* store.save(withDevice("second"), (yield* store.read).etag, { pending: true })
      expect(saved.backupBefore).toBeNull()
      expect(yield* store.restore(saved.previous, withDevice("second"), saved.backupBefore)).toBe("restored")
      expect(yield* fs.readFileString(path)).toBe(withDevice("first"))
      expect(yield* fs.exists(`${path}.bak`)).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("a rollback leaves a .bak alone that another writer changed since, and one it was not told about", () =>
    Effect.gen(function* () {
      const { fs, path, store } = yield* folderWithConfig(withDevice("first"))
      yield* store.save(withDevice("second"), (yield* store.read).etag)
      const saved = yield* store.save(withDevice("third"), (yield* store.read).etag, { pending: true })
      // Not this save's backup any more (a hand copy, another writer): left as it is.
      yield* fs.writeFileString(`${path}.bak`, withDevice("kept"))
      expect(yield* store.restore(saved.previous, withDevice("third"), saved.backupBefore)).toBe("restored")
      expect(yield* fs.readFileString(`${path}.bak`)).toBe(withDevice("kept"))
      // A rollback that was not told what .bak held (a caller from before it was) leaves this save's .bak.
      const again = yield* store.save(withDevice("fourth"), (yield* store.read).etag, { pending: true })
      expect(yield* store.restore(again.previous, withDevice("fourth"))).toBe("restored")
      expect(yield* fs.readFileString(`${path}.bak`)).toBe(withDevice("second"))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("the start puts .bak back after a power cut between a save's .bak and its file", () =>
    Effect.gen(function* () {
      const { fs, path, store } = yield* folderWithConfig(withDevice("first"))
      yield* store.save(withDevice("second"), (yield* store.read).etag)
      // A save of "third" got as far as .pending and .bak; the file still holds "second".
      yield* fs.writeFileString(
        `${path}.pending`,
        JSON.stringify({
          etag: etagOf(withDevice("third")),
          previous: withDevice("second"),
          backup: withDevice("first")
        })
      )
      yield* fs.writeFileString(`${path}.bak`, withDevice("second"))
      // Nothing was saved, so nothing to tell the person; the backup is the one from before again.
      expect(Option.isNone(yield* (yield* makeConfigStore(path)).recoverPending)).toBe(true)
      expect(yield* fs.readFileString(path)).toBe(withDevice("second"))
      expect(yield* fs.readFileString(`${path}.bak`)).toBe(withDevice("first"))
      expect(yield* fs.exists(`${path}.pending`)).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("the start finishes a rollback that a power cut ended between the file and .bak", () =>
    Effect.gen(function* () {
      const { fs, path, store } = yield* folderWithConfig(withDevice("first"))
      const saved = yield* store.save(withDevice("second"), (yield* store.read).etag, { pending: true })
      expect(saved.backupBefore).toBeNull()
      // The rollback put the file back and ended there: .bak and .pending are still the save's.
      yield* fs.writeFileString(path, withDevice("first"))
      expect(Option.isNone(yield* (yield* makeConfigStore(path)).recoverPending)).toBe(true)
      expect(yield* fs.exists(`${path}.bak`)).toBe(false)
      expect(yield* fs.exists(`${path}.pending`)).toBe(false)
      // A file someone changed since is not the rollback's: its .bak stays.
      yield* store.save(withDevice("third"), (yield* store.read).etag, { pending: true })
      yield* fs.writeFileString(path, withDevice("by-hand"))
      expect(Option.isNone(yield* (yield* makeConfigStore(path)).recoverPending)).toBe(true)
      expect(yield* fs.readFileString(`${path}.bak`)).toBe(withDevice("first"))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("the start puts .bak back too when a page save was cut off, and reads an older release's .pending", () =>
    Effect.gen(function* () {
      const { fs, path, store } = yield* folderWithConfig(withDevice("first"))
      yield* store.save(withDevice("second"), (yield* store.read).etag)
      yield* store.save(withDevice("third"), (yield* store.read).etag, { pending: true })
      expect(Option.isSome(yield* (yield* makeConfigStore(path)).recoverPending)).toBe(true)
      expect(yield* fs.readFileString(path)).toBe(withDevice("second"))
      expect(yield* fs.readFileString(`${path}.bak`)).toBe(withDevice("first"))
      // A .pending written before it carried the backup: the file goes back, .bak stays as that save left it.
      yield* fs.writeFileString(path, withDevice("third"))
      yield* fs.writeFileString(`${path}.bak`, withDevice("second"))
      yield* fs.writeFileString(
        `${path}.pending`,
        JSON.stringify({ etag: etagOf(withDevice("third")), previous: withDevice("second") })
      )
      expect(Option.isSome(yield* (yield* makeConfigStore(path)).recoverPending)).toBe(true)
      expect(yield* fs.readFileString(path)).toBe(withDevice("second"))
      expect(yield* fs.readFileString(`${path}.bak`)).toBe(withDevice("second"))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect(
    "leaves the file at the start when it changed since the cut off save (a CLI edit), and drops .pending",
    () =>
      Effect.gen(function* () {
        const { fs, path, store } = yield* folderWithConfig(withDevice("before"))
        yield* store.save(withDevice("page"), (yield* store.read).etag, { pending: true })
        yield* (yield* makeConfigStore(path)).save(withDevice("cli"), etagOf(withDevice("page")))
        expect(Option.isNone(yield* (yield* makeConfigStore(path)).recoverPending)).toBe(true)
        expect(yield* fs.readFileString(path)).toBe(withDevice("cli"))
        expect(yield* fs.exists(`${path}.pending`)).toBe(false)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )
})

// Not as root (a cloud container, Docker's default user): root may write whatever the mode bits say.
describe.skipIf(process.getuid?.() === 0)("ConfigStore, as a user the mode bits bind", () => {
  it.effect("says why saving cannot work: a file or a folder the gateway may not write", () =>
    Effect.gen(function* () {
      const { folder, path, store } = yield* folderWithConfig(valid("s"))
      expect(yield* store.editability).toEqual({ writable: true })
      chmodSync(path, 0o444)
      const readOnlyFile = yield* store.editability
      expect(readOnlyFile).toMatchObject({
        writable: false,
        reason: expect.stringContaining("may not write the config file")
      })
      chmodSync(path, 0o644)
      chmodSync(folder, 0o555)
      const readOnlyFolder = yield* store.editability
      chmodSync(folder, 0o755)
      expect(readOnlyFolder).toMatchObject({
        writable: false,
        reason: expect.stringContaining("keeps the previous one as a backup")
      })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )
})

describe("ConfigStore after a process that ended in the middle of a save", () => {
  it.effect("a save from the CLI is not taken for the page's that was cut off, even with the same text", () =>
    Effect.gen(function* () {
      const { fs, path, store } = yield* folderWithConfig(withDevice("first"))
      yield* store.save(withDevice("second"), (yield* store.read).etag)
      // The page's Undo back to "first" ended after its .pending; then `config undo` did the same, and said so.
      yield* fs.writeFileString(
        `${path}.pending`,
        JSON.stringify({
          etag: etagOf(withDevice("first")),
          previous: withDevice("second"),
          backup: withDevice("first")
        })
      )
      yield* store.save(withDevice("first"), (yield* store.read).etag)
      expect(Option.isNone(yield* (yield* makeConfigStore(path)).recoverPending)).toBe(true)
      expect(yield* fs.readFileString(path)).toBe(withDevice("first"))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("a new lock without its text yet is not taken for the empty one a dead process left", () =>
    Effect.gen(function* () {
      const real = yield* FileSystem.FileSystem
      const { path } = yield* folderWithConfig(withDevice("before"))
      const lock = `${path}.lock`
      yield* real.writeFileString(lock, "")
      yield* real.utimes(lock, 60, 60)
      // Just before this save sets the old lock aside, another one breaks it and makes its own, still empty.
      const raced: FileSystem.FileSystem = {
        ...real,
        rename: (from, to) =>
          (from === lock
            ? real
                .remove(lock)
                .pipe(Effect.andThen(real.writeFileString(lock, "")), Effect.andThen(real.utimes(lock, 0, 0)))
            : Effect.void
          ).pipe(Effect.andThen(real.rename(from, to)))
      }
      const store = yield* makeConfigStore(path).pipe(Effect.provideService(FileSystem.FileSystem, raced))
      const save = yield* Effect.forkChild(store.save(withDevice("after"), (yield* store.read).etag))
      const exit = yield* untilDone(save)
      expect(String(exit)).toContain("another save holds")
      expect(yield* real.exists(lock)).toBe(true)
      expect(yield* real.readFileString(path)).toBe(withDevice("before"))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )
})

describe.skipIf(!existsSync("/proc/sys/kernel/random/boot_id"))(
  "ConfigStore on Linux, where each boot has an id",
  () => {
    it.effect(
      "breaks at once a lock from an earlier boot (a power cut) or written in the future (the clock went back)",
      () =>
        Effect.gen(function* () {
          const { fs, path, store } = yield* folderWithConfig(withDevice("before"))
          yield* fs.writeFileString(`${path}.lock`, otherLock("an-earlier-boot"))
          yield* fs.utimes(`${path}.lock`, 0, 0)
          yield* store.save(withDevice("after"), (yield* store.read).etag)
          expect(yield* fs.readFileString(path)).toBe(withDevice("after"))
          yield* fs.writeFileString(`${path}.lock`, otherLock())
          yield* fs.utimes(`${path}.lock`, 60, 60)
          yield* store.save(withDevice("again"), (yield* store.read).etag)
          expect(yield* fs.readFileString(path)).toBe(withDevice("again"))
          expect(yield* fs.exists(`${path}.lock`)).toBe(false)
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
    )
  }
)
