/**
 * `ot-gateway start` and `ot-gateway stop`: the gateway of a folder as a background process on this machine,
 * for where Docker Compose is not the way (macOS and Windows, whose Docker Desktop reaches no device on the LAN).
 *
 *   start          checks the config, starts `ot-gateway run <config>` in a process of its own that outlives the
 *                  command, writes its pid next to the config (`.ot-gateway.pid` for ot-gateway.json, `.<name>.pid`
 *                  for another), then waits until every point
 *                  has a value, as `up` does
 *   restart        (`restartBackground`, what `ot-gateway restart` does on macOS and for a folder whose gateway
 *                  `start` runs) checks the config, stops that process and starts it again, so a changed config
 *                  takes one command
 *   stop           stops the process the pid file names, after checking that it is still this gateway (a pid can
 *                  be reused after a reboot; one `ps` cannot confirm is left alone), and removes the file
 *
 * It is not a service: it does not come back after a crash or a reboot. That is what `up` (Docker Compose) and the
 * systemd unit are for on Linux; the report says so. The log is in the gateway's memory (`ot-gateway logs`), since
 * a detached process has no terminal; a gateway that exits during the wait is reported with `run` in the
 * foreground as the next command, which prints why.
 *
 * Every failure is a `DeployFailed` with `code`, `hint` and `next`, as `up` reports them.
 */
