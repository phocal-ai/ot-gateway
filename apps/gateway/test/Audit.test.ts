/**
 * The audit log on a real file: what is recorded is there after a restart, in a chain that shows a change; a file
 * that cannot be written, is corrupt or is held by another gateway costs entries, never the gateway; and a stranger
 * who tries passwords cannot fill it.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { describe, expect, it } from "@effect/vitest"
import { AuditEntry, type AuditLogName } from "@ot-gateway/api"
import { ConfigProvider, Effect, Exit, FileSystem, Option, Path, Schema, Scope } from "effect"
import { SqlError, UnknownError } from "effect/sql/SqlError"
import { TestClock } from "effect/testing"
import { DatabaseSync } from "node:sqlite"
import {
  AUDIT_FILE,
  auditFilePath,
  auditFolder,
  type AuditInput,
  type AuditLog,
  type AuditOptions,
  commandEntry,
  MAX_PENDING,
  openAuditLog,
  recordAuditOff,
  verifyAudit
} from "../src/Audit.ts"

const decodeEntry = Schema.decodeUnknownSync(Schema.fromJsonString(AuditEntry))

const signIn = (address: string, fields: Partial<AuditInput> = {}): AuditInput => ({
  category: "access",
  type: "sign-in",
  result: "ok",
  source: { via: "network", address },
  ...fields
})
const command = (value: number): AuditInput => ({
  category: "command",
  type: "command",
  result: "ok",
  source: { via: "mqtt" },
  target: "ahu/setpoint",
  detail: `wrote ${value}`
})

const folder = Effect.flatMap(FileSystem.FileSystem, (fs) => fs.makeTempDirectoryScoped())

/** Runs `use` with the log at `file` open, and closes it again: one run of the gateway. */
const run = <A, E>(file: string, use: (audit: AuditLog) => Effect.Effect<A, E>, options?: AuditOptions) =>
  Effect.gen(function* () {
    const scope = yield* Scope.make()
    const audit = yield* openAuditLog(file, options).pipe(Scope.provide(scope))
    return yield* use(audit).pipe(Effect.onExit(() => Scope.close(scope, Exit.void)))
  })

const read = (audit: AuditLog, log: AuditLogName = "access") =>
  Effect.map(audit.page({ log }), (page) => {
    expect(verifyAudit(page.entries)).toBeUndefined()
    return page.entries.map(({ record }) => decodeEntry(record))
  })

/** A store whose writes fail as on a full disk while `full` says so. */
const whileFull =
  (full: () => boolean): NonNullable<AuditOptions["wrapStore"]> =>
  (store) => ({
    ...store,
    write: (...write) =>
      Effect.suspend(() =>
        full()
          ? Effect.fail(new SqlError({ reason: new UnknownError({ cause: new Error("database or disk is full") }) }))
          : store.write(...write)
      )
  })

/** The folder for the file, with these variables set. */
const folderFor = (data: Option.Option<string>, env: Record<string, string>) =>
  auditFolder(data, "/config").pipe(
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env }))
  )

