/**
 * Config saves in a small world of their own: the status page's editor in the gateway's process, two browsers, the
 * CLI in processes of its own, one folder and a disk that takes its time. Every file operation takes a few seeded
 * milliseconds, so the seed decides how the processes interleave; at a seeded operation a process is killed or the
 * power goes, and the disk is full now and then. The code that saves is the real one (ConfigEditor.ts,
 * ConfigStore.ts, ConfigFileEdit.ts, ConfigEdit.ts); what a config does once it runs is not simulated, only whether
 * it starts.
 *
 * The rules are those of the TLA+ model (test/tla/config-save/ConfigSave.tla), checked here on the code: the model
 * tries every order of its steps, this tries many orders of the code's own steps, with the faults the model leaves
 * out (a full disk, a lock from an earlier boot or from the future, half a file after a power cut).
 *
 * Not tried: three savers at once (a gateway and one CLI run at most), and a rename or a removal that a power cut
 * undoes (only a file's content is lost).
 *
 * A run takes milliseconds, so thousands of seeds run where the whole gateway's simulation runs one.
 */
import * as NodePath from "@effect/platform-node/NodePath"
import { ConfigApplyFailed, type ConfigChange } from "@ot-gateway/api"
import { type GatewayConfig, parseConfig } from "@ot-gateway/core"
import { ConfigProvider, Deferred, Effect, Exit, Layer, Logger, Option, Scope } from "effect"
import { TestClock } from "effect/testing"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { vi } from "vitest"
import { undoConfig } from "../../src/ConfigEdit.ts"
import { type ConfigEditor, makeConfigEditor } from "../../src/ConfigEditor.ts"
import { configText, editConfigFile } from "../../src/ConfigFileEdit.ts"
import { etagOf, makeConfigStore } from "../../src/ConfigStore.ts"
import { contentOf, makeMachine, type Process as MachineProcess, stableName } from "./Machine.ts"
import { seeded } from "./Seeded.ts"

// TempFile.ts writes through node:fs/promises.
vi.mock("node:fs/promises", async (original) => (await import("./ProcessFiles.ts")).processFiles(await original()))

type Process = MachineProcess<"gateway" | "cli">

/** What a run came across, so a set of runs can say that it tried what it is for. */
export const emptyCounts = () => ({
  /** Saves the page was told are saved and applied, and CLI edits and undos that said so. */
  pageSaves: 0,
  pageUndos: 0,
  cliEdits: 0,
  cliUndos: 0,
  /** Saves refused because the file had changed. */
  conflicts: 0,
  /** Saves whose config did not start, with the previous text put back, or left because the file had changed. */
  rolledBack: 0,
  leftAsChanged: 0,
  /** A start that put the text from before a cut off save back into the file. */
  recovered: 0,
  /** Locks left by a dead process that another one broke. */
  staleLocksBroken: 0,
  gatewayKills: 0,
  cliKills: 0,
  powerCuts: 0,
  /** Processes that died while `.lock` or `.pending` was theirs. */
  diedHoldingLock: 0,
  diedWithPending: 0,
  /** Files a power cut left empty. */
  tornFiles: 0,
  /** Writes refused by a full disk, and saves that said so. */
  writesRefused: 0,
  savesFailed: 0,
  /** Times nothing was in progress and the folder was compared with what runs. */
  quietChecks: 0
})
export type Counts = ReturnType<typeof emptyCounts>

export interface ConfigSavesRun {
  readonly violations: ReadonlyArray<string>
  readonly counts: Counts
  /** What happened, in order, with the virtual millisecond: what a failing seed is read by. */
  readonly trace: ReadonlyArray<string>
}

/** A page save that wrote the file: what it replaced, and how it stands. */
interface PageWrite {
  readonly previous: string
  readonly backupWanted: string | null
  /** Which save it was, counted from the first: another number since means another writer. */
  readonly savedAs: number
  /** A CLI's edit was waiting for a restart then: it waits again when this save is rolled back. */
  readonly waited: boolean
  /** `open` until the page is told how it went: until then the text it replaced may come back, and for one
   * cut off, or whose rollback a full disk stopped (`stuck`), when the gateway starts again. */
  state: "open" | "stuck" | "settled"
}

interface Running {
  readonly process: Process
  readonly editor: ConfigEditor
  text: string | undefined
  /** The config it started with has done what an apply asks. */
  readonly proven: boolean
}

