/**
 * Upgrades in a small world of their own: two people who run `upgrade`, `up` and `restart` in one gateway's folder,
 * a Docker that pulls, checks and starts, a registry with new releases of which some do not work, and a disk that
 * takes its time. Commands are stopped with Ctrl-C, killed, or lose their power; the disk is full now and then. The
 * code is the real one (Deploy.ts, TempFile.ts, DeployRecord.ts); Docker, the registry and the status page are not.
 *
 * The rules are those of the TLA+ model (test/tla/upgrade/Upgrade.tla), checked here on the code: the model tries
 * every order of its steps, this tries many orders of the code's own, with what the model takes for one step (a lock
 * taken over) or leaves out (a lock that a power cut empties, a write of compose.yaml that a full disk refuses,
 * `compose up` that fails or goes on after its CLI was killed, a folder without hard links).
 *
 * Not tried: compose.yaml edited by hand, a wall clock that jumps, and a rename that a power cut undoes (only a
 * file's content is lost).
 */
import * as NodePath from "@effect/platform-node/NodePath"
import type { DeviceStatus } from "@ot-gateway/api"
import { Console, Effect, Exit, Fiber, Layer, Logger, Option } from "effect"
import { TestClock } from "effect/testing"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { vi } from "vitest"
import {
  composeTag,
  type DeployFailed,
  Docker,
  type DockerResult,
  type FetchSnapshot,
  releaseOf,
  up,
  upgrade,
  upgradeLockName,
  withComposeTag
} from "../../src/Deploy.ts"
import { composeTemplatePath } from "../../src/Folder.ts"
import { GatewayUnreachable } from "../../src/StatusReport.ts"
import { contentOf, makeMachine, type Process as MachineProcess, stableName } from "./Machine.ts"
import { processNow } from "./ProcessFiles.ts"
import { seeded } from "./Seeded.ts"

// TempFile.ts writes through node:fs/promises.
vi.mock("node:fs/promises", async (original) => (await import("./ProcessFiles.ts")).processFiles(await original()))

type Process = MachineProcess<"cli">

/** What a run came across, so a set of runs can say that it tried what it is for. */
export const emptyCounts = () => ({
  upgraded: 0,
  rolledBack: 0,
  /** The old release did not come back either, and the person was told. */
  rollbackFailed: 0,
  /** Stopped before anything changed: the new release refused the config, or could not be pulled. */
  rejected: 0,
  pullFailed: 0,
  /** Another command was at it. */
  refused: 0,
  lockFailed: 0,
  /** `up` and `restart` that saw values. */
  started: 0,
  /** A release put back that a stopped upgrade had moved away from. */
  recovered: 0,
  interrupted: 0,
  kills: 0,
  powerCuts: 0,
  /** Upgrades that died with a release in compose.yaml that nobody had seen working. */
  diedUnproven: 0,
  tornFiles: 0,
  writesRefused: 0,
  /** A lock kept alive by its file's time, since the disk was full. */
  touched: 0,
  composeFailed: 0,
  /** Times no command ran and what runs was compared with compose.yaml. */
  quietChecks: 0
})
export type Counts = ReturnType<typeof emptyCounts>

export interface UpgradesRun {
  readonly violations: ReadonlyArray<string>
  readonly counts: Counts
  /** What happened, in order, with the virtual millisecond: what a failing seed is read by. */
  readonly trace: ReadonlyArray<string>
}

/** What a release does: brings values, runs without them, does not start, or does not take the config. */
type Kind = "works" | "no-values" | "no-start" | "rejects"

interface Container {
  /** With its digest, as compose.yaml named it. */
  readonly tag: string
  readonly answersAt: number
  readonly valuesAt: number
}

const config = {
  site: "s",
  building: "b",
  id: "main",
  mqtt: { url: "mqtt://127.0.0.1:1883" },
  status: { port: 8099 },
  devices: [
    {
      id: "room",
      protocol: "simulator",
      points: [{ id: "temp", name: "Temp", waveform: "sine", min: 18, max: 22, periodSeconds: 60 }]
    }
  ]
}