import { type GatewayConfig, monotonicMillis } from "@ot-gateway/core"
import { Console, Context, Duration, Effect, FileSystem, Layer, Option, Schema, type Scope, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { readFileSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
import { DeployFailed, deployPaths, type FetchSnapshot, liveSnapshot, valuesFlowLine, waitForValues } from "./Deploy.ts"
import { plural } from "./Words.ts"
import { defaultConfigIn, folderConfigName } from "./Folder.ts"
import { gatewayName, statusUrlOf } from "./GatewayTarget.ts"
import { loadConfig } from "./LoadConfig.ts"
import { shellArgument } from "./Output.ts"
import { writeAtomically } from "./TempFile.ts"

/** The file next to the folder's ot-gateway.json that names its background gateway's process. */
export const PID_FILE = ".ot-gateway.pid"

/** The pid file of the config at `config`: one per config, so two configs in a folder never share one. */
export const pidFileOf = (config: string) => {
  const name = basename(config)
  return join(dirname(resolve(config)), name === folderConfigName ? PID_FILE : `.${name}.pid`)
}

/** What `.ot-gateway.pid` holds: the process, the config it runs, and when it started (wall time, for people). */
export const PidRecord = Schema.Struct({
  pid: Schema.Int.check(Schema.isGreaterThan(0)),
  config: Schema.String,
  started: Schema.Number
})
export type PidRecord = typeof PidRecord.Type

const PidRecordJson = Schema.fromJsonString(PidRecord)

/** A started background process: its pid, and its exit code once it has exited (while this command runs). */
export interface Launched {
  readonly pid: number
  readonly exited: Effect.Effect<number>
}

/** Starting, finding and stopping a process of this machine; tests script it. */
export class Processes extends Context.Service<
  Processes,
  {
    /**
     * Starts `ot-gateway run <config>` in `cwd` with `flags` after it (`--debug`), detached, in the caller's scope
     * (closing it leaves it running).
     */
    readonly launch: (
      config: string,
      cwd: string,
      flags?: ReadonlyArray<string>
    ) => Effect.Effect<Launched, DeployFailed, Scope.Scope>
    /** Whether a process with `pid` exists. */
    readonly alive: (pid: number) => Effect.Effect<boolean>
    /** The process's command line, when it can be read. */
    readonly commandLine: (pid: number) => Effect.Effect<Option.Option<string>>
    /** Whether the process runs in a container of this machine: `start` never made it. */
    readonly inContainer: (pid: number) => Effect.Effect<boolean>
    /** Sends `signal` to the process and its group. */
    readonly signal: (pid: number, signal: "SIGTERM" | "SIGKILL") => Effect.Effect<void>
  }
>()("@ot-gateway/gateway/Processes") {}

const collect = (stream: Stream.Stream<Uint8Array, unknown>) =>
  Stream.mkString(Stream.decodeText(stream)).pipe(Effect.orElseSucceed(() => ""))

/** Whether a process with `pid` exists (signal 0 asks without sending one). */
const processAlive = (pid: number) =>
  Effect.sync(() => {
    try {
      process.kill(pid, 0)
      return true
    } catch (error) {
      // EPERM: it exists, under another user.
      return error instanceof Error && "code" in error && error.code === "EPERM"
    }
  })

/**
 * Whether `pid` runs in a process namespace below this one, as a container's does (Linux: `NSpid` in its status then
 * has a pid for each). Elsewhere, and for one that cannot be read, no.
 */
const processInContainer = (pid: number) =>
  Effect.sync(() => {
    try {
      const pids = /^NSpid:(.*)$/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1]
      return (pids?.trim().split(/\s+/).length ?? 1) > 1
    } catch {
      return false
    }
  })

/** `name` to the process's group, which the detached gateway leads, else to the process alone. */
const sendSignal = (pid: number, name: "SIGTERM" | "SIGKILL") =>
  Effect.sync(() => {
    try {
      // The group first: the detached gateway leads its own.
      process.kill(-pid, name)
    } catch {
      try {
        process.kill(pid, name)
      } catch {
        // Gone already: what stop wants.
      }
    }
  })

/**
 * This machine's processes. The gateway is started as this CLI was (`node` with its flags and script), so a checkout,
 * the npm package and the bundle each start their own. Only signalling goes through `process.kill`, which Effect's
 * process module does not offer for a process it did not start.
 */
export const processesLayer = Layer.effect(
  Processes,
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const script = process.argv[1] ?? ""
    const launch = (config: string, cwd: string, flags: ReadonlyArray<string> = []) =>
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make(process.execPath, [...process.execArgv, script, "run", config, "--verbose", ...flags], {
            cwd,
            detached: true,
            stdin: "ignore",
            stdout: "ignore",
            stderr: "ignore"
          })
        )
        // Unreferenced, the scope's end leaves it running and this command can exit.
        yield* Effect.asVoid(handle.unref)
        return {
          pid: Number(handle.pid),
          exited: handle.exitCode.pipe(
            Effect.map(Number),
            Effect.orElseSucceed(() => -1)
          )
        } satisfies Launched
      }).pipe(
        Effect.mapError(
          (error) =>
            new DeployFailed({
              code: "background-failed",
              message: `the gateway could not be started in the background: ${error.message}`,
              next: `ot-gateway run ${shellArgument(config)}`
            })
        )
      )
    const commandLine = (pid: number) =>
      Effect.scoped(
        Effect.gen(function* () {
          const handle = yield* spawner.spawn(ChildProcess.make("ps", ["-o", "command=", "-p", String(pid)]))
          const [text, code] = yield* Effect.all([collect(handle.stdout), handle.exitCode], {
            concurrency: "unbounded"
          })
          return Number(code) === 0 && text.trim() !== "" ? Option.some(text.trim()) : Option.none<string>()
        })
      ).pipe(
        Effect.timeoutOption("5 seconds"),
        Effect.map(Option.flatten),
        Effect.orElseSucceed(() => Option.none<string>())
      )
    return Processes.of({
      launch,
      alive: processAlive,
      commandLine,
      inContainer: processInContainer,
      signal: sendSignal
    })
  })
)

/** The pid file's record for `config`, when there is a readable one written for that config. */
const readPid = Effect.fn("readPid")(function* (config: string) {
  const fs = yield* FileSystem.FileSystem
  const text = yield* fs.readFileString(pidFileOf(config)).pipe(Effect.option)
  if (Option.isNone(text)) return Option.none<PidRecord>()
  const record = yield* Schema.decodeUnknownEffect(PidRecordJson)(text.value).pipe(Effect.option)
  return Option.filter(record, (each) => each.config === resolve(config))
})

/** Whether `line` is `ot-gateway run` of `config`: the pid still names the gateway it was written for. */
export const isGatewayOf = (line: string, config: string) => / run /.test(` ${line} `) && line.includes(config)