const change: ConfigChange = { summary: "site", changes: ["site"], restartNeeded: [] }

const device = {
  id: "sim",
  protocol: "simulator",
  points: [{ id: "p", name: "P", waveform: "sine", min: 0, max: 1, periodSeconds: 60 }]
}

/**
 * What a config does: it runs; it does not start; or the gateway starts with it, which asks less, but it would not be
 * applied (its broker does not answer, its BACnet port is taken).
 */
type Kind = "runs" | "does-not-start" | "only-boots"

/** A config text no other edit has: its site is a number. Its building says its kind. */
const textOf = (site: number, kind: Kind) =>
  configText({ site: `s${site}`, building: kind, mqtt: { url: "mqtt://127.0.0.1:1883" }, devices: [device] })

const runs = (text: string) => text.includes('"runs"')
const boots = (text: string) => !text.includes('"does-not-start"')
const markOf = (text: string) => (runs(text) ? "" : boots(text) ? "?" : "!")

const nameOf = (text: string | null | undefined) =>
  text === null || text === undefined
    ? "nothing"
    : `${/"site": "(s\d+)"/.exec(text)?.[1] ?? `${text.length} bytes that are no config`}${markOf(text)}`

const eventLoopTurn = () => new Promise<void>((resolve) => setImmediate(resolve))

const ACTIVE_MS = 90_000
/** After the faults, long enough for a stale lock (10 s), the recovery's wait (12 s) and every retry. */
const QUIET_MS = 60_000