describe("the audit log", () => {
  it.effect("keeps entries across restarts, numbered on and chained, sign-ins apart from commands", () =>
    Effect.gen(function* () {
      const file = `${yield* folder}/data/${AUDIT_FILE}`
      yield* TestClock.setTime(1_000)
      yield* run(file, (audit) =>
        Effect.sync(() => {
          audit.record(signIn("10.0.0.7"))
          audit.record(command(21))
        })
      )
      yield* run(file, (audit) =>
        Effect.gen(function* () {
          audit.record(signIn("10.0.0.8"))
          const access = yield* read(audit)
          expect(access.map(({ seq, at, source }) => [seq, at, source.address])).toEqual([
            [1, 1_000, "10.0.0.7"],
            [2, 1_000, "10.0.0.8"]
          ])
          expect((yield* read(audit, "commands")).map(({ seq, target, detail }) => [seq, target, detail])).toEqual([
            [1, "ahu/setpoint", "wrote 21"]
          ])
        })
      )
      const fs = yield* FileSystem.FileSystem
      expect((yield* fs.stat(file)).mode & 0o777).toBe(0o600)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("shows an entry that was changed, and one that was taken out", () =>
    Effect.gen(function* () {
      const tampered = Effect.fnUntraced(function* (statement: string) {
        const file = `${yield* folder}/${AUDIT_FILE}`
        yield* run(file, (audit) =>
          Effect.sync(() => {
            for (const address of ["10.0.0.1", "10.0.0.2", "10.0.0.3"]) audit.record(signIn(address))
          })
        )
        const database = new DatabaseSync(file)
        database.exec(statement)
        database.close()
        return yield* run(file, (audit) =>
          Effect.map(audit.page({ log: "access" }), (page) => verifyAudit(page.entries))
        )
      })
      expect(yield* tampered("UPDATE entries SET record = replace(record, '10.0.0.2', '10.0.0.9')")).toBe(
        "entry 2 was changed after it was written"
      )
      expect(yield* tampered("DELETE FROM entries WHERE seq = 2")).toBe("entries are missing between 1 and 3")
      expect(yield* tampered("SELECT 1")).toBeUndefined()
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("lets the oldest entries of a full log go, and still holds together", () =>
    Effect.gen(function* () {
      const file = `${yield* folder}/${AUDIT_FILE}`
      yield* run(
        file,
        (audit) =>
          Effect.gen(function* () {
            audit.record(signIn("10.0.0.7"))
            for (let value = 1; value <= 5; value++) {
              audit.record(command(value))
              yield* TestClock.adjust("2 seconds")
            }
            expect((yield* read(audit, "commands")).map(({ seq }) => seq)).toEqual([3, 4, 5])
            expect(yield* read(audit)).toHaveLength(1)
          }),
        { limits: { changes: 3, runs: 3, access: 3, refused: 3, commands: 3 } }
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("answers from a time on and page by page", () =>
    Effect.gen(function* () {
      const file = `${yield* folder}/${AUDIT_FILE}`
      yield* run(file, (audit) =>
        Effect.gen(function* () {
          for (let value = 1; value <= 1_500; value++) audit.record(command(value))
          const first = yield* audit.page({ log: "commands" })
          expect([first.entries.length, first.more]).toEqual([1_000, true])
          const second = yield* audit.page({ log: "commands", after: 1_000 })
          expect([second.entries.length, second.more]).toEqual([500, false])
          expect(verifyAudit([...first.entries, ...second.entries])).toBeUndefined()
          yield* TestClock.adjust("1 hour")
          audit.record(command(0))
          const recent = yield* audit.page({ log: "commands", since: 3_600_000 })
          expect(recent.entries.map(({ record }) => decodeEntry(record).seq)).toEqual([1_501])
          expect((yield* audit.page({ log: "commands", since: 7_200_000 })).entries).toEqual([])
        })
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("counts repeats: one entry at first, then one a minute with how many came", () =>
    Effect.gen(function* () {
      const file = `${yield* folder}/${AUDIT_FILE}`
      yield* run(file, (audit) =>
        Effect.gen(function* () {
          const guess = signIn("10.0.0.66", {
            result: "refused",
            detail: "wrong password",
            every: { key: "10.0.0.66" }
          })
          for (let n = 0; n < 50; n++) audit.record(guess)
          expect(yield* read(audit, "refused")).toHaveLength(1)
          yield* TestClock.adjust("61 seconds")
          expect(
            (yield* read(audit, "refused")).map(({ repeated, detail, source }) => [repeated, detail, source.address])
          ).toEqual([
            [undefined, "wrong password", "10.0.0.66"],
            [49, "wrong password", "10.0.0.66"]
          ])
          // Quiet for a minute: the next one is told at once again.
          yield* TestClock.adjust("61 seconds")
          audit.record(guess)
          expect(yield* read(audit, "refused")).toHaveLength(3)
        })
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("names in a count only what all of it had in common", () =>
    Effect.gen(function* () {
      const file = `${yield* folder}/${AUDIT_FILE}`
      yield* run(file, (audit) =>
        Effect.gen(function* () {
          const write = (point: string, payload: string) =>
            audit.record(
              commandEntry(
                { device: "ahu", point },
                { status: "rejected", reason: "unknown-point", message: `no point ${point}` },
                { topic: "t", payload, retain: false, receivedAt: 0 }
              )
            )
          for (const point of ["a", "b", "c", "d"]) write(point, "1")
          yield* TestClock.adjust("61 seconds")
          const [first, more] = yield* read(audit, "commands")
          expect(first?.target).toBe("ahu/a")
          expect([more?.repeated, more?.target, more?.detail]).toEqual([3, undefined, "unknown-point"])

          // More addresses than are counted apart: the rest share one count, which blames none of them.
          for (let n = 0; n < 210; n++) {
            audit.record(
              signIn(`10.0.0.${n}`, { result: "refused", detail: "wrong password", every: { key: String(n) } })
            )
          }
          // Nor do they cost a sign-in its address.
          for (const address of ["10.0.1.1", "10.0.1.2"]) audit.record(signIn(address, { every: { key: address } }))
          expect((yield* read(audit)).map(({ source }) => source.address)).toEqual(["10.0.1.1", "10.0.1.2"])
          yield* TestClock.adjust("61 seconds")
          const shared = (yield* read(audit, "refused")).at(-1)
          expect([shared?.repeated, shared?.source, shared?.detail]).toEqual([9, { via: "network" }, "wrong password"])
        })
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("keeps config changes and sign-ins whatever strangers try for days, and whatever a restart loop adds", () =>
    Effect.gen(function* () {
      const file = `${yield* folder}/${AUDIT_FILE}`
      const limits = { changes: 10, runs: 10, access: 10, refused: 10, commands: 10 }
      yield* run(
        file,
        (audit) =>
          Effect.gen(function* () {
            const system = { category: "system", result: "ok", source: { via: "gateway" } } as const
            audit.record({ ...system, category: "config", type: "config-changed" })
            audit.record(signIn("10.0.0.7"))
            for (let n = 0; n < 30; n++) {
              audit.record(signIn("10.0.0.66", { result: "refused", every: { key: "10.0.0.66" } }))
              audit.record({ ...system, type: "gateway-started" })
              audit.record({ ...system, type: "gateway-stopped" })
              yield* TestClock.adjust("2 minutes")
            }
            expect((yield* read(audit, "refused")).at(-1)?.seq).toBe(30)
            expect((yield* read(audit, "runs")).at(-1)?.seq).toBe(60)
            expect((yield* read(audit, "changes")).map(({ type }) => type)).toEqual(["config-changed"])
            expect((yield* read(audit)).map(({ type }) => type)).toEqual(["sign-in"])
          }),
        { limits }
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("keeps a config only together with the entry about it", () =>
    Effect.gen(function* () {
      const file = `${yield* folder}/${AUDIT_FILE}`
      const changed: AuditInput = {
        category: "config",
        type: "config-changed",
        result: "ok",
        source: { via: "file" }
      }
      let full = false
      yield* run(
        file,
        (audit) =>
          Effect.gen(function* () {
            yield* audit.keepConfig("one")
            audit.record(changed)
            // No tick passes: what a kill right after finds in the file.
            yield* audit.keepConfig("two")
            expect(yield* audit.previousConfig).toBe("two")
            full = true
            audit.record(changed)
            yield* audit.keepConfig("three")
            expect(yield* audit.previousConfig).toBe("two")
            full = false
            yield* TestClock.adjust("1 minute")
            expect(yield* audit.previousConfig).toBe("three")
            expect(yield* read(audit, "changes")).toHaveLength(2)
          }),
        { wrapStore: whileFull(() => full) }
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("keeps no more than a bounded number of entries for guesses from ever new addresses", () =>
    Effect.gen(function* () {
      const file = `${yield* folder}/${AUDIT_FILE}`
      yield* run(file, (audit) =>
        Effect.gen(function* () {
          for (let n = 0; n < 1_000; n++) {
            audit.record(signIn(`10.0.${n >> 8}.${n & 255}`, { result: "refused", every: { key: String(n) } }))
          }
          expect((yield* read(audit, "refused")).length).toBeLessThanOrEqual(201)
        })
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("holds entries while the disk is full, writes them when it is not, and says how many it lost", () =>
    Effect.gen(function* () {
      const file = `${yield* folder}/${AUDIT_FILE}`
      let full = true
      yield* run(
        file,
        (audit) =>
          Effect.gen(function* () {
            for (let n = 0; n < MAX_PENDING + 10; n++) audit.record(command(n))
            yield* TestClock.adjust("5 seconds")
            audit.record(command(-1))
            // Commands wait apart: they cost no other entry its place.
            audit.record(signIn("10.0.0.7"))
            full = false
            yield* TestClock.adjust("1 minute")
            expect(yield* read(audit)).toHaveLength(1)
            const lost = (yield* read(audit, "changes")).map(({ type, detail }) => [type, detail])
            expect(lost).toEqual([["entries-lost", expect.stringContaining("11 entries")]])
            const commands: Array<AuditEntry> = []
            for (const after of [0, 1_000]) {
              const page = yield* audit.page({ log: "commands", after })
              commands.push(...page.entries.map(({ record }) => decodeEntry(record)))
            }
            expect(commands).toHaveLength(MAX_PENDING)
            expect(commands.at(-1)?.detail).toBe("wrote -1")
          }),
        { wrapStore: whileFull(() => full) }
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("moves a corrupt file aside and says so in the new one", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const where = yield* folder
      const file = `${where}/${AUDIT_FILE}`
      yield* fs.writeFileString(file, "SQLite format 3\0 and then nothing of the kind".repeat(200))
      yield* run(file, (audit) =>
        Effect.gen(function* () {
          expect((yield* read(audit, "changes")).map(({ type }) => type)).toEqual(["audit-log-replaced"])
        })
      )
      expect((yield* fs.readDirectory(where)).some((name) => name.startsWith(`${AUDIT_FILE}.corrupt-`))).toBe(true)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("leaves a file alone that another gateway holds, or that is a link, and says why it keeps none", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const where = yield* folder
      const file = `${where}/${AUDIT_FILE}`
      yield* run(file, (first) =>
        Effect.gen(function* () {
          first.record(signIn("10.0.0.7"))
          const second = yield* run(file, (audit) => Effect.flip(audit.page({ log: "access" })))
          expect(second.message).toContain("another process holds it")
          expect(yield* read(first)).toHaveLength(1)
        }).pipe(Effect.provideService(FileSystem.FileSystem, fs), Effect.provide(Path.layer))
      )
      const elsewhere = `${where}/elsewhere`
      yield* fs.writeFileString(elsewhere, "")
      yield* fs.symlink(elsewhere, `${where}/link.sqlite`)
      const linked = yield* run(`${where}/link.sqlite`, (audit) => Effect.flip(audit.page({ log: "access" })))
      expect(linked.message).toContain("is a link")
      expect(yield* fs.readFileString(elsewhere)).toBe("")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("notes that it was turned off, where there was one, and makes none where there was not", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const file = `${yield* folder}/${AUDIT_FILE}`
      yield* recordAuditOff(file)
      expect(yield* fs.exists(file)).toBe(false)
      yield* run(file, (audit) => Effect.sync(() => audit.record(signIn("10.0.0.7"))))
      yield* recordAuditOff(file)
      yield* run(file, (audit) =>
        Effect.gen(function* () {
          expect(yield* read(audit)).toHaveLength(1)
          expect((yield* read(audit, "runs")).map(({ type }) => type)).toEqual(["audit-log-off"])
        })
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("goes into the data folder, or systemd's, else the config's, under the config's name", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path
      expect(auditFilePath("/config/ot-gateway.json", path, "/data")).toBe(`/data/${AUDIT_FILE}`)
      expect(auditFilePath("site-2.json", path, "/data")).toBe("/data/site-2-audit.sqlite")
      expect(yield* folderFor(Option.some("/data"), { STATE_DIRECTORY: "/var/lib/a" })).toBe("/data")
      expect(yield* folderFor(Option.none(), { STATE_DIRECTORY: "/var/lib/a:/var/lib/b" })).toBe("/var/lib/a")
      expect(yield* folderFor(Option.none(), {})).toBe("/config")
    }).pipe(Effect.provide(Path.layer))
  )
})

describe("a command in the audit log", () => {
  const target = { device: "ahu", point: "setpoint" }
  const sent = { topic: "v1/s/b/ahu/setpoint/$set", payload: '{"value":99}', retain: false, receivedAt: 0 }

  it("names what was written, by whom when the page sent it, and never counts a write that was sent", () => {
    const sender = { via: "network", address: "10.0.0.7" }
    expect(commandEntry(target, { status: "written", value: 21.5 }, { ...sent, sender })).toEqual({
      category: "command",
      type: "command",
      result: "ok",
      source: sender,
      target: "ahu/setpoint",
      detail: "wrote 21.5"
    })
    const timeout = commandEntry(target, { status: "failed", reason: "timeout", message: "no answer" }, sent)
    expect([timeout.result, timeout.source, timeout.every]).toEqual(["failed", { via: "mqtt" }, undefined])
  })

  it("counts refusals per point and reason, and those of no writable point together", () => {
    const refused = commandEntry(target, { status: "rejected", reason: "out-of-range", message: "99 is outside" }, sent)
    expect(refused.detail).toBe('out-of-range: 99 is outside; sent {"value":99}')
    expect(refused.every?.key).toBe("mqtt ahu/setpoint out-of-range")
    const unknown = commandEntry(target, { status: "rejected", reason: "unknown-point", message: "no such" }, sent)
    expect(unknown.every?.key).toBe("mqtt")
  })
})