/**
 * What the record's pid is now: `gone`, still the gateway of its config (`gateway`), another program (`other`: a
 * reboot reuses pids), a gateway in a container (`container`: the pid file is in a folder the container may write, and `start`
 * makes none there), or alive but not known (`unknown`: `ps` did not answer). Only `gateway` is ever signalled.
 */
const pidState = Effect.fn("pidState")(function* (record: PidRecord) {
  const processes = yield* Processes
  if (!(yield* processes.alive(record.pid))) return "gone" as const
  const line = yield* processes.commandLine(record.pid)
  if (Option.isNone(line)) return "unknown" as const
  if (!isGatewayOf(line.value, record.config)) return "other" as const
  return (yield* processes.inContainer(record.pid)) ? ("container" as const) : ("gateway" as const)
})

/** How long stop waits for the gateway to close its connections (the broker's offline message) before SIGKILL. */
const STOP_GRACE = 10_000

/** SIGTERM to `pid`, and SIGKILL when it has not exited after `STOP_GRACE`. */
const terminate = Effect.fn("terminate")(function* (pid: number) {
  const processes = yield* Processes
  yield* processes.signal(pid, "SIGTERM")
  const started = yield* monotonicMillis
  while ((yield* processes.alive(pid)) && (yield* monotonicMillis) - started < STOP_GRACE) {
    yield* Effect.sleep("200 millis")
  }
  if (yield* processes.alive(pid)) yield* processes.signal(pid, "SIGKILL")
})

export interface BackgroundOptions {
  /** `process.platform`: Windows has no detached process that outlives its console here. */
  readonly platform: string
  /** How the user runs the CLI (`ot-gateway`, `npx ot-gateway`), for `next`. */
  readonly cli: string
  /** The working directory, for how commands in `next` name the config. */
  readonly cwd: string
  readonly timeout: Duration.Input
  /** Wait for values (default true). */
  readonly wait?: boolean | undefined
  readonly fetchSnapshot?: FetchSnapshot | undefined
  /** `run --debug` for a field test: for how many hours (`--debug-hours`). Commands stay refused. */
  readonly debugHours?: number | undefined
}

export interface StartReport {
  readonly ok: true
  readonly action: "start"
  readonly config: string
  readonly pid: number
  readonly pidFile: string
  readonly gateway: string
  readonly url: string | null
  readonly values: { readonly points: number; readonly ms: number } | null
  /** Started with `--debug`: for how many hours, and the folder its recordings go to. */
  readonly debug: { readonly hours: number; readonly recordings: string } | null
  readonly warnings: ReadonlyArray<string>
  readonly next: string
}

/** How a command names the config: nothing in its folder when it is ot-gateway.json, else its path. */
const configArgument = (config: string, cwd: string) =>
  resolve(cwd, config) === resolve(cwd, defaultConfigIn(cwd)) ? "" : ` ${shellArgument(config)}`

const notAService =
  "It runs until stop, a crash or a reboot: on a machine that must keep it running, use up (Docker Compose) on Linux"

