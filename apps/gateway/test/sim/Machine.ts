/**
 * One machine in a small simulation: processes that come and go, the files of one folder, and the faults that hit
 * them. Every file operation takes a few seeded milliseconds, so the seed decides how the processes interleave; at a
 * chosen operation a process is killed or the power goes, and the disk is full now and then. What the processes do is
 * the real code, and what must hold is the simulation's (`ConfigSaves.ts`, `Upgrades.ts`).
 */
import { ConfigProvider, Deferred, Effect, type Exit, Fiber, FileSystem, Option } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { asPlatformError } from "../../src/SafeFile.ts"
import { synchronousFiles } from "./Files.ts"
import { CurrentProcess, type FileProcess } from "./ProcessFiles.ts"

/** One process: its file operations go through `step`, until it dies. */
export interface Process<Role extends string> extends FileProcess {
  readonly role: Role
  alive: boolean
  readonly died: Deferred.Deferred<void>
}

/** The next fault that waits for a file operation: which process it hits, after how many of them, and at which only. */
interface Strike<Role extends string> {
  readonly role: Role | "power"
  readonly only?: ((method: string, path: string) => boolean) | undefined
  operations: number
}

export interface MachineOptions<Role extends string> {
  readonly folder: string
  /** The seed's next number, 0 to 1. */
  readonly random: () => number
  /** The simulation's time. */
  readonly now: () => number
  /** How often an operation on `path` takes long. */
  readonly slowShare: (path: string) => number
  /** Whether the folder takes hard links; most do, a FAT stick and some shares do not. */
  readonly hardLinks?: boolean
  /** An operation's time is over and it is about to happen. */
  readonly onOperation?: (process: Process<Role>, method: string, path: string) => void
  /** Before `to` is replaced by `from`. */
  readonly onRename: (process: Process<Role>, from: string, to: string) => void
  /** `process` is gone; `why` as a sentence goes on after its name. */
  readonly onDeath: (process: Process<Role>, why: string) => void
  /** A fault is about to hit `process` itself, or the power, at this operation. */
  readonly onStrike: (process: Process<Role>, power: boolean) => void
  readonly onFullDisk: (process: Process<Role>, path: string) => void
  /** The power is gone and back: how many files it emptied. */
  readonly onPowerCut: (torn: number) => void
}

/** A file time after this (2001) is the machine's: a simulation starts at 0. */
const REAL_TIME_MS = 1e12

/** What `file` holds; null when it is not there. */
export const contentOf = (file: string) => {
  try {
    return fs.readFileSync(file, "utf8")
  } catch {
    return null
  }
}

/** A name in a trace, the same for every run of a seed: without the random part of a temporary file's. */
export const stableName = (path: string) => path.replace(/[0-9a-f]{12}(?=\.tmp$)/, "*")

const errorOf = (code: string, message: string) => Object.assign(new Error(message), { code })

