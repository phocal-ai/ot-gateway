/**
 * More commands through the command line with their real flags: the simulated BACnet room read and found by its
 * address, the MCP server over stdio, report send, and the deploy commands up to where they would need Docker or
 * start a process.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { describe, expect, it } from "@effect/vitest"
import { createSocket } from "node:dgram"
import { Effect, Exit, FileSystem, Layer, Sink, Stream } from "effect"
import * as Stdio from "effect/Stdio"
import { TestConsole } from "effect/testing"
import { runCli } from "../src/Cli.ts"
import { loadConfig } from "../src/LoadConfig.ts"
import { cli, cliJson, cliJsonFailure, record } from "./support/Cli.ts"

/** A UDP port nothing is bound to on loopback: one a socket had, closed again. */
const freeUdpPort = Effect.callback<number>((resume) => {
  const socket = createSocket("udp4")
  socket.bind(0, "127.0.0.1", () => {
    const { port } = socket.address()
    socket.close(() => resume(Effect.succeed(port)))
  })
})

/** A folder with a config of site s, building b and `devices`; its path and the config's. */
const folder = (fields: Record<string, unknown> = {}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped()
    const config = `${directory}/ot-gateway.json`
    yield* fs.writeFileString(
      config,
      JSON.stringify({ site: "s", building: "b", mqtt: { url: "mqtt://127.0.0.1:1883" }, devices: [], ...fields })
    )
    return { directory, config }
  })

describe("simulate bacnet, read and discover --address", () => {
  it.live(
    "read and discover find the room on the port and instance simulate was given",
    () =>
      Effect.gen(function* () {
        const roomPort = yield* freeUdpPort
        const gatewayPort = yield* freeUdpPort
        yield* runCli([
          "simulate",
          "bacnet",
          "--port",
          String(roomPort),
          "--listen",
          "127.0.0.1",
          "--instance",
          "4242"
        ]).pipe(Effect.provide(Layer.fresh(TestConsole.layer)), Effect.forkScoped)
        const address = `127.0.0.1:${roomPort}`
        const { config } = yield* folder({
          bacnet: { bindAddress: "127.0.0.1", port: gatewayPort, requestTimeoutMs: 500 },
          devices: [
            {
              protocol: "bacnet-ip",
              id: "room",
              deviceInstance: 4242,
              address,
              points: [
                { id: "temperature", name: "Room temperature", objectType: "analog-input", instance: 1 },
                { id: "setpoint", name: "Temperature setpoint", objectType: "analog-value", instance: 1 }
              ]
            }
          ]
        })
        // The room may take a moment to listen: read again until it answers, each read with its own deadline.
        const read = yield* cli(["read", "room", config, "--timeout", "3", "--json"]).pipe(
          // A failed read is a typed failure here, so retry takes it; cliJson's defect it would not.
          Effect.flatMap((run) => (Exit.isSuccess(run.exit) ? Effect.succeed(run.json()) : Effect.fail(run))),
          Effect.retry({ times: 5 })
        )
        expect(read).toMatchObject({ ok: true })
        expect(JSON.stringify(read)).toContain("setpoint")

        const found = yield* cliJson(["discover", config, "--address", address, "--wait", "2"])
        expect(JSON.stringify(found)).toContain("4242")
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    { timeout: 60_000 }
  )
})

/** The lines a server wrote on stdout for these requests, parsed. */
const mcpSession = (requests: ReadonlyArray<unknown>) =>
  Effect.gen(function* () {
    const written: Array<string> = []
    const stdio = Stdio.layerTest({
      stdin: Stream.make(...requests.map((request) => `${JSON.stringify(request)}\n`)).pipe(Stream.encodeText),
      stdout: () =>
        Sink.forEach((chunk: string | Uint8Array) =>
          Effect.sync(() => {
            written.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk))
          })
        )
    })
    yield* runCli(["mcp"]).pipe(Effect.provide([stdio, Layer.fresh(TestConsole.layer)]))
    return written
      .join("")
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => record(JSON.parse(line)))
  })