const IMAGE = "ghcr.io/phocal-ai/ot-gateway"
const template = fs.readFileSync(composeTemplatePath, "utf8")
const digestFor = (release: string) => `sha256:${Buffer.from(release).toString("hex").padEnd(64, "0")}`

const ok = (stdout = ""): DockerResult => ({ exitCode: 0, stdout, stderr: "" })
const failed = (stderr: string): DockerResult => ({ exitCode: 1, stdout: "", stderr })

const eventLoopTurn = () => new Promise<void>((resolve) => setImmediate(resolve))

const ACTIVE_MS = 600_000
/** After the faults: a stale lock (30 s) and the longest command are over by then. */
const QUIET_MS = 420_000

export const simulateUpgrades = (seed: number) =>
  Effect.gen(function* () {
    const random = seeded(seed)
    const between = (low: number, high: number) => Math.round(low + random() * (high - low))
    const chance = (share: number) => random() < share

    // A write goes to the real path, which a temporary folder on macOS is not.
    const folder = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "ot-gateway-upgrades-")))
    const compose = join(folder, "compose.yaml")
    const lockFile = join(folder, upgradeLockName)
    fs.mkdirSync(join(folder, "config"))
    fs.writeFileSync(join(folder, "config", "ot-gateway.json"), JSON.stringify(config))
    fs.writeFileSync(compose, withComposeTag(template, "v1.0.0"))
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

    // --- The releases, and what is known of them -------------------------------------------------------------------
    const releases = new Map<string, Kind>([["v1.0.0", "works"]])
    let newest = "v1.0.0"
    const publish = (kind: Kind) => {
      newest = `v1.0.${releases.size}`
      releases.set(newest, kind)
      note(`${newest} is out, which ${kind}`)
    }
    /** Those whose values a command saw, and the first: what may run once no command does. */
    const proven = new Set(["v1.0.0"])
    /** The release compose.yaml names; "" when it names none. */
    const inFile = () => releaseOf(composeTag(contentOf(compose) ?? "") ?? "")

    // --- What each command saw and did ---------------------------------------------------------------------------
    interface Command {
      readonly name: string
      /** compose.yaml as it last read or wrote it. */
      seen: string | null
      /** Releases whose check of the config it saw pass. */
      readonly checked: Set<string>
      /** It wrote a release nobody had seen working. */
      wrote: boolean
      /** The release that ran had no value yet, or none any more, so the new one only has to answer. */
      nothingToKeep: boolean | undefined
      /** Its last `compose up`, if it ran one: one that failed was told. */
      started: "never" | "yes" | "failed"
    }
    const commands = new Map<number, Command>()
    const commandOf = (process: Process) => {
      const command = commands.get(process.pid)
      if (command === undefined) throw new Error(`no command with pid ${process.pid}`)
      return command
    }

    const replaced = (process: Process, next: string | null) => {
      const command = commandOf(process)
      const before = contentOf(compose)
      const tag = composeTag(next ?? "")
      const release = releaseOf(tag ?? "")
      note(`${command.name} writes ${tag === undefined ? "no release" : release} over ${inFile()}`)
      if (next === null || !releases.has(release)) return violated("compose.yaml gets no release")
      if (before !== command.seen) {
        violated(`${command.name} wrote ${release} over a compose.yaml it had not read`)
      }
      command.seen = next
      if (proven.has(release)) return
      command.wrote = true
      if (!command.checked.has(release)) violated(`compose.yaml names ${release}, which was not checked first`)
    }

    // --- The machine ---------------------------------------------------------------------------------------------
    let over = false
    /** `compose up` calls under way: they go on when their CLI is killed. */
    const starting = new Set<{ cancelled: boolean }>()
    const boots = (tag: string): Container => {
      const answersAt = now() + between(1_000, 8_000)
      // Now and then a device is off, also for a release that works.
      const works = releases.get(releaseOf(tag)) === "works" && (now() >= ACTIVE_MS || chance(0.95))
      return { tag, answersAt, valuesAt: works ? answersAt + between(500, 10_000) : Number.POSITIVE_INFINITY }
    }
    let container = boots("v1.0.0")
    const bringsValues = () => container.valuesAt < Number.POSITIVE_INFINITY

    const machine = yield* makeMachine<"cli">({
      folder,
      random,
      now,
      slowShare: () => 0.05,
      hardLinks: chance(0.8),
      onOperation: (process, method, path) => {
        if (path === compose && method === "readFile") commandOf(process).seen = contentOf(compose)
        if (method === "utimes") counts.touched++
      },
      onRename: (process, from, to) => {
        if (to === compose) replaced(process, contentOf(from))
      },
      onDeath: (process, why) => {
        const command = commandOf(process)
        note(`${command.name} ${why}`)
        if (command.wrote && !proven.has(inFile())) counts.diedUnproven++
      },
      onStrike: (_process, power) => {
        if (!power) counts.kills++
      },
      onFullDisk: (process, path) => {
        counts.writesRefused++
        note(`${commandOf(process).name} finds the disk full writing ${stableName(path.slice(folder.length + 1))}`)
      },
      onPowerCut: (torn) => {
        counts.powerCuts++
        counts.tornFiles += torn
        for (const each of starting) each.cancelled = true
        // Docker's restart policy: the container there was starts again.
        container = boots(container.tag)
        note(`the power is back: ${releaseOf(container.tag)} runs, compose.yaml names ${inFile()}`)
      }
    })

    // --- Docker and the status page ------------------------------------------------------------------------------
    const composeUp = (process: Process, recreate: boolean) =>
      Effect.gen(function* () {
        const command = commandOf(process)
        const run = { cancelled: false }
        starting.add(run)
        const text = contentOf(compose)
        const start = Effect.gen(function* () {
          yield* Effect.sleep(between(300, 5_000))
          starting.delete(run)
          if (run.cancelled || over) return failed("cancelled")
          if (now() < ACTIVE_MS && chance(0.04)) {
            command.started = "failed"
            counts.composeFailed++
            note(`${command.name} is told that docker compose up failed`)
            return failed("Error response from daemon: driver failed programming external connectivity")
          }
          const tag = composeTag(text ?? "") ?? ""
          const release = releaseOf(tag)
          command.started = "yes"
          if (container.tag !== tag || recreate) container = boots(tag)
          note(`${command.name} started ${release}, which ${bringsValues() ? "brings" : "brings no"} values`)
          if (!proven.has(release) && !command.checked.has(release)) {
            violated(`${command.name} starts ${release}, which a stopped upgrade left and nobody saw working`)
          }
          return ok()
        })
        const fiber = yield* Effect.forkDetach(start)
        return yield* Fiber.join(fiber).pipe(
          // Ctrl-C reaches docker too.
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              run.cancelled = true
            })
          )
        )
      })

    const answer = (process: Process, args: ReadonlyArray<string>): Effect.Effect<DockerResult> =>
      Effect.gen(function* () {
        const [first] = args
        if (first === "pull") {
          yield* Effect.sleep(between(500, 20_000))
          return now() < ACTIVE_MS && chance(0.08) ? failed("net/http: TLS handshake timeout") : ok()
        }
        if (first === "image") {
          const release = args.at(-1)?.split(":").at(-1) ?? ""
          if (args.includes("{{.Id}}")) return chance(0.3) ? ok("sha256:1") : failed("no such image")
          return chance(0.9) ? ok(JSON.stringify([`${IMAGE}@${digestFor(release)}`])) : ok("[]")
        }
        if (first === "run") {
          yield* Effect.sleep(between(500, 4_000))
          const release = releaseOf((args.find((each) => each.startsWith(`${IMAGE}:`)) ?? "").slice(IMAGE.length + 1))
          if (releases.get(release) === "rejects") return failed("error: devices.room has a key it does not know")
          commandOf(process).checked.add(release)
          return ok()
        }
        if (first === "ps") {
          return ok(["c1", "ot-gateway", "running", "ot-gateway", "gateway", "False", folder].join("\t"))
        }
        if (args.includes("ps")) return ok("c1")
        if (args.includes("logs")) return chance(0.1) ? failed("no such container") : ok("the last line")
        if (args.includes("up")) return yield* composeUp(process, args.includes("--force-recreate"))
        return yield* Effect.die(new Error(`the simulated docker does not know ${args.join(" ")}`))
      })

    const dockerOf = (process: Process) =>
      Docker.of({
        run: (args) =>
          Effect.gen(function* () {
            yield* Effect.sleep(between(20, 200))
            if (!process.alive) return yield* Effect.never
            const result = yield* answer(process, args)
            // A dead process is told nothing.
            return process.alive ? result : yield* Effect.never
          })
      })

    const device = (value: number | undefined): DeviceStatus => ({
      id: "room",
      protocol: "simulator",
      status: "ok",
      pollIntervalMs: 1000,
      lastSuccess: now(),
      pointCount: 1,
      points: [{ id: "temp", name: "Temp", writable: false, ...(value === undefined ? {} : { value }) }]
    })
    const statusPage: FetchSnapshot = (url) =>
      Effect.gen(function* () {
        yield* Effect.sleep(between(5, 50))
        if (releases.get(releaseOf(container.tag)) === "no-start" || now() < container.answersAt) {
          return yield* new GatewayUnreachable({
            url,
            message: "connection refused",
            code: "gateway-unreachable",
            hint: "is it running?"
          })
        }
        const command = commands.get(processNow()?.process.pid ?? 0)
        const hasValue = now() >= container.valuesAt
        if (command !== undefined) command.nothingToKeep ??= !hasValue
        return {
          site: "s",
          building: "b",
          id: "main",
          version: releaseOf(container.tag),
          devices: [device(hasValue ? 20 : undefined)],
          now: now()
        }
      })

    // --- What a command says when it ends ------------------------------------------------------------------------
    /** What runs and what compose.yaml names are one release, which someone saw working. */
    const settled = (what: string) => {
      const file = inFile()
      const runs = releaseOf(container.tag)
      if (file !== runs) violated(`${what}: compose.yaml names ${file}, but ${runs} runs`)
      else if (!proven.has(runs)) violated(`${what}: ${runs} runs, which nobody saw working`)
    }

    /** What a command that gives up may say, and what is counted for it. */
    const said: Partial<Record<DeployFailed["code"], keyof Counts | null>> = {
      "upgrade-rolled-back": "rolledBack",
      "rollback-failed": "rollbackFailed",
      "config-rejected": "rejected",
      "pull-failed": "pullFailed",
      "upgrade-running": "refused",
      "upgrade-lock-failed": "lockFailed",
      // From `up` and `restart`.
      "compose-failed": null,
      "device-failing": null,
      "values-missing": null,
      "gateway-not-answering": null,
      "old-release": null
    }
    /** These say that nothing changed. */
    const changedNothing = new Set(["config-rejected", "pull-failed", "upgrade-running", "upgrade-lock-failed"])

    const failure = (command: Command, { code, message }: DeployFailed) => {
      const count = said[code]
      if (count === undefined) return violated(`${command.name} failed with ${code}: ${message}`)
      if (count !== null) counts[count]++
      if (code === "rollback-failed") command.started = "failed"
      if (changedNothing.has(code) && command.wrote) {
        violated(`${command.name} says ${code}, but had changed compose.yaml`)
      }
      if (code !== "upgrade-rolled-back") return
      if (!bringsValues() && command.nothingToKeep === false) {
        violated(`${command.name} says the old release runs again, which brings no values`)
      }
      settled(`${command.name} rolled back`)
    }

    /** Commands under way. */
    let busy = 0

    /** One command, a process of its own, until it ends, is stopped or dies. */
    const runCommand = (what: "upgrade" | "up" | "restart", to: string | undefined, ctrlC: boolean) =>
      Effect.gen(function* () {
        const process = machine.startProcess("cli")
        const command: Command = {
          name: `${what} ${process.pid}`,
          seen: null,
          checked: new Set(),
          wrote: false,
          nothingToKeep: undefined,
          started: "never"
        }
        commands.set(process.pid, command)
        busy++
        note(`${command.name} begins${to === undefined ? "" : ` to ${to}`}`)
        const options = {
          platform: "linux",
          cli: "ot-gateway",
          cwd: folder,
          // Two minutes unless --timeout says less.
          timeout: chance(0.5) ? "2 minutes" : "30 seconds",
          fetchSnapshot: statusPage
        } as const
        const latest = Effect.sync(() => ({ tag: newest, url: "https://example.org" }))
        const body = Effect.gen(function* () {
          if (what === "upgrade") {
            const report = yield* upgrade(folder, { ...options, check: false, to, latest })
            if (report.action !== "upgrade" || !report.upgraded) return
            counts.upgraded++
            proven.add(report.to)
            if (inFile() !== report.to) violated(`${command.name} says ${report.to}, compose.yaml ${inFile()}`)
            if (!bringsValues() && command.nothingToKeep !== true)
              violated(`${command.name} says ${report.to} is there, which brings no values`)
            settled(command.name)
          } else {
            const debugHours = chance(0.3) ? between(1, 8) : undefined
            yield* up(folder, { ...options, recreate: what === "restart", debugHours })
            counts.started++
            settled(command.name)
          }
        })
        const say = (...words: ReadonlyArray<unknown>) => {
          const line = words.join(" ")
          if (line.includes("is back in compose.yaml")) counts.recovered++
          if (line.includes("could not go back")) command.started = "failed"
          // Seen now: a Ctrl-C before the report no longer goes back.
          if (what === "upgrade" && line.startsWith("✓ values flow")) proven.add(inFile())
          if (/^[!✗✓]|could not/.test(line)) note(`${command.name}: ${line.replaceAll(folder, "")}`)
        }
        const silent = Object.assign(Object.create(console), { log: say, error: say })
        const fiber = yield* Effect.forkDetach(
          machine.as(process)(
            body.pipe(Effect.provideService(Docker, dockerOf(process)), Effect.provideService(Console.Console, silent))
          )
        )
        if (ctrlC) {
          yield* Effect.forkDetach(
            Effect.gen(function* () {
              yield* Effect.sleep(between(100, 45_000))
              if (!process.alive || fiber.pollUnsafe() !== undefined) return
              counts.interrupted++
              note(`${command.name} is stopped with Ctrl-C`)
              yield* Fiber.interrupt(fiber)
            })
          )
        }
        const ended = yield* machine.outcomeOf(process, fiber)
        machine.leave(process)
        busy--
        const outcome = Option.getOrUndefined(ended)
        if (outcome === undefined) return undefined
        if (Exit.isSuccess(outcome)) note(`${command.name} is done`)
        else {
          const error = Option.getOrUndefined(Exit.findErrorOption(outcome))
          if (error === undefined) {
            if (!Exit.hasInterrupts(outcome)) violated(`${command.name} died: ${String(outcome.cause)}`)
          } else {
            note(`${command.name} fails: ${error._tag === "DeployFailed" ? error.code : error._tag}`)
            if (error._tag === "DeployFailed") failure(command, error)
          }
        }
        // However it ended, it left the folder in order, or had said that it could not.
        if (busy === 0 && command.started === "yes") {
          counts.quietChecks++
          settled(`after ${command.name}`)
        }
        return outcome
      })

    // --- The people and the faults -------------------------------------------------------------------------------
    const isOver = () => now() >= ACTIVE_MS

    const person = Effect.gen(function* () {
      while (!isOver()) {
        yield* Effect.sleep(between(0, 40_000))
        const roll = random()
        const older = [...releases.keys()][between(0, releases.size - 1)]
        yield* runCommand(
          roll < 0.75 ? "upgrade" : roll < 0.9 ? "up" : "restart",
          chance(0.2) ? older : undefined,
          chance(0.2)
        )
      }
    })

    const registry = Effect.gen(function* () {
      while (!isOver()) {
        yield* Effect.sleep(between(5_000, 60_000))
        const roll = random()
        publish(roll < 0.5 ? "works" : roll < 0.7 ? "no-values" : roll < 0.85 ? "no-start" : "rejects")
      }
    })

    const faults = Effect.gen(function* () {
      while (!isOver()) {
        yield* Effect.sleep(between(2_000, 50_000))
        const roll = random()
        if (roll < 0.25) {
          const full = between(200, 60_000)
          machine.fillDisk(now() + full)
          // Long enough for a lock to go stale: someone makes space and tries again at once, before the holder can
          // write its record.
          if (full > 32_000) {
            yield* Effect.sleep(full + between(0, 1_500))
            yield* Effect.forkDetach(runCommand(chance(0.5) ? "up" : "upgrade", undefined, false))
          }
        } else {
          // Half of them where the lock or compose.yaml changes, a moment that chance alone seldom hits.
          const changes = (method: string, path: string) =>
            method !== "readFile" && method !== "stat" && (path.startsWith(lockFile) || path.startsWith(compose))
          machine.strikeAt({
            role: roll < 0.75 ? "cli" : "power",
            only: chance(0.5) ? changes : undefined,
            operations: between(0, 12)
          })
        }
      }
      machine.strikeAt(undefined)
      machine.fillDisk(0)
    })

    // Its pid is how a command knows its own lock; all of these run in one real process. In the Docker wrapper each
    // command has a container of its own, and the same pid.
    const inContainers = chance(0.3)
    const pid = Object.getOwnPropertyDescriptor(process, "pid") ?? { value: process.pid }
    Object.defineProperty(process, "pid", {
      configurable: true,
      enumerable: true,
      get: () => {
        const command = processNow()?.process.pid
        return command === undefined ? pid.value : inContainers ? 1 : command
      }
    })

    const people = [
      yield* Effect.forkDetach(person),
      yield* Effect.forkDetach(person),
      yield* Effect.forkDetach(registry),
      yield* Effect.forkDetach(faults)
    ]

    /** From one sleep's end to the next, everything that follows from it done in between (`ConfigSaves.ts`). */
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
        }
        yield* testClock.setTime(end)
      })
    yield* settle
    yield* runUntil(ACTIVE_MS + QUIET_MS)
    for (const fiber of people) if (fiber.pollUnsafe() === undefined) violated("a command never ended")

    // Whatever happened, `up` puts the folder right, and an upgrade to a release that works then takes.
    const last = Effect.gen(function* () {
      yield* runCommand("up", undefined, false)
      settled("the last up")
      publish("works")
      const outcome = yield* runCommand("upgrade", undefined, false)
      if (outcome === undefined || Exit.isFailure(outcome)) violated("the last upgrade does not take")
      if (releaseOf(container.tag) !== newest) violated(`the last upgrade left ${releaseOf(container.tag)} running`)
    })
    const lastFiber = yield* Effect.forkDetach(last)
    yield* runUntil(ACTIVE_MS + 2 * QUIET_MS)
    if (lastFiber.pollUnsafe() === undefined) violated("the last commands never ended")
    for (const name of fs.readdirSync(folder)) {
      if (name.startsWith(upgradeLockName) && !name.endsWith(".tmp")) violated(`${name} is left behind`)
    }

    const run: UpgradesRun = { violations: [...violations], counts: { ...counts }, trace: [...trace] }
    over = true
    yield* machine.end
    yield* settle
    Object.defineProperty(process, "pid", pid)
    fs.rmSync(folder, { recursive: true, force: true })
    return run
  }).pipe(Effect.provide(Layer.mergeAll(NodePath.layer, Logger.layer([]))), Effect.provide(TestClock.layer()))
