/**
 * The CLI for scripts and agents: with --json, stdout is one JSON document and nothing else, a usage mistake
 * included, and a usage mistake exits with 2 rather than the 1 of a failed run.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { spawnSync } from "node:child_process"
import { EventEmitter } from "node:events"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "@effect/vitest"
import { Cause, Console, Effect, Exit, Fiber, Result } from "effect"
import { CliError } from "effect/cli"
import { DatagramSocketError, DatagramSocketOpenError } from "effect/socket/DatagramSocket"
import { TestConsole } from "effect/testing"
import { isLongRunning, runCli, toCliArgs } from "../src/Cli.ts"
import {
  agentHint,
  failureFields,
  isUsageError,
  jsonText,
  printJson,
  reportFailure,
  ResultConsole,
  stderrConsole,
  stdoutClosed,
  terminalConsole,
  terminalText,
  usageFailure,
  withHint
} from "../src/Output.ts"
import { gatewayTeardown } from "../src/Shutdown.ts"
import { messageRecord } from "../src/Watch.ts"

describe("text from devices and brokers on a terminal", () => {
  it("keeps the CLI's own colours and lines, and shows any other control character as ?", () => {
    expect(terminalText("\u001b[31mred\u001b[39m\tok\nnext")).toBe("\u001b[31mred\u001b[39m\tok\nnext")
    // Hidden text, a cleared screen, a title, a carriage return over the line, a C1 sequence, reversed text.
    const hostile = terminalText("a\u001b[8mb\u001b[2Jc\u001b]0;t\u0007d\re\u009b2Jf\u202eg")
    // oxlint-disable-next-line no-control-regex -- the characters under test
    expect(hostile).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202e]/u)
    expect(hostile).toContain("a?[8mb")
  })

  it("cleans what goes through the console, objects left alone", () => {
    const seen: Array<unknown> = []
    const base = { ...globalThis.console, log: (...args: ReadonlyArray<unknown>) => void seen.push(...args) }
    terminalConsole(base).log("x\u001b[2J", 5)
    expect(seen).toEqual(["x?[2J", 5])
  })

  it("prints JSON that reads back as the same value, control characters escaped", () => {
    const value = { name: "a\u009b2J\u202e\u007f\nb", list: ["\u001b"] }
    const text = jsonText(value)
    expect(JSON.parse(text)).toEqual(value)
    expect(text.replaceAll("\n", "")).not.toMatch(/[\p{Cc}\p{Cf}]/u)
  })
})

const exitCodeOf = (exit: Exit.Exit<unknown, unknown>) => {
  const codes: Array<number> = []
  gatewayTeardown(exit, (code) => codes.push(code))
  return codes
}

const usageErrorOf = (exit: Exit.Exit<unknown, unknown>) => {
  if (Exit.isSuccess(exit)) return undefined
  const error = Cause.findError(exit.cause)
  return Result.isSuccess(error) && CliError.isCliError(error.success) && isUsageError(error.success)
    ? error.success
    : undefined
}

describe("usage mistakes", () => {
  it.effect("exit with 2, and --json describes them as JSON with a hint", () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(runCli(["check", "--json", "--bogus"]))
      expect(exitCodeOf(exit)).toEqual([2])
      const usage = usageErrorOf(exit)
      expect(usage).toBeDefined()
      if (usage === undefined) return
      expect(usageFailure(usage)).toEqual({
        ok: false,
        code: "usage",
        error: "Unrecognized flag: --bogus in command ot-gateway check",
        hint: "ot-gateway check --help lists the commands and flags"
      })
    }).pipe(Effect.provide([TestConsole.layer, NodeServices.layer]))
  )

  it.effect("include a mistyped command, which is no longer taken for a config to run", () =>
    Effect.gen(function* () {
      expect(toCliArgs(["stauts"])).toEqual(["stauts"])
      expect(toCliArgs(["gateway.json"])).toEqual(["run", "gateway.json"])
      expect(toCliArgs(["./site"])).toEqual(["run", "./site"])
      const exit = yield* Effect.exit(runCli(["stauts"]))
      expect(exitCodeOf(exit)).toEqual([2])
      expect(
        usageErrorOf(exit)
          ?.errors.map((error) => error.message)
          .join()
      ).toContain("status")
    }).pipe(Effect.provide([TestConsole.layer, NodeServices.layer]))
  )

  it.effect("leave --help a success", () =>
    Effect.gen(function* () {
      expect(exitCodeOf(yield* Effect.exit(runCli(["check", "--help"])))).toEqual([0])
    }).pipe(Effect.provide([TestConsole.layer, NodeServices.layer]))
  )
})

describe("--json output", () => {
  it.effect("puts results on the result console and the rest on stderr", () =>
    Effect.gen(function* () {
      const results: Array<string> = []
      const resultConsole = { ...globalThis.console, log: (text: string) => results.push(text) }
      yield* Effect.gen(function* () {
        yield* Console.log("help text")
        yield* printJson({ ok: true })
      }).pipe(Effect.updateService(Console.Console, stderrConsole), Effect.provideService(ResultConsole, resultConsole))
      expect(results).toEqual(['{\n  "ok": true\n}'])
      expect(yield* TestConsole.logLines).toEqual([])
      expect(yield* TestConsole.errorLines).toEqual(["help text"])
    }).pipe(Effect.provide(TestConsole.layer))
  )

  it.effect("are Console lines without --json, as tests and the terminal see them", () =>
    Effect.gen(function* () {
      yield* printJson({ ok: true })
      expect(yield* TestConsole.logLines).toEqual(['{\n  "ok": true\n}'])
    }).pipe(Effect.provide(TestConsole.layer))
  )
})

describe("failures of one-shot commands", () => {
  it("pass on what an error knows for --json: its code, hint and the address it asked", () => {
    expect(
      failureFields({ message: "m", code: "gateway-unreachable", hint: "is it running?", url: "http://127.0.0.1:8080" })
    ).toEqual({ code: "gateway-unreachable", hint: "is it running?", url: "http://127.0.0.1:8080" })
  })

  it("put the hint, what to check, below the error, as --json has it in hint", () => {
    expect(withHint("error: could not connect", "is the broker running?")).toBe(
      "error: could not connect\n  is the broker running?"
    )
    expect(withHint("error: could not connect", undefined)).toBe("error: could not connect")
  })

  const main = fileURLToPath(new URL("../src/main.ts", import.meta.url))
  // The real entry point, as a person or an agent runs it: what reaches stderr, stdout and the exit code.
  // On Node 22 this also checks that Node's notice about node:sqlite stays off stderr (NodeWarnings.ts).
  // Without the variables of the agent or the shell that runs the tests: each test sets what it checks.
  const quietEnv = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) =>
        !["OT_GATEWAY_JSON", "AI_AGENT", "CLAUDECODE", "CURSOR_AGENT", "GEMINI_CLI", "CODEX_SANDBOX"].includes(name)
    )
  )
  const runMain = (args: ReadonlyArray<string>, env: Readonly<Record<string, string>> = {}) =>
    spawnSync(process.execPath, [main, ...args], { encoding: "utf8", env: { ...quietEnv, NO_COLOR: "1", ...env } })
  const missing = "no-such-config.json"
  const message = `no config at ${missing}.`

  it("print the failure as one plain error: line on stderr, without a timestamp or fiber id", () => {
    const result = runMain(["check", missing])
    expect(result.status).toBe(1)
    expect(result.stdout).toBe("")
    expect(result.stderr.startsWith(`error: ${message}`)).toBe(true)
    expect(result.stderr).not.toMatch(/\[\d{2}:\d{2}:\d{2}\.\d{3}\]|ERROR \(#\d+\)/)
    expect(result.stderr.trimEnd().split("\n")).toHaveLength(1)
  })

  it("under an agent, point at --json and mcp below the failure", () => {
    const result = runMain(["check", missing], { CLAUDECODE: "1" })
    expect(result.status).toBe(1)
    expect(result.stdout).toBe("")
    const [line = "", hint, ...rest] = result.stderr.trimEnd().split("\n")
    expect(line.startsWith(`error: ${message}`)).toBe(true)
    expect(hint).toBe(`  ${agentHint}`)
    expect(rest).toEqual([])
  })

  it("take OT_GATEWAY_JSON=1 as --json: the failure as JSON on stdout, nothing on stderr, no agent hint", () => {
    const result = runMain(["check", missing], { OT_GATEWAY_JSON: "1", CLAUDECODE: "1" })
    expect(result.status).toBe(1)
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, code: "no-config" })
    expect(result.stderr).toBe("")
  })

  it("leave --json as it was: the failure as JSON on stdout, nothing on stderr", () => {
    const result = runMain(["check", missing, "--json"])
    expect(result.status).toBe(1)
    expect(JSON.parse(result.stdout)).toEqual({
      ok: false,
      path: missing,
      error: expect.stringContaining(message),
      code: "no-config"
    })
    expect(result.stderr).toBe("")
  })

  it.effect("print a defect with its cause, to report it, not as a log line", () =>
    Effect.gen(function* () {
      const cause = Cause.die(new Error("boom"))
      yield* reportFailure({ json: false, longRunning: false })(cause)
      const [line = ""] = yield* TestConsole.errorLines
      expect(String(line)).toMatch(/^error: an unexpected failure, a bug in ot-gateway/)
      expect(String(line)).toContain("boom")
    }).pipe(Effect.provide(TestConsole.layer))
  )

  it.effect("print a socket error by its reason, never an empty line", () =>
    Effect.gen(function* () {
      const cause = new Error("bind EADDRINUSE 127.0.0.1:47809")
      const error = new DatagramSocketError({
        reason: new DatagramSocketOpenError({
          kind: "AddressInUse",
          cause: Object.assign(cause, { code: "EADDRINUSE", address: "127.0.0.1", port: 47_809 })
        })
      })
      yield* reportFailure({ json: false, longRunning: false })(Cause.fail(error))
      expect(yield* TestConsole.errorLines).toEqual([
        "error: could not open the UDP socket: 127.0.0.1:47809 is in use by another program"
      ])
    }).pipe(Effect.provide(TestConsole.layer))
  )

  it("are told apart from run and demo, which log, the bare config path included", () => {
    expect(isLongRunning(["run", "x.json"])).toBe(true)
    expect(isLongRunning(["demo"])).toBe(true)
    expect(isLongRunning([])).toBe(true)
    expect(isLongRunning(["gateway.json"])).toBe(true)
    expect(isLongRunning(["check", "x.json"])).toBe(false)
    expect(isLongRunning(["--check", "x.json"])).toBe(false)
    expect(isLongRunning(["discover", "--points-list", "bacnet.csv"])).toBe(false)
    // simulate runs a device, unless it only prints the device's points list.
    expect(isLongRunning(["simulate", "modbus"])).toBe(true)
    expect(isLongRunning(["simulate", "modbus", "--points-list", "192.168.1.20"])).toBe(false)
  })
})

describe("watch --json", () => {
  it("prints one JSON object per message, the payload parsed when it is JSON", () => {
    const at = new Date("2026-11-06T10:00:00.000Z")
    expect(
      JSON.parse(messageRecord({ topic: "s/b/ventilation-1/temp", payload: '{"value":21.5}', retain: false }, at))
    ).toEqual({
      at: "2026-11-06T10:00:00.000Z",
      atLocal: expect.stringMatching(/^2026-11-06T\d\d:\d\d:00\.000[+-]\d\d:\d\d$/),
      topic: "s/b/ventilation-1/temp",
      retained: false,
      payload: { value: 21.5 }
    })
    expect(JSON.parse(messageRecord({ topic: "x", payload: "on", retain: true }, at)).payload).toBe("on")
  })
})

describe("a reader that closes stdout", () => {
  it.effect("ends a streaming command as done, exit code 0, and later failed writes throw nothing", () =>
    Effect.gen(function* () {
      const stdout = new EventEmitter()
      const fiber = yield* Effect.never.pipe(Effect.raceFirst(stdoutClosed(stdout)), Effect.forkChild)
      yield* Effect.yieldNow
      stdout.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }))
      const exit = yield* Fiber.await(fiber)
      expect(Exit.isSuccess(exit)).toBe(true)
      expect(exitCodeOf(exit)).toEqual([0])
      expect(() => stdout.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }))).not.toThrow()
    })
  )

  it.effect("leaves any other error on stdout a defect", () =>
    Effect.gen(function* () {
      const stdout = new EventEmitter()
      const fiber = yield* Effect.forkChild(stdoutClosed(stdout))
      yield* Effect.yieldNow
      stdout.emit("error", Object.assign(new Error("disk"), { code: "EIO" }))
      const exit = yield* Fiber.await(fiber)
      expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true)
    })
  )
})
