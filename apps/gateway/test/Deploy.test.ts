/**
 * `up`, `down`, `restart` and `upgrade` against a scripted `docker` and a scripted status page: what they run, what
 * they write into compose.yaml, and how they end when values do not flow.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { describe, expect, it } from "@effect/vitest"
import type { DeviceStatus } from "@ot-gateway/api"
import { Deferred, Duration, Effect, Exit, FileSystem, Fiber, Layer, Option, Schema, Scope } from "effect"
import { TestClock } from "effect/testing"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync
} from "node:fs"
import type * as FilePromises from "node:fs/promises"
import { execFileSync } from "node:child_process"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { afterEach, vi } from "vitest"
import {
  acquireUpgradeLock,
  composeDebugHours,
  composeImage,
  composeTag,
  DeployFailed,
  digestOf,
  Docker,
  dockerFailure,
  type DockerResult,
  down,
  type FetchSnapshot,
  type GatewaySnapshot,
  lockAge,
  type LockRecord,
  lockSignOfLife,
  observe,
  freeName,
  releaseOf,
  renameCompose,
  up,
  upgrade,
  upgradeLockName,
  waitForValues,
  withComposeDebug,
  withComposeTag
} from "../src/Deploy.ts"
import { DEPLOY_FILE, DeployRecord } from "../src/DeployRecord.ts"
import { composeTemplatePath, withComposeName } from "../src/Folder.ts"
import { GatewayUnreachable } from "../src/StatusReport.ts"
import { stepUntil } from "./support/VirtualTime.ts"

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
      points: [
        { id: "power", name: "Power", waveform: "sine", min: 0, max: 10, periodSeconds: 60 },
        { id: "temp", name: "Temp", waveform: "sine", min: 18, max: 22, periodSeconds: 60 }
      ]
    }
  ]
}

const composeText = readFileSync(composeTemplatePath, "utf8")
const pinned = composeTag(composeText) ?? "missing"

/** How many more files can be made before the disk is full, for what is written through node:fs/promises. */
const disk = vi.hoisted(() => ({ fullAfter: Number.POSITIVE_INFINITY, synced: new Array<string>() }))
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof FilePromises>()
  const open = async (...args: Parameters<typeof real.open>) => {
    if (disk.fullAfter-- <= 0) throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" })
    const file = await real.open(...args)
    const sync = file.sync.bind(file)
    file.sync = () => {
      disk.synced.push(String(args[0]))
      return sync()
    }
    return file
  }
  return { ...real, default: { ...real, open }, open }
})