/** `start`: the gateway of `target` in the background, until every point has a value. */
export const startBackground = Effect.fn("startBackground")(function* (target: string, options: BackgroundOptions) {
  const paths = yield* deployPaths(target)
  const argument = configArgument(paths.config, options.cwd)
  if (options.platform === "win32") {
    return yield* new DeployFailed({
      code: "background-unsupported",
      message: "start is not available on Windows",
      hint: "Run the gateway in a terminal of its own, or under Docker on a Linux machine",
      next: `${options.cli} run${argument}`
    })
  }
  const config: GatewayConfig = yield* loadConfig(paths.config)
  const fs = yield* FileSystem.FileSystem
  const processes = yield* Processes
  const before = yield* readPid(paths.config)
  // One that cannot be told apart from another program counts as running: starting a second is worse.
  const state = Option.isNone(before) ? "gone" : yield* pidState(before.value)
  if (Option.isSome(before) && (state === "gateway" || state === "unknown")) {
    return yield* new DeployFailed({
      code: "already-running",
      message: `the gateway of ${paths.config} runs in the background already (pid ${before.value.pid})`,
      hint: "Stop it first to start it again, for a changed config",
      next: `${options.cli} stop${argument}`
    })
  }
  const absolute = resolve(paths.config)
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const debugFlags = options.debugHours === undefined ? [] : ["--debug", `--debug-hours=${options.debugHours}`]
      const launched = yield* processes.launch(absolute, paths.folder, debugFlags)
      const record: PidRecord = { pid: launched.pid, config: absolute, started: Date.now() }
      // Through a new file renamed over it: a link planted at the pid file's name (config/ is the container's too)
      // is replaced, never written through.
      yield* writeAtomically(pidFileOf(paths.config), `${JSON.stringify(record)}\n`, 0o600)
      yield* Console.log(`✓ started ${gatewayName(config)} in the background (pid ${launched.pid})`)
      const url = config.status === undefined ? null : statusUrlOf(config.status)
      const warnings = [
        notAService,
        ...(options.debugHours === undefined
          ? []
          : [
              `Debug mode for ${plural(options.debugHours, "hour")}: every BACnet request traced and recorded to debug/ next to the config, commands refused; restart starts it without debug mode`
            ]),
        ...(config.status === undefined
          ? [`${paths.config} has no status block, so whether values flow is not checked: add "status": {} to it`]
          : [])
      ]
      const report = (values: StartReport["values"]): StartReport => ({
        ok: true,
        action: "start",
        config: paths.config,
        pid: launched.pid,
        pidFile: pidFileOf(paths.config),
        gateway: gatewayName(config),
        url,
        values,
        debug:
          options.debugHours === undefined
            ? null
            : { hours: options.debugHours, recordings: join(dirname(absolute), "debug") },
        warnings,
        next:
          options.debugHours === undefined
            ? `${options.cli} status${argument}`
            : `${options.cli} debug analyze${argument === "" ? "" : ` --config${argument}`}`
      })
      if (options.wait === false || config.status === undefined) return report(null)
      const port = config.status.port
      const seconds = Math.round(Duration.toSeconds(Duration.fromInputUnsafe(options.timeout)))
      yield* Console.log(`… waiting for every point to have a value (up to ${seconds} s)`)
      const exited = launched.exited.pipe(
        Effect.flatMap((code) =>
          Effect.fail(
            new DeployFailed({
              code: "gateway-exited",
              message: `the gateway exited with code ${code} before every point had a value`,
              hint: "Run it in the foreground once: it prints why it stopped",
              next: `${options.cli} run${argument}${debugFlags.length === 0 ? "" : ` --debug --debug-hours ${options.debugHours}`}`
            })
          )
        )
      )
      const values = yield* Effect.raceFirst(
        waitForValues({
          url: statusUrlOf(config.status),
          expected: { path: paths.config, site: config.site, building: config.building, id: config.id },
          timeout: options.timeout,
          fetchSnapshot: options.fetchSnapshot ?? liveSnapshot,
          cli: options.cli,
          logs: `${options.cli} logs${argument} --level warn`
        }),
        exited
      ).pipe(
        Effect.catchTag("DeployFailed", (failure) =>
          Effect.gen(function* () {
            // Without its status page this gateway cannot be watched or told apart: stop it, and say why.
            if (failure.code !== "wrong-gateway" && failure.code !== "gateway-not-answering") return yield* failure
            yield* terminate(launched.pid)
            yield* fs.remove(pidFileOf(paths.config)).pipe(Effect.ignore)
            return yield* new DeployFailed({
              code: failure.code,
              message: `${failure.message}; stopped it again`,
              hint:
                failure.code === "wrong-gateway"
                  ? `Another gateway has the status port ${port}: stop it, or give this config another port (config set status.port ${port + 1})`
                  : "Run it in the foreground once: it prints why it does not answer",
              next:
                failure.code === "wrong-gateway"
                  ? `lsof -nP -iTCP:${port} -sTCP:LISTEN`
                  : `${options.cli} run${argument}`
            })
          })
        ),
        // A gateway that exited leaves no pid file behind; one that runs without values keeps it, for stop.
        Effect.onError(() =>
          Effect.flatMap(processes.alive(launched.pid), (alive) =>
            alive ? Effect.void : fs.remove(pidFileOf(paths.config)).pipe(Effect.ignore)
          )
        )
      )
      yield* Console.log(valuesFlowLine(values))
      return report({ points: values.points, ms: values.ms })
    })
  )
})