export const simulateConfigSaves = (seed: number) =>
  Effect.gen(function* () {
    const random = seeded(seed)
    const between = (low: number, high: number) => Math.round(low + random() * (high - low))
    const chance = (share: number) => random() < share
    const kindOf = (good: number): Kind => (chance(good) ? "runs" : chance(0.5) ? "does-not-start" : "only-boots")

    const folder = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "ot-gateway-saves-")))
    const path = join(folder, "ot-gateway.json")
    const testClock = yield* TestClock.testClockWith(Effect.succeed)
    const now = () => testClock.currentTimeMillisUnsafe()

    const counts = emptyCounts()
    const violations: Array<string> = []
    const trace: Array<string> = []
    const note = (what: string) => void trace.push(`${now()} ${what}`)
    const violated = (what: string) => {
      note(`VIOLATED ${what}`)
      violations.push(`at ${now()} ms: ${what}`)
    }
    // --- What the folder should hold -----------------------------------------------------------------------------
    const first = textOf(0, "runs")
    fs.writeFileSync(path, first)
    let sites = 0
    /** Every text a writer made, and for each the texts its writer had read: only those may it replace. */
    const basesOf = new Map<string, Set<string>>([[first, new Set()]])
    const declare = (text: string, base: string) => basesOf.set(text, (basesOf.get(text) ?? new Set()).add(base))
    const pageWrites = new Map<string, PageWrite>()
    /** Saves so far, rollbacks left out. */
    let saves = 0
    /** What `.bak` should hold: what the last save that took replaced. */
    let backupWanted: string | null = null
    /** A full disk or a CLI run cut off between its `.bak` and its file: what `.bak` holds is not known until read. */
    let backupUnknown = false
    /** The file holds a CLI's text, which the gateway reads when it restarts. */
    let waitsForRestart = false
    /** A rollback could not write the file: it says something else than what runs, and the page was told. */
    let rollbackFailed = false
    /** The gateway started with this page's config, which would not be applied, on a full disk: a later start takes it back. */
    let mustGoBack: string | undefined
    /** Those that someone saved a change on top of first: that save, when it is cut off, goes back to what they saw. */
    const builtOn = new Set<string>()
    /** Texts a CLI wrote: the CLI checks a config but cannot know whether it starts. */
    const fromCli = new Set<string>()
    const written = new Set<string>([first])

    const savedOnTop = () => {
      // Told that the file holds a config that does not run and could not be taken out, someone saves all the same.
      if (rollbackFailed) builtOn.add(contentOf(path) ?? "")
      if (mustGoBack !== undefined) builtOn.add(mustGoBack)
      mustGoBack = undefined
    }

    /** A process puts `next` in the place of the config file. */
    const replaced = (process: Process, next: string | null) => {
      const before = contentOf(path)
      note(`${process.role} writes ${nameOf(next)} over ${nameOf(before)}, .bak ${nameOf(contentOf(`${path}.bak`))}`)
      if (next === null || !basesOf.has(next)) return violated(`the config file gets ${nameOf(next)}`)
      if (before === null) return violated("the config file was gone")
      written.add(next)
      savedOnTop()
      const save = pageWrites.get(before)
      const mayGoBack = save?.state === "open" || (save?.state === "stuck" && gateway === undefined)
      if (process.role === "gateway" && mayGoBack && save.previous === next) {
        backupWanted = save.backupWanted
        // Someone saved over it and went back since: what .bak holds is theirs.
        if (save.savedAs !== saves) backupUnknown = true
        waitsForRestart ||= save.waited
        save.state = "settled"
        return
      }
      saves++
      if (basesOf.get(next)?.has(before) !== true) {
        violated(`${process.role} put ${nameOf(next)} over ${nameOf(before)}, which it had not read`)
      }
      if (contentOf(`${path}.bak`) !== before) {
        violated(`${nameOf(next)} replaced ${nameOf(before)}, but .bak holds ${nameOf(contentOf(`${path}.bak`))}`)
      }
      if (process.role === "gateway") {
        pageWrites.set(next, { previous: before, backupWanted, savedAs: saves, waited: waitsForRestart, state: "open" })
        waitsForRestart = false
      } else {
        fromCli.add(next)
        waitsForRestart = true
      }
      backupWanted = before
    }

    // --- Processes and the disk ----------------------------------------------------------------------------------
    let over = false
    const isDone = () => over

    const machine = yield* makeMachine<Process["role"]>({
      folder,
      random,
      now,
      // Around the lock more often, where two processes that both wait for it get in each other's way.
      slowShare: (file) => (file.includes(".lock") ? 0.15 : 0.03),
      onRename: (process, from, to) => {
        if (to === path) replaced(process, contentOf(from))
        // There is one .pending: that of the save which begins here, whatever it was for before.
        if (to === `${path}.pending`) savedOnTop()
        if (to.endsWith(".broken")) counts.staleLocksBroken++
      },
      onDeath: (process, why) => {
        note(`${process.role} ${why}`)
        if (process.role === "cli") backupUnknown = true
        // What it was applying is for the next start to take back, and for nobody else.
        else for (const write of pageWrites.values()) if (write.state === "open") write.state = "stuck"
        if (contentOf(`${path}.lock`) !== null) counts.diedHoldingLock++
        if (process.role === "gateway" && contentOf(`${path}.pending`) !== null) {
          counts.diedWithPending++
          // The next start then often finds the disk full, which chance alone hardly ever makes meet.
          if (now() < ACTIVE_MS && chance(0.3)) machine.fillDisk(now() + between(5_000, 20_000))
        }
      },
      onStrike: (process, power) => {
        if (power) counts.powerCuts++
        else counts[process.role === "gateway" ? "gatewayKills" : "cliKills"]++
      },
      onFullDisk: (process, file) => {
        counts.writesRefused++
        note(`${process.role} finds the disk full writing ${stableName(file.slice(path.length))}`)
        backupUnknown = true
      },
      onPowerCut: (torn) => {
        counts.tornFiles += torn
        // The lock of an earlier boot: named by its boot, or written in what is the future for a clock that went back.
        const lock = `${path}.lock`
        const held = contentOf(lock)
        if (held === null) return
        const kind = between(0, 2)
        if (kind === 1) fs.writeFileSync(lock, held.replace(/^\S+/, "an-earlier-boot"))
        const at = now() / 1000 + (kind === 2 ? 3_600 : 0)
        fs.utimesSync(lock, at, at)
      }
    })
    const { as, die, startProcess, unlessItDies } = machine

    // --- The gateway ---------------------------------------------------------------------------------------------
    let gateway: Running | undefined
    const running = () => gateway
    /** Page saves and CLI runs under way: the folder is compared with what runs when there are none. */
    let busy = 0

    const applyIn =
      (process: Process, state: { text: string | undefined; applying: number }) => (config: GatewayConfig) =>
        Effect.gen(function* () {
          const text = [...basesOf.keys()].find((each) => each.includes(`"${config.site}"`)) ?? ""
          const before = state.text
          if (state.applying++ > 0) violated("two configs are applied at once")
          state.text = undefined
          yield* Effect.sleep(between(0, 3_000))
          state.applying--
          if (!process.alive) return yield* Effect.never
          if (runs(text)) {
            state.text = text
            return change
          }
          if (chance(0.15)) {
            // The previous config does not start again either: the process ends, while the editor restores the file.
            yield* Effect.forkDetach(
              Effect.andThen(
                Effect.sleep(between(0, 150)),
                Effect.sync(() => die(process, "ends: the previous config does not start again"))
              )
            )
          } else state.text = before
          return yield* new ConfigApplyFailed({ message: "The new config did not start." })
        })

    /** What Cli.ts's run does with the config file, then the editor; the config it holds must start. */
    const start = (process: Process) =>
      Effect.gen(function* () {
        const store = yield* makeConfigStore(path)
        const refusedBefore = counts.writesRefused
        const recovered = yield* store.recoverPending
        if (Option.isSome(recovered)) counts.recovered++
        const { text } = yield* store.read
        const config = yield* parseConfig(text)
        note(`gateway starts with ${nameOf(text)}`)
        // Without a full disk, everything a page saved that did not start is out of the file by now.
        if (!runs(text)) {
          // Nor when a CLI run was killed while it held the lock: the start waits for it, but not twice.
          const locked = contentOf(`${path}.lock`) !== null
          if (
            !fromCli.has(text) &&
            !builtOn.has(text) &&
            !rollbackFailed &&
            !locked &&
            counts.writesRefused === refusedBefore
          ) {
            violated(`the gateway starts with ${nameOf(text)}, a page's config that was not to run`)
          }
        }
        if (!boots(text)) return die(process, "ends: its config does not start")
        const pending = contentOf(`${path}.pending`)?.includes(etagOf(text)) === true
        waitsForRestart = false
        rollbackFailed = false
        const state = { text: text as string | undefined, applying: 0, proven: false }
        const editor = yield* makeConfigEditor({
          file: { path, resolve: (each) => each },
          bindAddress: "127.0.0.1",
          running: () => config,
          apply: applyIn(process, state),
          secrets: {
            provider: ConfigProvider.fromUnknown({}),
            file: undefined,
            set: () => Effect.die(new Error("no save here carries a password"))
          }
        })
        gateway = Object.assign(state, { process, editor })
        if (!pending) for (const write of pageWrites.values()) write.state = "settled"
        mustGoBack = pending && !runs(text) ? text : undefined
        if (!runs(text)) return
        // Gateway.ts's `proven`: the broker answers and the BACnet port opens, some time after the start.
        yield* Effect.forkDetach(
          Effect.gen(function* () {
            yield* Effect.sleep(between(0, 8_000))
            if (!process.alive) return
            yield* editor.forgetCutOffSave
            if (!process.alive) return
            state.proven = true
            const write = pageWrites.get(text)
            if (write?.state === "stuck") write.state = "settled"
          })
        )
      })

    /** Docker's restart policy: a gateway that ended is started again. */
    const supervisor = Effect.gen(function* () {
      while (!isDone()) {
        const process = startProcess("gateway")
        const scope = yield* Scope.make()
        busy++
        const started = yield* unlessItDies(process, Scope.provide(start(process), scope))
        busy--
        if (Option.isSome(started) && Exit.isFailure(started.value)) {
          violated(`the gateway does not start: ${String(started.value.cause)}`)
          die(process, "ends")
        }
        yield* Deferred.await(process.died)
        gateway = undefined
        yield* Effect.sleep(between(100, 3_000))
      }
    })

    // --- The people ----------------------------------------------------------------------------------------------
    const isOver = () => now() >= ACTIVE_MS

    const failedSave = (tag: string, message: string) => {
      if (tag === "ConfigConflict") counts.conflicts++
      else if (tag === "ConfigWriteFailed") counts.savesFailed++
      else if (message.includes("failed too")) rollbackFailed = true
      else if (message.includes("is left as it is")) counts.leftAsChanged++
      else if (message.includes("holds the previous config again")) counts.rolledBack++
      else violated(`a page save failed with ${tag}: ${message}`)
    }

    /** A browser: reads the file, takes a moment, saves a change or goes back to the config from before. */
    const browser = Effect.gen(function* () {
      while (!isOver()) {
        yield* Effect.sleep(between(0, 4_000))
        const to = gateway
        if (to === undefined) continue
        busy++
        const undo = chance(0.25)
        const read = yield* unlessItDies(
          to.process,
          undo
            ? Effect.map(to.editor.previous, (previous) =>
                previous.available ? { text: previous.text ?? "", etag: previous.etag ?? "" } : undefined
              )
            : to.editor.file
        )
        if (Option.isSome(read) && Exit.isSuccess(read.value) && read.value.value !== undefined) {
          const { etag, text: seen } = read.value.value
          const text = undo ? seen : textOf(++sites, kindOf(0.7))
          // An undo names the file it was read beside by its ETag alone.
          const base = undo ? [...basesOf.keys()].find((each) => etagOf(each) === etag) : seen
          if (base !== undefined) declare(text, base)
          yield* Effect.sleep(between(0, 1_500))
          const saved = yield* unlessItDies(to.process, to.editor.save(text, etag))
          if (Option.isSome(saved)) {
            if (Exit.isSuccess(saved.value)) {
              counts[undo ? "pageUndos" : "pageSaves"]++
              note(`the page is told ${nameOf(text)} is saved`)
              const write = pageWrites.get(text)
              if (write === undefined) violated(`the page was told ${nameOf(text)} is saved, which was never written`)
              else write.state = "settled"
            } else {
              const error = Option.getOrUndefined(Exit.findErrorOption(saved.value))
              if (error === undefined) violated(`a page save died: ${String(saved.value.cause)}`)
              else {
                note(`the page is told ${nameOf(text)} failed: ${error._tag}`)
                failedSave(error._tag, error.message)
                const write = pageWrites.get(text)
                if (write !== undefined) write.state = error.message.includes("failed too") ? "stuck" : "settled"
              }
            }
          }
        }
        busy--
      }
    })

    /** Someone at the CLI: `config set` or `config undo`, each run a process of its own. */
    const commandLine = Effect.gen(function* () {
      while (!isOver()) {
        yield* Effect.sleep(between(0, 6_000))
        busy++
        const process = startProcess("cli")
        const undo = chance(0.25)
        let made: string | undefined
        const held = new Set([contentOf(path) ?? ""])
        const backup = contentOf(`${path}.bak`)
        const run = undo
          ? // Which text it read is its own business: any the file holds from here on may be it.
            Effect.suspend(() => {
              for (const text of basesOf.keys()) if (backup !== null) declare(backup, text)
              return Effect.asVoid(undoConfig(path, { dryRun: false }))
            })
          : Effect.asVoid(
              editConfigFile(
                path,
                {
                  again: "again",
                  refused: "refused",
                  change: (raw) => {
                    made = textOf(++sites, kindOf(0.95))
                    declare(made, configText(raw))
                    return { raw: JSON.parse(made), report: () => undefined }
                  }
                },
                { dryRun: false }
              )
            )
        const done = yield* unlessItDies(process, run)
        if (Option.isSome(done)) {
          if (Exit.isSuccess(done.value)) counts[undo ? "cliUndos" : "cliEdits"]++
          else {
            const error = Option.getOrUndefined(Exit.findErrorOption(done.value))
            if (error === undefined) violated(`a CLI run died: ${String(done.value.cause)}`)
            else if (error.message.includes("changed while this ran")) counts.conflicts++
            else if (error.message.includes("is as it was")) counts.savesFailed++
            else if ("code" in error && error.code === "no-backup") held.clear()
            else violated(`a CLI run failed: ${error.message}`)
            if (made !== undefined && written.has(made)) violated(`the CLI said ${nameOf(made)} was not written`)
          }
          if (made !== undefined && Exit.isSuccess(done.value) && !written.has(made)) {
            violated(`the CLI said ${nameOf(made)} is written`)
          }
        }
        machine.leave(process)
        busy--
      }
    })

    const faults = Effect.gen(function* () {
      while (!isOver()) {
        yield* Effect.sleep(between(500, 12_000))
        const roll = random()
        if (roll < 0.2) {
          machine.fillDisk(now() + between(200, 4_000))
        } else {
          // One in four waits for a lock that is made and not written yet, which chance alone hardly ever hits.
          const lock = chance(0.25)
          const role = roll < 0.6 ? "gateway" : roll < 0.8 ? "cli" : "power"
          machine.strikeAt({
            role,
            only: lock ? (method, file) => method === "write" && file.endsWith(".lock") : undefined,
            operations: lock ? 0 : between(0, 30)
          })
        }
      }
      machine.strikeAt(undefined)
      machine.fillDisk(0)
    })

    // --- What must hold whenever nothing is in progress ----------------------------------------------------------
    let compared = 0
    const compareWhenQuiet = () => {
      if (busy > 0 || gateway?.text === undefined || !gateway.process.alive || trace.length === compared) return
      compared = trace.length
      counts.quietChecks++
      const file = contentOf(path)
      const backup = contentOf(`${path}.bak`)
      if (backupUnknown) backupWanted = backup
      else if (backup !== backupWanted) {
        violated(`.bak holds ${nameOf(backup)}, not ${nameOf(backupWanted)}, which the last save replaced`)
        backupWanted = backup
      }
      // One a full disk kept the start from putting right names a text that was never written: a later start does.
      const pending = contentOf(`${path}.pending`)
      backupUnknown = pending !== null
      if (!waitsForRestart && !rollbackFailed && file !== gateway.text) {
        violated(`the gateway runs ${nameOf(gateway.text)}, but the file holds ${nameOf(file)}`)
      }
      const names = pending?.includes(etagOf(file ?? "")) === true
      if (mustGoBack !== undefined && !names) violated(`nothing takes ${nameOf(mustGoBack)} back any more`)
      if (!rollbackFailed && gateway.proven && names) {
        violated(`a .pending is left behind that takes ${nameOf(file)}, which runs, back at the next start`)
      }
    }

    yield* Effect.forkDetach(supervisor)
    const people = [
      yield* Effect.forkDetach(browser),
      yield* Effect.forkDetach(browser),
      yield* Effect.forkDetach(commandLine),
      yield* Effect.forkDetach(faults)
    ]

    /**
     * From one sleep's end to the next, everything that follows from it done in between. A few turns are enough, and
     * the same on any machine, since nothing here waits for real I/O: the files answer at once.
     */
    const settle = Effect.promise(async () => {
      await eventLoopTurn()
      await eventLoopTurn()
      await eventLoopTurn()
    })
    const runUntil = (end: number) =>
      Effect.gen(function* () {
        while (true) {
          const next = testClock.stateUnsafe().sleeps[0]
          if (next === undefined || next[0] > end) break
          yield* testClock.setTime(next[0])
          yield* settle
          compareWhenQuiet()
        }
        yield* testClock.setTime(end)
      })
    yield* settle
    yield* runUntil(ACTIVE_MS + QUIET_MS)
    for (const fiber of people) if (fiber.pollUnsafe() === undefined) violated("a save never ended")

    // Whatever happened, the folder still takes an edit, and a gateway that starts then runs it.
    const last = startProcess("cli")
    busy++
    const edited = yield* Effect.forkDetach(
      as(last)(
        editConfigFile(
          path,
          {
            again: "again",
            refused: "refused",
            change: (raw) => {
              const text = textOf(++sites, "runs")
              declare(text, configText(raw))
              return { raw: JSON.parse(text), report: () => undefined }
            }
          },
          { dryRun: false }
        )
      )
    )
    yield* runUntil(ACTIVE_MS + 2 * QUIET_MS)
    busy--
    const outcome = edited.pollUnsafe()
    if (outcome === undefined || Exit.isFailure(outcome)) {
      violated(`the last edit is not taken: ${outcome === undefined ? "it never ended" : String(outcome.cause)}`)
    }
    const before = running()
    if (before !== undefined) die(before.process, "is restarted")
    yield* runUntil(ACTIVE_MS + 3 * QUIET_MS)
    if (running()?.text !== textOf(sites, "runs")) {
      violated(`after the last edit and a restart the gateway runs ${nameOf(running()?.text)}`)
    }
    if (contentOf(`${path}.lock`) !== null) violated("a lock is left behind")

    const run: ConfigSavesRun = { violations: [...violations], counts: { ...counts }, trace: [...trace] }
    over = true
    yield* machine.end
    yield* settle
    fs.rmSync(folder, { recursive: true, force: true })
    return run
  }).pipe(Effect.provide(Layer.mergeAll(NodePath.layer, Logger.layer([]))), Effect.provide(TestClock.layer()))