export const makeMachine = Effect.fnUntraced(function* <Role extends string>(options: MachineOptions<Role>) {
  const { folder, random, now } = options
  const between = (low: number, high: number) => Math.round(low + random() * (high - low))
  const processes = new Set<Process<Role>>()
  /** Files by inode, so a rename or a link takes it along: written, and not on the disk yet. */
  const unsynced = new Set<bigint>()
  let strike: Strike<Role> | undefined
  let diskFullUntil = 0
  let over = false
  let pids = 0
  let boot = 1
  const ended = yield* Deferred.make<void>()
  const processOver = Effect.fail(asPlatformError("open", folder)(new Error("the run is over")))
  // A dead process does nothing more; once the run is over its fibers may unwind.
  const dead = Effect.andThen(Deferred.await(ended), processOver)

  const files = () =>
    fs
      .readdirSync(folder, { recursive: true, withFileTypes: true })
      .filter((each) => each.isFile())
      .map((each) => join(each.parentPath, each.name))

  /** Every file that has this machine's time gets the simulation's: a lock's age is told by it. */
  const stampFiles = () => {
    for (const file of files()) {
      if (fs.statSync(file).mtimeMs > REAL_TIME_MS) fs.utimesSync(file, now() / 1000, now() / 1000)
    }
  }
  const stamp = Effect.sync(stampFiles)

  const die = (process: Process<Role>, why: string) => {
    if (!process.alive) return
    process.alive = false
    processes.delete(process)
    options.onDeath(process, why)
    Deferred.doneUnsafe(process.died, Effect.void)
  }

  const cutPower = () => {
    for (const process of processes) die(process, "loses its power")
    let torn = 0
    for (const file of files()) {
      if (!unsynced.has(fs.statSync(file, { bigint: true }).ino)) continue
      torn++
      fs.truncateSync(file, 0)
      fs.utimesSync(file, now() / 1000, now() / 1000)
    }
    unsynced.clear()
    boot++
    options.onPowerCut(torn)
  }

  const startProcess = (role: Role): Process<Role> => {
    const process: Process<Role> = {
      role,
      pid: ++pids,
      alive: true,
      died: Deferred.makeUnsafe(),
      unsynced: (descriptor, waiting) => {
        const { ino } = fs.fstatSync(descriptor, { bigint: true })
        if (waiting) unsynced.add(ino)
        else unsynced.delete(ino)
      },
      step: (method, path) =>
        Effect.gen(function* () {
          if (!process.alive || over) return yield* dead
          // What the operation before this one wrote, also through node:fs/promises.
          stampFiles()
          // Most take a moment; now and then the SD card is busy with something else.
          const slow = random() < options.slowShare(path)
          yield* Effect.sleep(slow ? between(30, 400) : between(1, 15))
          if (!process.alive || over) return yield* dead
          if (
            strike !== undefined &&
            (strike.role === "power" || strike.role === role) &&
            (strike.only === undefined || strike.only(method, path)) &&
            strike.operations-- <= 0
          ) {
            const power = strike.role === "power"
            strike = undefined
            options.onStrike(process, power)
            if (power) cutPower()
            else die(process, `is killed before ${method} ${stableName(path.slice(folder.length + 1))}`)
            return yield* dead
          }
          if (now() < diskFullUntil && method === "write") {
            options.onFullDisk(process, path)
            return yield* asPlatformError(method, path)(errorOf("ENOSPC", "ENOSPC: no space left"))
          }
          options.onOperation?.(process, method, path)
        })
    }
    processes.add(process)
    return process
  }

  const filesOf = (process: Process<Role>): FileSystem.FileSystem => {
    const synchronous = synchronousFiles(process.step)
    return FileSystem.make({
      ...synchronous,
      readFile: (file) =>
        file === "/proc/sys/kernel/random/boot_id"
          ? Effect.as(process.step("readFile", file), new TextEncoder().encode(`boot-${boot}\n`))
          : synchronous.readFile(file),
      open: (file, how) =>
        Effect.map(
          Effect.tap(synchronous.open(file, how), () => stamp),
          (handle) => ({
            ...handle,
            writeAll: (bytes) => Effect.andThen(handle.writeAll(bytes), stamp)
          })
        ),
      link: (from, to) =>
        options.hardLinks === false
          ? Effect.andThen(
              process.step("link", to),
              Effect.fail(asPlatformError("link", to)(errorOf("EPERM", "EPERM: operation not permitted")))
            )
          : Effect.andThen(synchronous.link(from, to), stamp),
      // Not synced, and cut off in the middle when the process dies there or the disk is full.
      writeFile: (file, data, how) =>
        Effect.gen(function* () {
          yield* process.step("open", file)
          const descriptor = yield* Effect.try({
            try: () => fs.openSync(file, how?.flag ?? "w", how?.mode),
            catch: asPlatformError("open", file)
          })
          const half = Math.floor(data.length / 2)
          process.unsynced(descriptor, true)
          fs.writeSync(descriptor, data.subarray(0, half))
          yield* stamp
          yield* process
            .step("write", file)
            .pipe(
              Effect.andThen(Effect.sync(() => fs.writeSync(descriptor, data.subarray(half)))),
              Effect.andThen(stamp),
              Effect.ensuring(Effect.sync(() => fs.closeSync(descriptor)))
            )
        }),
      rename: (from, to) =>
        Effect.andThen(
          process.step("rename", to),
          Effect.andThen(
            Effect.try({
              try: () => {
                if (fs.existsSync(from)) options.onRename(process, from, to)
                fs.renameSync(from, to)
              },
              catch: asPlatformError("rename", to)
            }),
            stamp
          )
        )
    })
  }

  /** `body` as code of `process`: on its files, with nothing of this machine's environment. */
  const as =
    (process: Process<Role>) =>
    <A, E, R>(body: Effect.Effect<A, E, R>) =>
      body.pipe(
        Effect.provideService(CurrentProcess, process),
        Effect.provideService(FileSystem.FileSystem, filesOf(process)),
        Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown({}))
      )

  /** What the process's `fiber` comes to, or none when the process dies first: whoever waited for it is told nothing. */
  const outcomeOf = <A, E>(process: Process<Role>, fiber: Fiber.Fiber<A, E>) =>
    Effect.gen(function* () {
      const outcome = yield* Effect.raceFirst(
        Effect.map(Fiber.await(fiber), Option.some),
        Effect.as(Deferred.await(process.died), Option.none<Exit.Exit<A, E>>())
      )
      return process.alive ? outcome : Option.none<Exit.Exit<A, E>>()
    })

  return {
    startProcess,
    die,
    cutPower,
    as,
    outcomeOf,
    unlessItDies: <A, E, R>(process: Process<Role>, body: Effect.Effect<A, E, R>) =>
      Effect.flatMap(Effect.forkDetach(as(process)(body)), (fiber) => outcomeOf(process, fiber)),
    /** The process ended by itself. */
    leave: (process: Process<Role>) => {
      process.alive = false
      processes.delete(process)
    },
    strikeAt: (next: Strike<Role> | undefined) => {
      strike = next
    },
    /** Nothing can be written until then. */
    fillDisk: (until: number) => {
      diskFullUntil = until
    },
    /** What a dead process never does: a call of its own that waits (`docker`) ends in it. */
    dead,
    /** From here on the dead processes' fibers unwind, which nobody is told of. */
    end: Effect.suspend(() => {
      over = true
      return Deferred.succeed(ended, undefined)
    })
  }
})