const request = (id: number, method: string, params?: unknown) => ({
  jsonrpc: "2.0",
  id,
  method,
  ...(params === undefined ? {} : { params })
})

describe("mcp", () => {
  it.effect("serves the tools over stdio, each call the command with --json, a dry run unless told otherwise", () =>
    Effect.gen(function* () {
      const { config } = yield* folder({
        devices: [
          {
            protocol: "modbus-tcp",
            id: "meter",
            host: "127.0.0.1",
            points: [{ id: "limit", name: "Limit", address: 10, table: "holding", dataType: "uint16" }]
          }
        ]
      })
      const answers = yield* mcpSession([
        request(1, "initialize", {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "t", version: "1" }
        }),
        { jsonrpc: "2.0", method: "notifications/initialized" },
        request(2, "prompts/list"),
        request(3, "tools/call", { name: "otg", arguments: { args: ["explain", "broker-unreachable"] } }),
        request(4, "tools/call", {
          name: "points_allow_commands",
          arguments: { point: "meter/limit", config, min: 0, max: 100 }
        })
      ])
      const byId = (id: number) => answers.find((answer) => answer["id"] === id)
      expect(byId(1)).toMatchObject({ result: { serverInfo: { name: "ot-gateway" } } })
      expect(JSON.stringify(byId(2))).toContain('"setup"')
      expect(byId(3)).toMatchObject({ result: { isError: false, structuredContent: { code: "broker-unreachable" } } })
      expect(byId(4)).toMatchObject({ result: { isError: false, structuredContent: { ok: true, dryRun: true } } })
      const meter = (yield* loadConfig(config)).devices[0]
      expect(meter?.points[0]?.writable).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )
})

describe("deploy commands", () => {
  it.effect("each names the folder it was given in its answer, and stop says when nothing runs there", () =>
    Effect.gen(function* () {
      const { directory } = yield* folder()
      // The folder is found as the config next to it.
      expect(yield* cliJson(["stop", directory])).toMatchObject({
        ok: true,
        action: "stop",
        config: `${directory}/ot-gateway.json`,
        stopped: false
      })

      // A folder with no config: each command stops before Docker or a process, and its answer names the folder.
      const missing = `${directory}/elsewhere/ot-gateway.json`
      for (const [args, code] of [
        [["up", missing, "--timeout", "5", "--no-wait"], "no-config"],
        [["restart", missing, "--timeout", "5", "--force"], "no-config"],
        [["down", missing], "no-compose"],
        [["start", missing, "--timeout", "5", "--no-wait"], "no-config"]
      ] as const) {
        expect(yield* cliJsonFailure(args)).toMatchObject({ ok: false, config: missing, code })
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("refuses a --timeout or --to out of range before it does anything, with the flag's own message", () =>
    Effect.gen(function* () {
      // A folder with a config, so the range check is the only thing that stops them: Docker and a process are
      // never reached, as the CLI refuses the flag before the command runs.
      const { directory } = yield* folder()
      for (const [args, message] of [
        [["up", directory, "--timeout", "0"], "--timeout takes 1 to 3600, not 0"],
        [["start", directory, "--timeout", "4000"], "--timeout takes 1 to 3600, not 4000"],
        [["upgrade", directory, "--to", "latest!"], "--to takes a release tag such as v0.16.0, not latest!"]
      ] as const) {
        const run = yield* cli([...args, "--json"])
        expect(Exit.isFailure(run.exit)).toBe(true)
        expect(run.err.join("\n")).toContain(message)
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )
})

describe("report send", () => {
  it.effect("refuses a file that is no draft, naming it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { directory } = yield* folder()
      const notADraft = `${directory}/notes.md`
      yield* fs.writeFileString(notADraft, "# notes\n")
      const answer = yield* cliJsonFailure(["report", "send", notADraft, "--link"])
      expect(answer).toMatchObject({ ok: false, path: notADraft, code: "report-draft-invalid" })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )
})