export interface StopReport {
  readonly ok: true
  readonly action: "stop"
  readonly config: string
  /** Whether a background gateway was running and is stopped now. */
  readonly stopped: boolean
  readonly pid: number | null
  readonly next: string
}

/** `stop`: the background gateway of `target` stops; nothing to do when none runs. */
export const stopBackground = Effect.fn("stopBackground")(function* (
  target: string,
  options: Pick<BackgroundOptions, "cli" | "cwd"> & {
    /** Say nothing when none runs: restart starts one next, so "start starts one" would mislead. */
    readonly quietWhenNone?: boolean
  }
) {
  const paths = yield* deployPaths(target)
  const argument = configArgument(paths.config, options.cwd)
  const fs = yield* FileSystem.FileSystem
  const processes = yield* Processes
  const record = yield* readPid(paths.config)
  const report = (stopped: boolean, pid: number | null): StopReport => ({
    ok: true,
    action: "stop",
    config: paths.config,
    stopped,
    pid,
    next: `${options.cli} start${argument}`
  })
  if (Option.isNone(record) || !(yield* processes.alive(record.value.pid))) {
    yield* fs.remove(pidFileOf(paths.config)).pipe(Effect.ignore)
    if (options.quietWhenNone !== true) {
      yield* Console.log(`no gateway of ${paths.config} runs in the background (ot-gateway start starts one)`)
    }
    return report(false, null)
  }
  const { pid } = record.value
  const state = yield* pidState(record.value)
  if (state === "unknown") {
    return yield* new DeployFailed({
      code: "pid-unconfirmed",
      message: `pid ${pid} is alive, but whether it is still the gateway of ${paths.config} could not be read (ps did not answer), so it was left alone`,
      hint: "Check what the pid runs, and stop it yourself if it is the gateway",
      next: `ps -o command= -p ${pid}`
    })
  }
  if (state === "container") {
    return yield* new DeployFailed({
      code: "pid-unconfirmed",
      message: `pid ${pid} runs in a container, so start did not make it, and it was left alone: whether a gateway of ${paths.config} runs there is Docker Compose's to say`,
      hint: "Under Docker Compose, down stops the gateway",
      next: `${options.cli} down${argument}`
    })
  }
  if (state !== "gateway") {
    yield* fs.remove(pidFileOf(paths.config)).pipe(Effect.ignore)
    yield* Console.log(`pid ${pid} is no longer the gateway of ${paths.config} (a reboot reuses pids); left it alone`)
    return report(false, null)
  }
  yield* terminate(pid)
  yield* fs.remove(pidFileOf(paths.config)).pipe(Effect.ignore)
  yield* Console.log(`✓ stopped the gateway of ${paths.config} (pid ${pid})`)
  return report(true, pid)
})

/** Whether `start` runs the gateway of `target` in the background now: its pid file names a live process that is, or may be, this gateway. */
export const backgroundRuns = Effect.fn("backgroundRuns")(function* (target: string) {
  const paths = yield* deployPaths(target)
  const record = yield* readPid(paths.config)
  if (Option.isNone(record)) return false
  // One that cannot be told apart from another program counts as running, as start and stop take it: restarting
  // it as a container next to it would be worse, and stop then says the pid could not be confirmed.
  const state = yield* pidState(record.value)
  return state === "gateway" || state === "unknown"
})

export interface RestartReport extends Omit<StartReport, "action"> {
  readonly action: "restart"
  /** Whether a background gateway was running and was stopped first. */
  readonly stopped: boolean
}

/**
 * `restart` for a background gateway: stop it and start it again, so it reads the config and ot-gateway.env again.
 * The config is checked first: a config that does not load leaves the running gateway alone. None running: it
 * is started, as `restart` under Compose starts a stopped one.
 */
export const restartBackground = Effect.fn("restartBackground")(function* (target: string, options: BackgroundOptions) {
  const paths = yield* deployPaths(target)
  yield* loadConfig(paths.config)
  const stopped = yield* stopBackground(target, { ...options, quietWhenNone: true })
  const started = yield* startBackground(target, options)
  const report: RestartReport = { ...started, action: "restart", stopped: stopped.stopped }
  return report
})