const directories: Array<string> = []
afterEach(() => {
  disk.fullAfter = Number.POSITIVE_INFINITY
  disk.synced = []
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

/** A folder with config/ot-gateway.json, and compose.yaml at `tag` unless `compose` is false. */
const folder = (options: { readonly compose?: false | string; readonly name?: string } = {}) => {
  const directory = mkdtempSync(join(tmpdir(), "ot-gateway-deploy-"))
  directories.push(directory)
  mkdirSync(join(directory, "config"))
  writeFileSync(join(directory, "config", options.name ?? "ot-gateway.json"), JSON.stringify(config))
  if (options.compose !== false) {
    writeFileSync(join(directory, "compose.yaml"), withComposeTag(composeText, options.compose ?? pinned))
  }
  return directory
}

const ok = (stdout = ""): DockerResult => ({ exitCode: 0, stdout, stderr: "" })
const failed = (stderr: string): DockerResult => ({ exitCode: 1, stdout: "", stderr })

/** The two calls that look whose gateway has the folder's name, before anything changes. */
const isLookup = (args: ReadonlyArray<string>) =>
  args[0] === "ps" || args[0] === "volume" || (args.includes("ps") && args.includes("-aq"))

/**
 * A `docker` that records its calls and answers with `respond` (a `DeployFailed`: the call fails, as a timeout). The
 * lookups are answered too, and not recorded: they change nothing.
 */
const scriptedDocker = (respond: (args: ReadonlyArray<string>) => DockerResult | DeployFailed = () => ok()) => {
  const calls: Array<string> = []
  const layer = Layer.succeed(
    Docker,
    Docker.of({
      run: (args) =>
        Effect.suspend(() => {
          if (!isLookup(args)) calls.push(args.join(" "))
          const answer = respond(args)
          return answer instanceof DeployFailed ? Effect.fail(answer) : Effect.succeed(answer)
        })
    })
  )
  return { calls, layer }
}

/**
 * A `docker` that also notes the release compose.yaml names each time the container is started: a start reads the
 * file, so the file must name the release to run before it (test/tla/upgrade RollbackFileFirst).
 */
const dockerNotingStarts = (directory: string, respond: (args: ReadonlyArray<string>) => DockerResult = () => ok()) => {
  const started: Array<string | undefined> = []
  const docker = scriptedDocker((args) => {
    if (args.join(" ").endsWith(" up -d")) {
      started.push(composeTag(readFileSync(join(directory, "compose.yaml"), "utf8")))
    }
    return respond(args)
  })
  return { ...docker, started }
}

const lockPath = (directory: string) => join(directory, upgradeLockName)
/** This machine's boot id, as the lock reads it ("" where there is none). */
const boot = existsSync("/proc/sys/kernel/random/boot_id")
  ? readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()
  : ""
const writeLock = (directory: string, record: Partial<LockRecord>) =>
  writeFileSync(
    lockPath(directory),
    JSON.stringify({
      pid: 4242,
      host: "other",
      command: "upgrade",
      boot,
      beat: 0,
      beatAt: 0,
      startedAt: 0,
      ...record
    })
  )

const device = (overrides: Partial<DeviceStatus> = {}): DeviceStatus => ({
  id: "room",
  protocol: "simulator",
  status: "ok",
  pollIntervalMs: 1000,
  lastSuccess: 1_000,
  pointCount: 2,
  points: [
    { id: "power", name: "Power", writable: false, value: 3 },
    { id: "temp", name: "Temp", writable: false, value: 20 }
  ],
  ...overrides
})

const snapshot = (overrides: Partial<GatewaySnapshot> = {}): GatewaySnapshot => ({
  site: "s",
  building: "b",
  id: "main",
  version: "v0.15.0",
  devices: [device()],
  now: 1_500,
  ...overrides
})

/** A status page that answers with each of `answers` in turn, the last one from then on. */
const scriptedStatus = (answers: ReadonlyArray<GatewaySnapshot | "down">): FetchSnapshot => {
  let index = 0
  return (url) =>
    Effect.suspend(() => {
      const answer = answers[Math.min(index, answers.length - 1)] ?? "down"
      index += 1
      return answer === "down"
        ? Effect.fail(
            new GatewayUnreachable({
              url,
              message: `no gateway status at ${url}: connection refused`,
              code: "gateway-unreachable",
              hint: "is it running?"
            })
          )
        : Effect.succeed(answer)
    })
}

/**
 * Moves the test clock a second at a time, letting real file I/O in between happen, until `fiber` is done: the
 * upgrade writes compose.yaml between its waits.
 */
const driveClock = <A, E>(fiber: Fiber.Fiber<A, E>) =>
  Effect.andThen(
    stepClock(() => fiber.pollUnsafe() !== undefined),
    Fiber.join(fiber)
  )

/**
 * Moves the test clock a second at a time until `done` (at most 600 s), each step once no file operation is in
 * flight. A fixed real-time beat raced the disk: on a slow arm64 runner the deploy record's write outlasted the five
 * beats in which its 5-second deadline passed, so the rollback wrote no record and the test failed.
 */
const stepClock = (done: () => boolean) => stepUntil(done, "1 second", 600)

const expected = { path: "ot-gateway.json", site: "s", building: "b", id: "main" }
const context = { cli: "ot-gateway", platform: "linux", timeout: "30 seconds" } as const

/** What the last upgrade, rollback or recovery wrote for the release it started, or undefined. */
const deployRecord = (directory: string) => {
  const file = join(directory, "config", DEPLOY_FILE)
  return existsSync(file)
    ? Schema.decodeUnknownSync(Schema.fromJsonString(DeployRecord))(readFileSync(file, "utf8"))
    : undefined
}

describe("compose.yaml's release", () => {
  it("is read and written in the image line, not the comment that explains it", () => {
    expect(composeTag(composeText)).toMatch(/^v\d+\.\d+\.\d+/)
    expect(composeImage(composeText)).toBe("ghcr.io/phocal-ai/ot-gateway")
    const moved = withComposeTag(composeText, "v9.9.9")
    expect(composeTag(moved)).toBe("v9.9.9")
    expect(moved.replace("v9.9.9", pinned)).toBe(composeText)
  })
})

/** compose.yaml's command line, trimmed. */
const command = (text: string) => /^\s*command:.*$/m.exec(text)?.[0].trim()

describe("compose.yaml's debug mode", () => {
  it("adds --debug and its hours to the command, and takes them out again", () => {
    expect(command(composeText)).toBe("command: [/etc/ot-gateway/ot-gateway.json]")
    expect(composeDebugHours(composeText, 8)).toBeUndefined()
    const debugged = withComposeDebug(composeText, 72) ?? ""
    expect(command(debugged)).toBe('command: [/etc/ot-gateway/ot-gateway.json, --debug, --debug-hours, "72"]')
    expect(composeDebugHours(debugged, 8)).toBe(72)
    // Only the command line changes; the comments that mention it stay.
    expect(debugged.replace(/^\s*command:.*$/m, "")).toBe(composeText.replace(/^\s*command:.*$/m, ""))
    expect(withComposeDebug(debugged, undefined)).toBe(composeText)
    expect(command(withComposeDebug(debugged, 4) ?? "")).toBe(
      'command: [/etc/ot-gateway/ot-gateway.json, --debug, --debug-hours, "4"]'
    )
  })

  it("reads and replaces the flags as a person wrote them", () => {
    const byHand = composeText.replace(
      "command: [/etc/ot-gateway/ot-gateway.json]",
      'command: ["/etc/ot-gateway/ot-gateway.json", "--debug", "--debug-hours=12", "--allow-commands"]'
    )
    expect(composeDebugHours(byHand, 8)).toBe(12)
    expect(command(withComposeDebug(byHand, undefined) ?? "")).toBe('command: ["/etc/ot-gateway/ot-gateway.json"]')
    const alone = composeText.replace("ot-gateway.json]", "ot-gateway.json, --debug]")
    expect(composeDebugHours(alone, 8)).toBe(8)
  })

  it("changes only the gateway's command, keeps a comment after it and commas inside quotes", () => {
    const withBroker = composeText.replace(
      "services:\n",
      'services:\n  broker:\n    image: eclipse-mosquitto\n    command: [mosquitto, -c, "/a,b.conf"]\n'
    )
    const debugged = withComposeDebug(withBroker, 8) ?? ""
    expect(debugged).toContain('command: [mosquitto, -c, "/a,b.conf"]')
    expect(command(debugged.slice(debugged.indexOf("  gateway:")))).toBe(
      'command: [/etc/ot-gateway/ot-gateway.json, --debug, --debug-hours, "8"]'
    )
    const commented = composeText.replace(
      "command: [/etc/ot-gateway/ot-gateway.json]",
      'command: ["/etc/ot-gateway/ot-gateway.json", "--name=a,b", --debug] # field test'
    )
    expect(composeDebugHours(commented, 8)).toBe(8)
    expect(command(withComposeDebug(commented, undefined) ?? "")).toBe(
      'command: ["/etc/ot-gateway/ot-gateway.json", "--name=a,b"] # field test'
    )
    const allowed = composeText.replace("ot-gateway.json]", "ot-gateway.json, --allow-commands]")
    expect(withComposeDebug(allowed, undefined)).toBe(composeText)
  })

  it("leaves a command over several lines alone", () => {
    const block = composeText.replace(
      "command: [/etc/ot-gateway/ot-gateway.json]",
      "command:\n      - /etc/ot-gateway/ot-gateway.json"
    )
    expect(withComposeDebug(block, 72)).toBeUndefined()
    expect(composeDebugHours(block, 8)).toBeUndefined()
  })
})

describe("observe", () => {
  it("is done when every point has a value", () => {
    expect(observe(snapshot(), expected, {})).toMatchObject({ _tag: "Flowing", points: 2 })
  })

  it("names another gateway on the port, and an older release still answering", () => {
    expect(observe(snapshot({ id: "other" }), expected, {})).toEqual({ _tag: "Other", found: "s/b gateway other" })
    expect(observe(snapshot(), expected, { version: "v0.16.0" })).toEqual({ _tag: "OldRelease", version: "v0.15.0" })
  })

  it("waits only for the points asked for", () => {
    const partial = snapshot({
      devices: [
        device({
          points: [
            { id: "power", name: "Power", writable: false, value: 1 },
            { id: "temp", name: "Temp", writable: false }
          ]
        })
      ]
    })
    expect(observe(partial, expected, {})).toMatchObject({ _tag: "Partial", withValue: 1, missing: ["room/temp"] })
    expect(observe(partial, expected, { required: new Set(["room/power"]) })).toMatchObject({ _tag: "Flowing" })
  })
})

const waitOptions = (fetchSnapshot: FetchSnapshot) => ({
  url: "http://127.0.0.1:8099",
  expected,
  timeout: Duration.seconds(30),
  fetchSnapshot,
  cli: "ot-gateway",
  logs: "docker compose logs --tail 50 gateway"
})

/** The code dockerFailure gives a failed command that said `stderr`. */
const failureCode = (stderr: string) => dockerFailure(failed(stderr), "compose-failed", "up failed", "docker ps").code

describe("waitForValues", () => {
  it.effect("asks again until values flow", () =>
    Effect.gen(function* () {
      const fiber = yield* waitForValues(waitOptions(scriptedStatus(["down", "down", snapshot()]))).pipe(
        Effect.forkChild
      )
      yield* TestClock.adjust("5 seconds")
      const values = yield* Fiber.join(fiber)
      expect(values).toEqual({ points: 2, ms: 2000, version: "v0.15.0" })
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("ends with the failing device, what to check and status as the next command", () =>
    Effect.gen(function* () {
      const failing = snapshot({
        devices: [
          device({
            id: "meter",
            protocol: "modbus-tcp",
            status: "failing",
            reason: "connection",
            lastError: "could not connect: connection refused by 10.0.0.5:502",
            points: [{ id: "kw", name: "kW", writable: false }]
          })
        ]
      })
      const fiber = yield* waitForValues(waitOptions(scriptedStatus([failing]))).pipe(Effect.flip, Effect.forkChild)
      yield* TestClock.adjust("31 seconds")
      const error = yield* Fiber.join(fiber)
      expect(error).toBeInstanceOf(DeployFailed)
      expect(error).toMatchObject({ code: "device-failing" })
      expect(error.message).toContain("meter: could not connect: connection refused by 10.0.0.5:502")
      expect(error.hint).toBeDefined()
      expect(error.next).toBe("ot-gateway status")
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("says the gateway never answered, with its log as the next command", () =>
    Effect.gen(function* () {
      const fiber = yield* waitForValues(waitOptions(scriptedStatus(["down"]))).pipe(Effect.flip, Effect.forkChild)
      yield* TestClock.adjust("31 seconds")
      const error = yield* Fiber.join(fiber)
      expect(error).toMatchObject({ code: "gateway-not-answering" })
      expect(error.next).toBe("docker compose logs --tail 50 gateway")
    }).pipe(Effect.provide(NodeServices.layer))
  )
})

/** Everything dockerFailure says of a failed command that said `stderr`. */
const said = (stderr: string) =>
  JSON.stringify(dockerFailure(failed(stderr), "compose-failed", "up failed", "docker ps"))

describe("dockerFailure", () => {
  it("keeps the line of the env file and a URL's login that Compose quotes out of its message", () => {
    expect(
      said('failed to read config/ot-gateway.env: line 3: unexpected character "!" in variable name "hunter2245!"')
    ).not.toContain("hunter2245")
    expect(said("Error response from daemon: Get https://u:hunter2245@registry.example/v2/: denied")).not.toContain(
      "hunter2245"
    )
  })

  it("tells Docker that refuses this user, Docker not running and Compose missing apart", () => {
    expect(
      failureCode(
        "permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock"
      )
    ).toBe("docker-permission")
    expect(
      failureCode("Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?")
    ).toBe("docker-not-running")
    expect(failureCode("docker: 'compose' is not a docker command.")).toBe("compose-missing")
    expect(failureCode("Error response from daemon: port is already allocated")).toBe("compose-failed")
  })
})

describe("lockAge", () => {
  const record: LockRecord = {
    pid: 1,
    host: "h",
    command: "upgrade",
    boot: "a",
    beat: 1_000,
    beatAt: 50_000,
    startedAt: 0
  }
  it("uses the monotonic clock under the same boot, and the wall clock across boots or kernels", () => {
    expect(lockAge(record, { boot: "a", monotonic: 4_000, wall: 0 })).toBe(3_000)
    expect(lockAge(record, { boot: "b", monotonic: 4_000, wall: 52_000 })).toBe(2_000)
  })
  it("uses the wall clock where either side has no boot id", () => {
    expect(lockAge({ ...record, boot: "" }, { boot: "a", monotonic: 0, wall: 53_000 })).toBe(3_000)
    expect(lockAge(record, { boot: "", monotonic: 0, wall: 47_000 })).toBe(3_000)
  })
})

describe("lockSignOfLife", () => {
  const record: LockRecord = { pid: 1, host: "h", command: "upgrade", boot: "a", beat: 0, beatAt: 0, startedAt: 0 }
  it("is the younger of the record's beat and the file's time", () => {
    const now = { boot: "a", monotonic: 40_000, wall: 40_000 }
    expect(lockSignOfLife(record, Option.none(), now)).toBe(40_000)
    expect(lockSignOfLife(record, Option.some(new Date(36_000)), now)).toBe(4_000)
    // A file time ahead of this clock (another machine's, or a clock stepped back) counts either way round.
    expect(lockSignOfLife(record, Option.some(new Date(43_000)), now)).toBe(3_000)
  })
})

describe("up", () => {
  it.effect("checks the config, writes compose.yaml, starts it and waits for values", () =>
    Effect.gen(function* () {
      const directory = folder({ compose: false })
      const docker = scriptedDocker()
      const report = yield* up(directory, {
        ...context,
        cwd: directory,
        recreate: false,
        fetchSnapshot: scriptedStatus([snapshot()])
      }).pipe(Effect.provide(docker.layer))
      expect(readFileSync(join(directory, "compose.yaml"), "utf8")).toBe(withComposeName(composeText, "ot-gateway-s-b"))
      expect(docker.calls).toEqual([`compose -f ${directory}/compose.yaml --project-directory ${directory} up -d`])
      expect(report).toMatchObject({
        ok: true,
        action: "up",
        composeWritten: true,
        image: `ghcr.io/phocal-ai/ot-gateway:${pinned}`,
        gateway: "s/b gateway main",
        url: "http://127.0.0.1:8099",
        values: { points: 2 },
        warnings: [],
        next: "ot-gateway status"
      })
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("puts back what an upgrade stopped halfway before a reboot had moved away from", () =>
    Effect.gen(function* () {
      const directory = folder({ compose: "v0.16.0" })
      // Written under another boot (and, where there is no boot id, long ago by the wall clock).
      writeLock(directory, { boot: "another-boot", beatAt: -10_000_000, from: "v0.15.0", to: "v0.16.0" })
      const docker = scriptedDocker()
      const report = yield* up(directory, { ...context, cwd: directory, recreate: false, wait: false }).pipe(
        Effect.provide(docker.layer)
      )
      expect(report).toMatchObject({ recovered: "v0.15.0", image: "ghcr.io/phocal-ai/ot-gateway:v0.15.0" })
      expect(composeTag(readFileSync(join(directory, "compose.yaml"), "utf8"))).toBe("v0.15.0")
      expect(existsSync(lockPath(directory))).toBe(false)
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("puts back a pinned release by its release, and records releases", () =>
    Effect.gen(function* () {
      const old = `v0.31.0@sha256:${"ef".repeat(32)}`
      const directory = folder({ compose: `v0.32.0@sha256:${"ab".repeat(32)}` })
      writeLock(directory, { boot: "another-boot", beatAt: -10_000_000, from: old, to: "v0.32.0" })
      const docker = scriptedDocker()
      const report = yield* up(directory, { ...context, cwd: directory, recreate: false, wait: false }).pipe(
        Effect.provide(docker.layer)
      )
      expect(report).toMatchObject({ recovered: "v0.31.0" })
      expect(composeTag(readFileSync(join(directory, "compose.yaml"), "utf8"))).toBe(old)
      expect(deployRecord(directory)).toMatchObject({ by: "recovery", from: "v0.32.0", to: "v0.31.0" })
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("only removes a lock a stopped command left when it had changed nothing", () =>
    Effect.gen(function* () {
      const directory = folder({ compose: "v0.15.0" })
      // Cut off as it was first written (a folder without hard links), long enough ago.
      writeFileSync(lockPath(directory), "")
      utimesSync(lockPath(directory), 0, 0)
      yield* TestClock.adjust("31 seconds")
      const docker = scriptedDocker()
      const report = yield* up(directory, { ...context, cwd: directory, recreate: false, wait: false }).pipe(
        Effect.provide(docker.layer)
      )
      expect(report).toMatchObject({ recovered: null })
      expect(docker.calls).toHaveLength(1)
      expect(existsSync(lockPath(directory))).toBe(false)
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("leaves a release set by hand since an upgrade was stopped", () =>
    Effect.gen(function* () {
      const directory = folder({ compose: "v0.17.0" })
      writeLock(directory, { boot: "another-boot", beatAt: -10_000_000, from: "v0.15.0", to: "v0.16.0" })
      const docker = scriptedDocker()
      const report = yield* up(directory, { ...context, cwd: directory, recreate: false, wait: false }).pipe(
        Effect.provide(docker.layer)
      )
      expect(report).toMatchObject({ recovered: null, image: "ghcr.io/phocal-ai/ot-gateway:v0.17.0" })
      expect(docker.calls).toHaveLength(1)
      expect(existsSync(lockPath(directory))).toBe(false)
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("restart recreates the container", () =>
    Effect.gen(function* () {
      const directory = folder()
      const docker = scriptedDocker()
      yield* up(directory, { ...context, cwd: directory, recreate: true, wait: false }).pipe(
        Effect.provide(docker.layer)
      )
      expect(docker.calls[0]).toMatch(/ up -d --force-recreate$/)
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("up --debug writes debug mode into compose.yaml, and up without it takes it out", () =>
    Effect.gen(function* () {
      const directory = folder()
      const docker = scriptedDocker()
      const options = { ...context, cwd: directory, recreate: false, wait: false }
      const on = yield* up(directory, { ...options, debugHours: 72 }).pipe(Effect.provide(docker.layer))
      const compose = () => readFileSync(join(directory, "compose.yaml"), "utf8")
      expect(on).toMatchObject({ debugHours: 72 })
      expect(composeDebugHours(compose(), 8)).toBe(72)
      // A restart after a config change on site keeps the test going; only up without --debug ends it.
      const kept = yield* up(directory, { ...options, recreate: true }).pipe(Effect.provide(docker.layer))
      expect(kept).toMatchObject({ debugHours: 72 })
      expect(composeDebugHours(compose(), 8)).toBe(72)
      const off = yield* up(directory, options).pipe(Effect.provide(docker.layer))
      expect(off).toMatchObject({ debugHours: null })
      expect(compose()).toBe(withComposeTag(composeText, pinned))
      expect(docker.calls).toHaveLength(3)
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("up --debug stops on a compose.yaml whose command it cannot change, and changes nothing", () =>
    Effect.gen(function* () {
      const directory = folder()
      const path = join(directory, "compose.yaml")
      const block = readFileSync(path, "utf8").replace(
        "command: [/etc/ot-gateway/ot-gateway.json]",
        "command:\n      - /etc/ot-gateway/ot-gateway.json"
      )
      writeFileSync(path, block)
      const docker = scriptedDocker()
      const error = yield* up(directory, {
        ...context,
        cwd: directory,
        recreate: false,
        wait: false,
        debugHours: 8
      }).pipe(Effect.provide(docker.layer), Effect.flip)
      expect(error).toMatchObject({ _tag: "DeployFailed", code: "compose-no-command" })
      expect(readFileSync(path, "utf8")).toBe(block)
      expect(docker.calls).toEqual([])
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("says a missing config before it refuses Docker Desktop, whose next command needs that config", () =>
    Effect.gen(function* () {
      const directory = folder()
      const docker = scriptedDocker()
      const missing = join(directory, "elsewhere", "ot-gateway.json")
      for (const platform of ["darwin", "win32", "linux"]) {
        const failure = yield* up(missing, { ...context, cwd: directory, recreate: false, platform }).pipe(
          Effect.provide(docker.layer),
          Effect.flip
        )
        expect(failure).toMatchObject({ _tag: "ConfigFileError", code: "no-config" })
      }
      // A config that is there but not valid is said first too.
      const broken = folder()
      writeFileSync(join(broken, "config", "ot-gateway.json"), "{ not json")
      const invalid = yield* up(broken, { ...context, cwd: broken, recreate: false, platform: "darwin" }).pipe(
        Effect.provide(docker.layer),
        Effect.flip
      )
      expect(invalid).toMatchObject({ _tag: "ConfigFileError", code: "invalid-config" })
      expect(docker.calls).toEqual([])
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("refuses on Docker Desktop unless forced, and a config compose.yaml does not run", () =>
    Effect.gen(function* () {
      const directory = folder()
      const docker = scriptedDocker()
      const desktop = yield* up(directory, { ...context, cwd: directory, recreate: false, platform: "darwin" }).pipe(
        Effect.provide(docker.layer),
        Effect.flip
      )
      expect(desktop).toMatchObject({
        code: "docker-desktop",
        next: `ot-gateway start ${directory}/config/ot-gateway.json`
      })
      const windows = yield* up(directory, { ...context, cwd: directory, recreate: false, platform: "win32" }).pipe(
        Effect.provide(docker.layer),
        Effect.flip
      )
      expect(windows).toMatchObject({
        code: "docker-desktop",
        next: `ot-gateway run ${directory}/config/ot-gateway.json`
      })
      const named = folder({ name: "site.json" })
      const misnamed = yield* up(join(named, "config", "site.json"), { ...context, cwd: named, recreate: false }).pipe(
        Effect.provide(docker.layer),
        Effect.flip
      )
      expect(misnamed).toMatchObject({ code: "compose-config-name" })
      // A folder from before config/: told to move its files down, since Compose mounts only config/.
      const older = folder({ compose: false })
      renameSync(join(older, "config", "ot-gateway.json"), join(older, "ot-gateway.json"))
      const moved = yield* up(older, { ...context, cwd: older, recreate: false }).pipe(
        Effect.provide(docker.layer),
        Effect.flip
      )
      expect(moved).toMatchObject({
        code: "compose-config-name",
        next: expect.stringContaining(
          "mv ot-gateway.json* config/ && { [ ! -e ot-gateway.env ] || mv ot-gateway.env config/; }"
        )
      })
      expect(docker.calls).toEqual([])
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("says why Compose failed", () =>
    Effect.gen(function* () {
      const directory = folder()
      const docker = scriptedDocker(() => failed("Cannot connect to the Docker daemon at unix:///var/run/docker.sock"))
      const error = yield* up(directory, { ...context, cwd: directory, recreate: false }).pipe(
        Effect.provide(docker.layer),
        Effect.flip
      )
      expect(error).toMatchObject({ code: "docker-not-running", next: "sudo systemctl enable --now docker" })
    }).pipe(Effect.provide(NodeServices.layer))
  )
})

describe("down", () => {
  it.effect("stops the folder's gateway, and says when the folder runs none", () =>
    Effect.gen(function* () {
      const directory = folder()
      const docker = scriptedDocker()
      const report = yield* down(directory, { cli: "ot-gateway", cwd: directory }).pipe(Effect.provide(docker.layer))
      expect(report).toEqual({
        ok: true,
        action: "down",
        compose: join(directory, "compose.yaml"),
        next: "ot-gateway up"
      })
      expect(docker.calls).toEqual([`compose -f ${directory}/compose.yaml --project-directory ${directory} down`])
      const empty = folder({ compose: false })
      const error = yield* down(empty, { cli: "ot-gateway", cwd: empty }).pipe(
        Effect.provide(docker.layer),
        Effect.flip
      )
      expect(error).toMatchObject({ code: "no-compose" })
    }).pipe(Effect.provide(NodeServices.layer))
  )
})

const upOnly = (directory: string) => ({ ...context, cwd: directory, recreate: false, wait: false })

describe("the folder's name in Docker", () => {
  interface Container {
    readonly id: string
    readonly project: string
    readonly folder: string
    readonly state?: string
    readonly oneOff?: boolean
  }
  /** A `docker` with these containers, where Compose takes `project` for the folder's. */
  const dockerWith = (project: string, containers: ReadonlyArray<Container>) =>
    scriptedDocker((args) =>
      args[0] === "ps"
        ? ok(
            containers
              .map((each) =>
                [
                  each.id,
                  each.project,
                  each.state ?? "running",
                  each.project,
                  "gateway",
                  each.oneOff === true ? "True" : "False",
                  each.folder
                ].join("\t")
              )
              .join("\n")
          )
        : isLookup(args)
          ? ok(
              containers
                .filter((each) => each.project === project)
                .map((each) => each.id)
                .join("\n")
            )
          : ok()
    )

  it.effect("stops up, restart, upgrade and down before they touch another folder's gateway", () =>
    Effect.gen(function* () {
      const directory = folder({ compose: "v0.15.0" })
      const before = readFileSync(join(directory, "compose.yaml"), "utf8")
      const docker = dockerWith("ot-gateway", [{ id: "a1", project: "ot-gateway", folder: "/srv/other" }])
      const refusals = yield* Effect.all([
        Effect.flip(up(directory, upOnly(directory))),
        Effect.flip(up(directory, { ...upOnly(directory), recreate: true })),
        Effect.flip(upgrade(directory, { ...context, cwd: directory, check: false, latest, envTag: undefined })),
        Effect.flip(down(directory, { cli: "ot-gateway", cwd: directory }))
      ]).pipe(Effect.provide(docker.layer))
      for (const refusal of refusals) {
        expect(refusal).toMatchObject({ code: "compose-name-taken", next: "ls -la /srv/other" })
      }
      expect(docker.calls).toEqual([])
      expect(readFileSync(join(directory, "compose.yaml"), "utf8")).toBe(before)
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("prints the command that gives the folder a name of its own", () =>
    Effect.gen(function* () {
      const directory = folder()
      const docker = dockerWith("ot-gateway", [{ id: "a1", project: "ot-gateway", folder: "/srv/other" }])
      const error = yield* up(directory, upOnly(directory)).pipe(Effect.provide(docker.layer), Effect.flip)
      const sed = /sed -i .*compose\.yaml/.exec(error._tag === "DeployFailed" ? (error.hint ?? "") : "")?.[0] ?? ""
      // GNU sed's -i, as on the Linux machines this runs on.
      if (process.platform === "linux") {
        execFileSync("sh", ["-c", sed])
        const text = readFileSync(join(directory, "compose.yaml"), "utf8")
        const name = /^name: (.*)$/m.exec(text)?.[1] ?? ""
        expect(name).toMatch(/^ot-gateway-deploy-[a-z0-9-]+$/)
        expect(/^ *container_name: (.*)$/m.exec(text)?.[1]).toBe(name)
      }
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("leaves an installed gateway its name, through a link to its folder too", () =>
    Effect.gen(function* () {
      const directory = folder()
      const link = `${directory}-link`
      symlinkSync(directory, link)
      directories.push(link)
      const docker = dockerWith("ot-gateway", [
        { id: "a1", project: "ot-gateway", folder: link },
        { id: "b2", project: "ot-gateway-s-c", folder: "/srv/other" }
      ])
      yield* up(directory, upOnly(directory)).pipe(Effect.provide(docker.layer))
      expect(docker.calls).toHaveLength(1)
      expect(readFileSync(join(directory, "compose.yaml"), "utf8")).toBe(composeText)
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("writes a compose.yaml moved aside again under the name its container has", () =>
    Effect.gen(function* () {
      const directory = folder({ compose: false })
      const docker = dockerWith("ot-gateway", [{ id: "a1", project: "ot-gateway", folder: directory, state: "exited" }])
      yield* up(directory, upOnly(directory)).pipe(Effect.provide(docker.layer))
      expect(readFileSync(join(directory, "compose.yaml"), "utf8")).toBe(composeText)
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("takes the name from a compose.yaml moved aside once the container is gone too", () =>
    Effect.gen(function* () {
      const directory = folder({ compose: false })
      writeFileSync(join(directory, "compose.yaml.old"), composeText)
      const docker = dockerWith("ot-gateway", [])
      yield* up(directory, upOnly(directory)).pipe(Effect.provide(docker.layer))
      expect(readFileSync(join(directory, "compose.yaml"), "utf8")).toBe(composeText)
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("lets the owner of a name go on beside another folder's test run in its project", () =>
    Effect.gen(function* () {
      const directory = folder()
      const docker = dockerWith("ot-gateway", [
        { id: "a1", project: "ot-gateway", folder: directory },
        { id: "b2", project: "ot-gateway", folder: "/srv/copy", oneOff: true }
      ])
      yield* down(directory, { cli: "ot-gateway", cwd: directory }).pipe(Effect.provide(docker.layer))
      yield* up(directory, upOnly(directory)).pipe(Effect.provide(docker.layer))
      expect(docker.calls).toHaveLength(2)
      // Without a gateway of its own here, up would share the test run's volume.
      const newcomer = dockerWith("ot-gateway", [
        { id: "b2", project: "ot-gateway", folder: "/srv/copy", oneOff: true }
      ])
      const error = yield* up(directory, upOnly(directory)).pipe(Effect.provide(newcomer.layer), Effect.flip)
      expect(error).toMatchObject({ code: "compose-name-taken" })
      expect(newcomer.calls).toEqual([])
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it("offers no name that a container, the wrapper or the setup guide has", () => {
    expect(freeName("/srv/Halle 2", [])).toBe("ot-gateway-halle-2")
    expect(freeName("/srv/ot-gateway-test", [])).toBe("ot-gateway-test-2")
    expect(freeName("/srv/b", ["ot-gateway-b", "ot-gateway-b-2"])).toBe("ot-gateway-b-3")
  })

  it("renames whatever container name the gateway has, and no other service's", () => {
    if (process.platform !== "linux") return
    const directory = folder()
    const path = join(directory, "compose.yaml")
    const text = [
      "services:",
      "  broker:",
      "    container_name: ot-gateway-broker",
      "  gateway:",
      '    container_name: "ot-gateway" # ours\r',
      ""
    ].join("\n")
    writeFileSync(path, text)
    execFileSync("sh", ["-c", renameCompose(path, text, "ot-gateway-b")])
    expect(readFileSync(path, "utf8")).toBe(
      "name: ot-gateway-b\nservices:\n  broker:\n    container_name: ot-gateway-broker\n  gateway:\n    container_name: ot-gateway-b\n"
    )
  })

  it("leaves another service's container name alone when the gateway has none", () => {
    const text = "services:\n  gateway:\n    image: x\n\n  sidecar:\n    container_name: side\n"
    expect(renameCompose("compose.yaml", text, "ot-gateway-b")).not.toContain("side")
  })

  it.effect("starts no second gateway beside the folder's own when compose.yaml's name was changed", () =>
    Effect.gen(function* () {
      const directory = folder()
      const container = { id: "a1", project: "old-name", folder: directory }
      const docker = dockerWith("ot-gateway", [container])
      const error = yield* up(directory, upOnly(directory)).pipe(Effect.provide(docker.layer), Effect.flip)
      expect(error).toMatchObject({ code: "compose-renamed" })
      expect(docker.calls).toEqual([])
      // A stopped one does not run beside it.
      const stopped = dockerWith("ot-gateway", [{ ...container, state: "exited" }])
      yield* up(directory, upOnly(directory)).pipe(Effect.provide(stopped.layer))
      expect(stopped.calls).toHaveLength(1)
    }).pipe(Effect.provide(NodeServices.layer))
  )
})

const latest = Effect.succeed({ tag: "v0.16.0", url: "https://example.test/v0.16.0" })
const upgradeOptions = (directory: string) => ({
  ...context,
  cwd: directory,
  check: false,
  latest,
  envTag: undefined
})

describe("upgrade", () => {
  it.effect("--check compares and changes nothing", () =>
    Effect.gen(function* () {
      const directory = folder({ compose: "v0.15.0" })
      const docker = scriptedDocker()
      const report = yield* upgrade(directory, { ...upgradeOptions(directory), check: true }).pipe(
        Effect.provide(docker.layer)
      )
      expect(report).toMatchObject({ action: "upgrade-check", current: "v0.15.0", latest: "v0.16.0", available: true })
      expect(docker.calls).toEqual([])
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("--check without a compose.yaml compares this CLI's own release and names how to update it", () =>
    Effect.gen(function* () {
      const directory = folder({ compose: false })
      const docker = scriptedDocker()
      const installed = { version: "0.15.0", update: "npm i -g ot-gateway@latest" }
      const report = yield* upgrade(directory, { ...upgradeOptions(directory), check: true, installed }).pipe(
        Effect.provide(docker.layer)
      )
      expect(report).toMatchObject({
        action: "upgrade-check",
        compose: null,
        current: "v0.15.0",
        latest: "v0.16.0",
        available: true,
        next: "npm i -g ot-gateway@latest"
      })
      const newest = yield* upgrade(directory, {
        ...upgradeOptions(directory),
        check: true,
        installed: { ...installed, version: "0.16.0" }
      }).pipe(Effect.provide(docker.layer))
      expect(newest).toMatchObject({ available: false, next: null })
      // A checkout has no release of its own, and an upgrade itself needs Compose.
      for (const options of [
        { check: true, installed: { ...installed, version: "dev" } },
        { check: false, installed }
      ]) {
        const error = yield* upgrade(directory, { ...upgradeOptions(directory), ...options }).pipe(
          Effect.provide(docker.layer),
          Effect.flip
        )
        expect(error).toMatchObject({ code: "no-compose" })
      }
      expect(docker.calls).toEqual([])
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect(
    "pulls, pins the digest, checks the config with that image, switches the tag and waits for its values",
    () =>
      Effect.gen(function* () {
        const directory = folder({ compose: "v0.30.0" })
        const digest = `sha256:${"ab".repeat(32)}`
        const docker = scriptedDocker((args) =>
          args.includes("{{json .RepoDigests}}")
            ? ok(
                JSON.stringify([
                  `other.example/ot-gateway@sha256:${"cd".repeat(32)}`,
                  `ghcr.io/phocal-ai/ot-gateway@${digest}`
                ])
              )
            : ok()
        )
        const report = yield* upgrade(directory, {
          ...upgradeOptions(directory),
          to: "v0.31.0",
          fetchSnapshot: scriptedStatus([snapshot(), snapshot({ version: "v0.31.0" })])
        }).pipe(Effect.provide(docker.layer))
        expect(report).toMatchObject({ action: "upgrade", from: "v0.30.0", to: "v0.31.0", upgraded: true })
        // The tag a registry could move later, and the image it named now.
        expect(composeTag(readFileSync(join(directory, "compose.yaml"), "utf8"))).toBe(`v0.31.0@${digest}`)
        expect(docker.calls).toEqual([
          "pull -q ghcr.io/phocal-ai/ot-gateway:v0.31.0",
          "image inspect --format {{json .RepoDigests}} ghcr.io/phocal-ai/ot-gateway:v0.31.0",
          `run --rm --network none -v ${directory}/config:/etc/ot-gateway:ro ghcr.io/phocal-ai/ot-gateway:v0.31.0@${digest} check /etc/ot-gateway/ot-gateway.json`,
          `compose -f ${directory}/compose.yaml --project-directory ${directory} up -d`
        ])
        // The new release tells it in its started event.
        expect(deployRecord(directory)).toMatchObject({ by: "upgrade", from: "v0.30.0", to: "v0.31.0" })
      }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect(
    "pins neither a moving tag nor a release whose CLI cannot read a pin, and reads a pinned tag by its release",
    () =>
      Effect.gen(function* () {
        const directory = folder({ compose: `v0.31.0@sha256:${"ef".repeat(32)}` })
        const docker = scriptedDocker((args) =>
          args.includes("{{json .RepoDigests}}")
            ? ok(JSON.stringify([`ghcr.io/phocal-ai/ot-gateway@sha256:${"ab".repeat(32)}`]))
            : ok()
        )
        const back = yield* upgrade(directory, {
          ...upgradeOptions(directory),
          to: "v0.30.0",
          fetchSnapshot: scriptedStatus([snapshot(), snapshot({ version: "v0.30.0" })])
        }).pipe(Effect.provide(docker.layer))
        expect(back).toMatchObject({ from: "v0.31.0", to: "v0.30.0", upgraded: true })
        expect(composeTag(readFileSync(join(directory, "compose.yaml"), "utf8"))).toBe("v0.30.0")
        const dev = yield* upgrade(directory, {
          ...upgradeOptions(directory),
          to: "dev",
          fetchSnapshot: scriptedStatus([snapshot(), snapshot({ version: "dev" })])
        }).pipe(Effect.provide(docker.layer))
        expect(dev).toMatchObject({ to: "dev", upgraded: true })
        expect(composeTag(readFileSync(join(directory, "compose.yaml"), "utf8"))).toBe("dev")
        expect(docker.calls.some((call) => call.includes("RepoDigests"))).toBe(false)
      }).pipe(Effect.provide(NodeServices.layer))
  )

  it("finds the digest of the image compose.yaml names, by Docker's short name too", () => {
    const digest = `sha256:${"12".repeat(32)}`
    expect(digestOf([`acme/gateway@${digest}`], "docker.io/acme/gateway")).toBe(digest)
    expect(digestOf([`node@${digest}`], "docker.io/library/node")).toBe(digest)
    expect(digestOf([`other/gateway@${digest}`], "acme/gateway")).toBeUndefined()
    expect(releaseOf(`v0.31.0@${digest}`)).toBe("v0.31.0")
  })

  it.effect("changes nothing when the new release does not take the config", () =>
    Effect.gen(function* () {
      const directory = folder({ compose: "v0.15.0" })
      const docker = scriptedDocker((args) =>
        args[0] === "run" ? failed('error: ot-gateway.json: unknown key "mqtt.url"') : ok()
      )
      const error = yield* upgrade(directory, {
        ...upgradeOptions(directory),
        fetchSnapshot: scriptedStatus([snapshot()])
      }).pipe(Effect.provide(docker.layer), Effect.flip)
      expect(error).toMatchObject({ code: "config-rejected" })
      expect(error.message).toContain('unknown key "mqtt.url"')
      expect(composeTag(readFileSync(join(directory, "compose.yaml"), "utf8"))).toBe("v0.15.0")
      expect(docker.calls.some((call) => call.includes(" up -d"))).toBe(false)
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("goes back to the old release when the new one brings no values", () =>
    Effect.gen(function* () {
      const directory = folder({ compose: "v0.15.0" })
      // The gateway's log as Effect's logger writes it: an entry's annotations take lines of their own.
      const log = [
        "[07:40:01.002] INFO (#1): ot-gateway started",
        "[07:40:02.113] ERROR (#14): broker unreachable {",
        "  url: 'mqtt://127.0.0.1:1883',",
        "  error: 'connect ECONNREFUSED'",
        "}",
        ""
      ].join("\n")
      const docker = dockerNotingStarts(directory, (args) => (args.includes("logs") ? ok(log) : ok()))
      // The old release has values, before and after; the new one never answers.
      const fetchSnapshot: FetchSnapshot = (url) =>
        Effect.suspend(() =>
          composeTag(readFileSync(join(directory, "compose.yaml"), "utf8")) === "v0.16.0"
            ? scriptedStatus(["down"])(url)
            : Effect.succeed(snapshot())
        )
      const fiber = yield* upgrade(directory, { ...upgradeOptions(directory), fetchSnapshot }).pipe(
        Effect.provide(docker.layer),
        Effect.flip,
        Effect.forkChild
      )
      const error = yield* driveClock(fiber)
      expect(error).toMatchObject({ code: "upgrade-rolled-back" })
      expect(error.message).toContain("v0.16.0 failed, so v0.15.0 runs again")
      expect(error.message).toContain(
        "Its log ended with: ERROR: broker unreachable { url: 'mqtt://127.0.0.1:1883', error: 'connect ECONNREFUSED' }"
      )
      expect(composeTag(readFileSync(join(directory, "compose.yaml"), "utf8"))).toBe("v0.15.0")
      expect(docker.calls.filter((call) => call.endsWith(" up -d"))).toHaveLength(2)
      // The rollback's start found the old release in compose.yaml already.
      expect(docker.started).toEqual(["v0.16.0", "v0.15.0"])
      expect(deployRecord(directory)).toMatchObject({ by: "rollback", from: "v0.16.0", to: "v0.15.0" })
      expect(deployRecord(directory)?.reason).toBeDefined()
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("refuses while OT_GATEWAY_TAG would win over compose.yaml", () =>
    Effect.gen(function* () {
      const directory = folder({ compose: "v0.15.0" })
      const error = yield* upgrade(directory, { ...upgradeOptions(directory), envTag: "v0.14.0" }).pipe(
        Effect.provide(scriptedDocker().layer),
        Effect.flip
      )
      expect(error).toMatchObject({ code: "tag-overridden" })
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("takes a release for newer than its release candidate", () =>
    Effect.gen(function* () {
      const directory = folder({ compose: "v0.16.0-rc.1" })
      const report = yield* upgrade(directory, { ...upgradeOptions(directory), check: true }).pipe(
        Effect.provide(scriptedDocker().layer)
      )
      expect(report).toMatchObject({ current: "v0.16.0-rc.1", latest: "v0.16.0", available: true })
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("goes back without waiting for values it never had, when the gateway did not answer before", () =>
    Effect.gen(function* () {
      const directory = folder({ compose: "v0.15.0" })
      const docker = scriptedDocker()
      // The old release answers only after the rollback, and with a device that has no values.
      let switched = false
      const fetchSnapshot: FetchSnapshot = (url) =>
        Effect.suspend(() => {
          const tag = composeTag(readFileSync(join(directory, "compose.yaml"), "utf8"))
          if (tag === "v0.16.0") switched = true
          return tag === "v0.16.0" || !switched
            ? scriptedStatus(["down"])(url)
            : Effect.succeed(snapshot({ devices: [device({ status: "failing", points: [] })] }))
        })
      const fiber = yield* upgrade(directory, { ...upgradeOptions(directory), fetchSnapshot }).pipe(
        Effect.provide(docker.layer),
        Effect.flip,
        Effect.forkChild
      )
      const error = yield* driveClock(fiber)
      expect(error).toMatchObject({ code: "upgrade-rolled-back" })
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("goes back even when the failed release's log cannot be read", () =>
    Effect.gen(function* () {
      const directory = folder({ compose: "v0.15.0" })
      const docker = scriptedDocker((args) =>
        args.includes("logs")
          ? new DeployFailed({ code: "docker-timeout", message: "docker compose logs did not finish within 30s" })
          : ok()
      )
      const fetchSnapshot: FetchSnapshot = (url) =>
        Effect.suspend(() =>
          composeTag(readFileSync(join(directory, "compose.yaml"), "utf8")) === "v0.16.0"
            ? scriptedStatus(["down"])(url)
            : Effect.succeed(snapshot())
        )
      const fiber = yield* upgrade(directory, { ...upgradeOptions(directory), fetchSnapshot }).pipe(
        Effect.provide(docker.layer),
        Effect.flip,
        Effect.forkChild
      )
      const error = yield* driveClock(fiber)
      expect(error).toMatchObject({ code: "upgrade-rolled-back" })
      expect(error.message).not.toContain("Its log ended with")
      expect(composeTag(readFileSync(join(directory, "compose.yaml"), "utf8"))).toBe("v0.15.0")
      expect(docker.calls.filter((call) => call.endsWith(" up -d"))).toHaveLength(2)
      expect(existsSync(lockPath(directory))).toBe(false)
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("puts the old release back when stopped (Ctrl-C) after the write, and lets go of the lock", () =>
    Effect.gen(function* () {
      const directory = folder({ compose: "v0.15.0" })
      const docker = dockerNotingStarts(directory)
      // The new release never answers, so the upgrade waits for it until it is stopped.
      const fetchSnapshot: FetchSnapshot = (url) =>
        Effect.suspend(() =>
          composeTag(readFileSync(join(directory, "compose.yaml"), "utf8")) === "v0.16.0"
            ? scriptedStatus(["down"])(url)
            : Effect.succeed(snapshot())
        )
      const fiber = yield* upgrade(directory, { ...upgradeOptions(directory), fetchSnapshot }).pipe(
        Effect.provide(docker.layer),
        Effect.forkChild
      )
      yield* stepClock(() => docker.calls.some((call) => call.endsWith(" up -d")))
      // While it waits, compose.yaml names the new release and the lock names the old one, to put back.
      expect(composeTag(readFileSync(join(directory, "compose.yaml"), "utf8"))).toBe("v0.16.0")
      expect(JSON.parse(readFileSync(lockPath(directory), "utf8"))).toMatchObject({
        command: "upgrade",
        from: "v0.15.0",
        to: "v0.16.0"
      })
      yield* Fiber.interrupt(fiber)
      expect(composeTag(readFileSync(join(directory, "compose.yaml"), "utf8"))).toBe("v0.15.0")
      expect(docker.calls.filter((call) => call.endsWith(" up -d"))).toHaveLength(2)
      // The Ctrl-C handler's start found the old release in compose.yaml already.
      expect(docker.started).toEqual(["v0.16.0", "v0.15.0"])
      expect(existsSync(lockPath(directory))).toBe(false)
      expect(deployRecord(directory)).toMatchObject({ by: "recovery", from: "v0.16.0", to: "v0.15.0" })
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("waits for an upgrade that is running, and changes nothing", () =>
    Effect.gen(function* () {
      const directory = folder({ compose: "v0.15.0" })
      writeLock(directory, { beat: 0, from: "v0.15.0", to: "v0.16.0" })
      const docker = scriptedDocker()
      const error = yield* upgrade(directory, upgradeOptions(directory)).pipe(Effect.provide(docker.layer), Effect.flip)
      expect(error).toMatchObject({ code: "upgrade-running" })
      expect(error.message).toContain("pid 4242 on other")
      expect(error.message).toContain("so upgrade stopped")
      const refused = yield* up(directory, { ...context, cwd: directory, recreate: false, wait: false }).pipe(
        Effect.provide(docker.layer),
        Effect.flip
      )
      expect(refused).toMatchObject({ code: "upgrade-running" })
      // A lock still being written (no hard links here) counts as live too, by its file's time.
      writeFileSync(lockPath(directory), "")
      utimesSync(lockPath(directory), 0, 0)
      const creating = yield* upgrade(directory, upgradeOptions(directory)).pipe(
        Effect.provide(docker.layer),
        Effect.flip
      )
      expect(creating).toMatchObject({ code: "upgrade-running" })
      expect(docker.calls).toEqual([])
      expect(composeTag(readFileSync(join(directory, "compose.yaml"), "utf8"))).toBe("v0.15.0")
      expect(existsSync(lockPath(directory))).toBe(true)
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("puts back what an upgrade killed halfway had moved away from, then upgrades", () =>
    Effect.gen(function* () {
      // Killed between the write and its values: compose.yaml names the new release, the lock the old one.
      const directory = folder({ compose: "v0.16.0-rc.1" })
      writeLock(directory, { beat: 0, from: "v0.15.0", to: "v0.16.0-rc.1" })
      // Its heartbeat stopped longer ago than a live one's can.
      yield* TestClock.adjust("31 seconds")
      const docker = scriptedDocker()
      const report = yield* upgrade(directory, {
        ...upgradeOptions(directory),
        fetchSnapshot: scriptedStatus([snapshot(), snapshot({ version: "v0.16.0" })])
      }).pipe(Effect.provide(docker.layer))
      expect(report).toMatchObject({ action: "upgrade", from: "v0.15.0", to: "v0.16.0", recovered: "v0.15.0" })
      expect(docker.calls.filter((call) => call.endsWith(" up -d"))).toHaveLength(2)
      // The recovery's record was written first; the upgrade after it wrote its own over it.
      expect(deployRecord(directory)).toMatchObject({ by: "upgrade", from: "v0.15.0", to: "v0.16.0" })
      expect(composeTag(readFileSync(join(directory, "compose.yaml"), "utf8"))).toBe("v0.16.0")
      expect(existsSync(lockPath(directory))).toBe(false)
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("finds what a command killed while it took a stale lock over had set aside", () =>
    Effect.gen(function* () {
      const directory = folder({ compose: "v0.16.0-rc.1" })
      // The lock of the upgrade that was stopped, under the name the takeover gives it; its own was never made.
      writeLock(directory, { beat: 0, from: "v0.15.0", to: "v0.16.0-rc.1" })
      const aside = `${lockPath(directory)}.aside-0123456789ab`
      renameSync(lockPath(directory), aside)
      const docker = dockerNotingStarts(directory)
      const report = yield* up(directory, { ...context, cwd: directory, recreate: false, wait: false }).pipe(
        Effect.provide(docker.layer)
      )
      expect(report).toMatchObject({ recovered: "v0.15.0" })
      expect(docker.started).toEqual(["v0.15.0", "v0.15.0"])
      expect(existsSync(aside)).toBe(false)
      expect(existsSync(lockPath(directory))).toBe(false)
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("still knows the release to put back when stopped (Ctrl-C) as it takes a stale lock over", () =>
    Effect.gen(function* () {
      const directory = folder({ compose: "v0.16.0-rc.1" })
      writeLock(directory, { beat: 0, from: "v0.15.0", to: "v0.16.0-rc.1" })
      utimesSync(lockPath(directory), 0, 0)
      yield* TestClock.adjust("31 seconds")
      const options = { ...context, cwd: directory, recreate: false, wait: false }
      const looking = yield* Deferred.make<void>()
      const held = Layer.effect(
        FileSystem.FileSystem,
        Effect.map(FileSystem.FileSystem, (fs) =>
          FileSystem.FileSystem.of({
            ...fs,
            readDirectory: () => Effect.andThen(Deferred.succeed(looking, undefined), Effect.never)
          })
        )
      ).pipe(Layer.provide(NodeServices.layer))
      const docker = dockerNotingStarts(directory)
      const stopped = yield* up(directory, options).pipe(
        Effect.provide(Layer.merge(docker.layer, held)),
        Effect.forkChild
      )
      yield* Deferred.await(looking)
      yield* Fiber.interrupt(stopped)
      expect(docker.started).toEqual([])
      const report = yield* up(directory, options).pipe(Effect.provide(docker.layer))
      expect(report).toMatchObject({ recovered: "v0.15.0" })
      expect(docker.started).toEqual(["v0.15.0", "v0.15.0"])
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("puts the release back at the next try when Docker did not run at the first, without a wait", () =>
    Effect.gen(function* () {
      const directory = folder({ compose: "v0.16.0-rc.1" })
      writeLock(directory, { beat: 0, from: "v0.15.0", to: "v0.16.0-rc.1" })
      utimesSync(lockPath(directory), 0, 0)
      yield* TestClock.adjust("31 seconds")
      const options = { ...context, cwd: directory, recreate: false, wait: false }
      const off = scriptedDocker((args) =>
        args.join(" ").endsWith(" up -d") ? failed("Cannot connect to the Docker daemon") : ok()
      )
      const error = yield* up(directory, options).pipe(Effect.provide(off.layer), Effect.flip)
      expect(error).toMatchObject({ code: "docker-not-running" })
      const docker = dockerNotingStarts(directory)
      const report = yield* up(directory, options).pipe(Effect.provide(docker.layer))
      expect(report).toMatchObject({ recovered: "v0.15.0" })
      expect(existsSync(lockPath(directory))).toBe(false)
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("leaves alone what a takeover by an earlier release left behind", () =>
    Effect.gen(function* () {
      const directory = folder({ compose: "v0.15.0" })
      writeLock(directory, { beat: 0, from: "v0.14.0", to: "v0.15.0" })
      renameSync(lockPath(directory), `${lockPath(directory)}.stale-4243-0`)
      const docker = dockerNotingStarts(directory)
      const report = yield* up(directory, { ...context, cwd: directory, recreate: false, wait: false }).pipe(
        Effect.provide(docker.layer)
      )
      expect(report).toMatchObject({ recovered: null })
      expect(docker.started).toEqual(["v0.15.0"])
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("has the release to put back on the disk before it changes anything", () =>
    Effect.gen(function* () {
      const directory = folder({ compose: "v0.15.0" })
      const docker = scriptedDocker()
      yield* upgrade(directory, {
        ...upgradeOptions(directory),
        fetchSnapshot: scriptedStatus([snapshot(), snapshot({ version: "v0.16.0" })])
      }).pipe(Effect.provide(docker.layer))
      const files = disk.synced.map((path) => basename(path).replace(/\.[0-9a-f]{12}\.tmp$/, ""))
      // The lock as it is made, then with its tags, then compose.yaml.
      expect(files).toEqual([upgradeLockName, upgradeLockName, "compose.yaml"])
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("does nothing when the folder runs the newest release", () =>
    Effect.gen(function* () {
      const directory = folder({ compose: "v0.16.0" })
      const docker = scriptedDocker()
      const report = yield* upgrade(directory, upgradeOptions(directory)).pipe(Effect.provide(docker.layer))
      expect(report).toMatchObject({ upgraded: false, from: "v0.16.0", to: "v0.16.0" })
      expect(docker.calls).toEqual([])
    }).pipe(Effect.provide(NodeServices.layer))
  )
})

/** Says each time a file's time is set, on the real file system. */
const touches = (state: { touched: Deferred.Deferred<void> }) =>
  Layer.effect(
    FileSystem.FileSystem,
    Effect.map(FileSystem.FileSystem, (fs) =>
      FileSystem.FileSystem.of({
        ...fs,
        utimes: (path, atime, mtime) =>
          fs.utimes(path, atime, mtime).pipe(Effect.tap(() => Deferred.succeed(state.touched, undefined)))
      })
    )
  ).pipe(Layer.provide(NodeServices.layer))

describe("upgrade lock on a full disk", () => {
  const BEAT = Duration.seconds(5)
  it.effect("keeps a live holder's lock from going stale while its record cannot be written", () =>
    Effect.gen(function* () {
      const directory = folder({ compose: "v0.15.0" })
      const state = { touched: yield* Deferred.make<void>() }
      const scope = yield* Scope.make()
      yield* acquireUpgradeLock(directory, { command: "upgrade", cli: "ot-gateway" }).pipe(
        Scope.provide(scope),
        Effect.provide(touches(state))
      )
      // The disk fills: no beat's record lands, only the file's time, for longer than a lock takes to go stale.
      disk.fullAfter = 0
      for (let beat = 1; beat <= 8; beat++) {
        yield* TestClock.adjust(BEAT)
        yield* Deferred.await(state.touched)
        state.touched = yield* Deferred.make<void>()
        expect(statSync(lockPath(directory)).mtimeMs).toBe(beat * 5_000)
      }
      disk.fullAfter = Number.POSITIVE_INFINITY
      // 40 s since the record last beat, 0 s since the file's time.
      expect(JSON.parse(readFileSync(lockPath(directory), "utf8"))).toMatchObject({ beat: 0, beatAt: 0 })
      const error = yield* upgrade(directory, upgradeOptions(directory)).pipe(
        Effect.provide(scriptedDocker().layer),
        Effect.flip
      )
      expect(error).toMatchObject({ code: "upgrade-running" })
      expect(error.message).toContain("last sign of life 0 s ago")
      yield* Scope.close(scope, Exit.void)
      expect(existsSync(lockPath(directory))).toBe(false)
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("leaves a stopped upgrade's lock in place when it cannot write its own", () =>
    Effect.gen(function* () {
      const directory = folder({ compose: "v0.16.0-rc.1" })
      writeLock(directory, { beat: 0, from: "v0.15.0", to: "v0.16.0-rc.1" })
      utimesSync(lockPath(directory), 0, 0)
      yield* TestClock.adjust("31 seconds")
      // The disk fills between the first attempt to create a lock and the takeover's.
      disk.fullAfter = 1
      const docker = scriptedDocker()
      const error = yield* upgrade(directory, upgradeOptions(directory)).pipe(Effect.provide(docker.layer), Effect.flip)
      disk.fullAfter = Number.POSITIVE_INFINITY
      expect(error).toMatchObject({ code: "upgrade-lock-failed" })
      expect(docker.calls).toEqual([])
      // What it recorded is still there to put back, once there is space again.
      expect(JSON.parse(readFileSync(lockPath(directory), "utf8"))).toMatchObject({ from: "v0.15.0" })
      const report = yield* upgrade(directory, {
        ...upgradeOptions(directory),
        fetchSnapshot: scriptedStatus([snapshot(), snapshot({ version: "v0.16.0" })])
      }).pipe(Effect.provide(docker.layer))
      expect(report).toMatchObject({ action: "upgrade", recovered: "v0.15.0" })
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("keeps the lock when compose.yaml could not be written back, so the next command does", () =>
    Effect.gen(function* () {
      const directory = folder({ compose: "v0.15.0" })
      // Full once compose.yaml names the new release, which then brings nothing.
      const docker = dockerNotingStarts(directory, (args) => {
        if (args.join(" ").endsWith(" up -d")) disk.fullAfter = 0
        return ok()
      })
      const fiber = yield* upgrade(directory, {
        ...upgradeOptions(directory),
        fetchSnapshot: scriptedStatus([snapshot(), "down"])
      }).pipe(Effect.provide(docker.layer), Effect.flip, Effect.forkChild)
      const error = yield* driveClock(fiber)
      expect(error).toMatchObject({ code: "rollback-failed" })
      expect(composeTag(readFileSync(join(directory, "compose.yaml"), "utf8"))).toBe("v0.16.0")
      expect(JSON.parse(readFileSync(lockPath(directory), "utf8"))).toMatchObject({ from: "v0.15.0", to: "v0.16.0" })
      // Space again: up does not start the release that failed, it puts the old one back.
      disk.fullAfter = Number.POSITIVE_INFINITY
      utimesSync(lockPath(directory), 0, 0)
      yield* TestClock.adjust("31 seconds")
      const again = dockerNotingStarts(directory)
      const report = yield* up(directory, { ...context, cwd: directory, recreate: false, wait: false }).pipe(
        Effect.provide(again.layer)
      )
      expect(report).toMatchObject({ recovered: "v0.15.0" })
      expect(again.started).toEqual(["v0.15.0", "v0.15.0"])
      expect(existsSync(lockPath(directory))).toBe(false)
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("takes a lock over only once its file's time is old too", () =>
    Effect.gen(function* () {
      const directory = folder({ compose: "v0.15.0" })
      // The record stopped beating at 0; its file was touched at 20 s.
      writeLock(directory, { beat: 0, from: "v0.15.0", to: "v0.16.0" })
      utimesSync(lockPath(directory), 20, 20)
      yield* TestClock.adjust("35 seconds")
      const docker = scriptedDocker()
      const refused = yield* upgrade(directory, upgradeOptions(directory)).pipe(
        Effect.provide(docker.layer),
        Effect.flip
      )
      expect(refused).toMatchObject({ code: "upgrade-running" })
      expect(docker.calls).toEqual([])
      // 31 s after the file's last time, its holder is gone: the next upgrade recovers and goes on.
      yield* TestClock.adjust("16 seconds")
      const report = yield* upgrade(directory, {
        ...upgradeOptions(directory),
        fetchSnapshot: scriptedStatus([snapshot(), snapshot({ version: "v0.16.0" })])
      }).pipe(Effect.provide(docker.layer))
      expect(report).toMatchObject({ action: "upgrade", recovered: "v0.15.0" })
    }).pipe(Effect.provide(NodeServices.layer))
  )
})
