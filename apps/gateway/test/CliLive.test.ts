/**
 * The commands that talk to a broker, a device or a running gateway, each run through the command line with its
 * real flags: the simulated Modbus room (`simulate modbus`), the in-process test broker, and the gateway itself
 * (`run`), set up the way a person does it (`simulate modbus --points-list`, `import`, `points allow-commands`).
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as NodeSocketServer from "@effect/platform-node/NodeSocketServer"
import { expect, layer } from "@effect/vitest"
import { type BrokerControl, makeBrokerControl, serveMqtt } from "@ot-gateway/mqtt"
import { Context, Effect, Exit, FileSystem, Layer } from "effect"
import { TestConsole } from "effect/testing"
import { runCli } from "../src/Cli.ts"
import { cli, cliJson, cliJsonFailure, record, records } from "./support/Cli.ts"

/** A TCP port nothing listens on: one a server had, closed again. */
const freePort = Effect.scoped(
  Effect.map(NodeSocketServer.make({ host: "127.0.0.1", port: 0 }), (server) =>
    server.address._tag === "UnixPathAddress" ? 0 : server.address.port
  )
)

/** Runs a command that must succeed, with or without --json. */
const succeeded = (args: ReadonlyArray<string>) =>
  Effect.flatMap(cli(args), (run) =>
    Exit.isSuccess(run.exit)
      ? Effect.succeed(run)
      : Effect.die(new Error(`ot-gateway ${args.join(" ")} failed: ${[...run.out, ...run.err].join("\n")}`))
  )

const DEVICE = "demo-room-modbus"
const SETPOINT = `${DEVICE}/temperature-setpoint`

class Bench extends Context.Service<
  Bench,
  {
    readonly directory: string
    readonly config: string
    readonly broker: string
    readonly control: BrokerControl
    readonly statusUrl: string
  }
>()("test/CliLive/Bench") {}

/**
 * The broker, the Modbus room and the gateway, until the tests end; the gateway has published a value for every
 * point when it is ready.
 */
const bench = Layer.effect(
  Bench,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped()
    const control = makeBrokerControl()
    const server = yield* NodeSocketServer.make({ host: "127.0.0.1", port: 0 })
    yield* serveMqtt(server, control).pipe(Effect.forkScoped)
    const brokerPort = server.address._tag === "UnixPathAddress" ? 0 : server.address.port
    const broker = `mqtt://127.0.0.1:${brokerPort}`
    const modbusPort = yield* freePort
    const statusPort = yield* freePort

    // The room, on a port and unit id of its own: a flag that did not reach it leaves it on 502 and unit 1.
    const quiet = Effect.provide(Layer.fresh(TestConsole.layer))
    yield* runCli(["simulate", "modbus", "--port", String(modbusPort), "--listen", "127.0.0.1", "--unit-id", "7"]).pipe(
      quiet,
      Effect.forkScoped
    )

    const config = `${directory}/ot-gateway.json`
    yield* fs.writeFileString(
      config,
      JSON.stringify({
        site: "s",
        building: "b",
        id: "bench",
        mqtt: { url: broker },
        status: { port: statusPort, webRoot: "/nonexistent" },
        history: { path: `${directory}/history.sqlite` },
        devices: []
      })
    )
    const list = `${directory}/points.csv`
    yield* succeeded(["simulate", "modbus", "--points-list", `127.0.0.1:${modbusPort}`, "--unit-id", "7", "-o", list])
    // Every value on change and each second, so the bench is ready in seconds rather than a minute's aggregate.
    const rows = (yield* fs.readFileString(list))
      .replaceAll(/aggregate,60|sample,60/g, "change,")
      .replaceAll(",10,", ",1,")
    yield* fs.writeFileString(list, rows)
    yield* cliJson(["import", list, config])
    yield* cliJson(["points", "allow-commands", SETPOINT, config, "--min", "10", "--max", "30"])

    yield* runCli(["run", config, "--verbose"]).pipe(quiet, Effect.forkScoped)
    // Ready once a value of every point reached the broker: watch waits on the messages, not on a timer.
    yield* succeeded(["watch", config, "--until-values", "--seconds", "30", "--json"])
    return { directory, config, broker, control, statusUrl: `http://127.0.0.1:${statusPort}` }
  })
).pipe(Layer.provideMerge(NodeServices.layer))

layer(bench, { excludeTestServices: true, timeout: "60 seconds" })("against a running gateway", (it) => {
  it.effect("the setup wired the room's port and unit id, and the limits, into the config", () =>
    Effect.gen(function* () {
      const { config } = yield* Bench
      const device = yield* cliJson(["config", "get", `devices.${DEVICE}`, "--config", config])
      expect(device).toMatchObject({ value: { unitId: 7 } })
      const point = yield* cliJson([
        "config",
        "get",
        `devices.${SETPOINT.replace("/", ".points.")}`,
        "--config",
        config
      ])
      expect(point).toMatchObject({ value: { writable: true, limits: { min: 10, max: 30 } } })
    })
  )

  it.effect("status asks the gateway the config names, by argument, --config or --url", () =>
    Effect.gen(function* () {
      const { config, statusUrl } = yield* Bench
      const byArgument = yield* cliJson(["status", config])
      expect(JSON.stringify(byArgument)).toContain(DEVICE)
      expect(yield* cliJson(["status", "--config", config])).toMatchObject({ ok: byArgument["ok"] })
      expect(yield* cliJson(["status", "--url", statusUrl])).toMatchObject({ ok: byArgument["ok"] })
      // Nothing listens at another address: the answer names the one asked.
      const elsewhere = `http://127.0.0.1:${yield* freePort}`
      const away = yield* cliJsonFailure(["status", "--url", elsewhere])
      expect(away).toMatchObject({ ok: false, url: elsewhere, code: "gateway-unreachable" })
    })
  )

  it.effect("read reads the device once, the points named, within --timeout, and --publish sends them", () =>
    Effect.gen(function* () {
      const { config, control } = yield* Bench
      const every = yield* cliJson(["read", config, "--timeout", "10"])
      expect(every).toMatchObject({ ok: true })
      const one = yield* cliJson(["read", SETPOINT, "--config", config])
      expect(JSON.stringify(one)).toContain("temperature-setpoint")
      expect(JSON.stringify(one)).not.toContain("heating-energy")
      const noDevice = yield* cliJsonFailure(["read", "no-such-device", config])
      expect(noDevice).toMatchObject({ ok: false, code: "no-device" })

      const before = control.messages.length
      const published = yield* cliJson(["read", SETPOINT, config, "--publish"])
      expect(published).toMatchObject({ published: { ok: true, sent: 1 } })
      expect(control.messages.slice(before).map((message) => message.topic)).toContain(`v1/s/b/${SETPOINT}`)
    })
  )

  it.effect("write sends the value through the gateway's guard, and the guard keeps to the limits", () =>
    Effect.gen(function* () {
      const { config } = yield* Bench
      const written = yield* cliJson(["write", SETPOINT, "21.5", config, "--timeout", "20"])
      expect(written).toMatchObject({ ok: true })
      const back = yield* cliJson(["read", SETPOINT, config])
      expect(JSON.stringify(back)).toContain("21.5")
      const refused = yield* cliJsonFailure(["write", SETPOINT, "45", "--config", config, "--timeout", "20"])
      expect(refused).toMatchObject({ ok: false, point: SETPOINT, value: "45", code: "out-of-range" })
    })
  )

  it.effect("events, history, messages and logs ask the gateway for the window their flags give", () =>
    Effect.gen(function* () {
      const { config, statusUrl } = yield* Bench
      const events = yield* cliJson(["events", config, "--since", "all"])
      expect(JSON.stringify(events)).toContain("started")
      const forever = yield* cli(["events", config, "--since", "forever", "--json"])
      expect(Exit.isFailure(forever.exit)).toBe(true)
      expect(forever.err.join("\n")).toContain("--since takes 30s, 10m, 2h, 1d or all, not forever")

      const history = yield* cliJson([
        "history",
        `${DEVICE}/room-temperature`,
        "--config",
        config,
        "--since",
        "10m",
        "--buckets",
        "5"
      ])
      expect(JSON.stringify(history)).toContain("room-temperature")

      const messages = yield* cliJson(["messages", DEVICE, config, "--since", "10m"])
      expect(JSON.stringify(messages)).toContain(`v1/s/b/${DEVICE}/`)
      const twoConfigs = yield* cliJsonFailure(["messages", config, "--config", `${config}.other.json`])
      expect(twoConfigs).toMatchObject({ ok: false, error: expect.stringContaining("two configs") })

      // The gateway logged its start at info: --level info shows it, --level error leaves it out.
      const logs = yield* cliJson(["logs", "--url", statusUrl, "--level", "info", "--since", "all"])
      const levels = records(logs["lines"]).map((line) => line["level"])
      expect(levels).toContain("INFO")
      const errors = yield* cliJson(["logs", config, "--level", "error"])
      expect(records(errors["lines"]).map((line) => line["level"])).not.toContain("INFO")
    })
  )

  it.effect("diff compares the config with the running gateway, by its status block or --url", () =>
    Effect.gen(function* () {
      const { config, statusUrl } = yield* Bench
      const same = yield* cliJson(["diff", config])
      expect(same).toMatchObject({ ok: true, path: config })
      expect(yield* cliJson(["diff", config, "--url", statusUrl])).toEqual(same)
    })
  )

  it.effect("support writes the bundle to --output, or prints it with -", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { config, directory } = yield* Bench
      const printed = yield* cliJson(["support", config, "--output", "-"])
      expect(String(printed["text"])).toContain(DEVICE)
      const file = `${directory}/support.txt`
      const written = yield* cliJson(["support", "--config", config, "-o", file])
      expect(written).toMatchObject({ ok: true, path: file })
      expect(yield* fs.readFileString(file)).toContain(DEVICE)
    })
  )

  it.effect("broker and publish use the config's broker; publish keeps --retain and --qos", () =>
    Effect.gen(function* () {
      const { config, control } = yield* Bench
      expect(yield* cliJson(["broker", config])).toMatchObject({ ok: true })
      const retained = yield* cliJson(["publish", "v1/s/b/test/retained", "42", "--config", config, "--retain"])
      expect(retained).toMatchObject({ topic: "v1/s/b/test/retained", qos: 1, retain: true, cleared: false })
      // QoS 1: the broker confirmed it before the command ended.
      expect(control.retained.get("v1/s/b/test/retained")).toBe("42")
      const plain = yield* cliJson(["publish", "v1/s/b/test/plain", "x", "--config", config, "--qos", "0"])
      expect(plain).toMatchObject({ qos: 0, retain: false })
      const cleared = yield* cliJson(["publish", "v1/s/b/test/retained", "--config", config, "--retain"])
      expect(cleared).toMatchObject({ retain: true, cleared: true })
      expect(control.retained.has("v1/s/b/test/retained")).toBe(false)
    })
  )

  it.effect("watch stops after --seconds and keeps to --topic", () =>
    Effect.gen(function* () {
      const { config } = yield* Bench
      const run = yield* cli(["watch", config, "--topic", `v1/s/b/${DEVICE}/#`, "--seconds", "1", "--json"])
      expect(Exit.isSuccess(run.exit)).toBe(true)
      const topics = run.out.flatMap((line) => {
        const parsed = record(JSON.parse(line))
        return typeof parsed["topic"] === "string" ? [parsed["topic"]] : []
      })
      expect(topics.length).toBeGreaterThan(0)
      expect(topics.every((topic) => topic.startsWith(`v1/s/b/${DEVICE}/`))).toBe(true)
    })
  )

  it.effect(
    "gateways list, status, points, export and forget find the gateway by --config or --broker",
    () =>
      Effect.gen(function* () {
        const { config, broker, control } = yield* Bench
        const list = yield* cliJson(["gateways", "list", "--config", config, "--wait", "1"])
        expect(JSON.stringify(list)).toContain("v1/s/b/bench")
        expect(yield* cliJson(["gateways", "ls", "--broker", broker, "--wait", "1"])).toMatchObject({
          broker: list["broker"]
        })

        const status = yield* cliJson(["gateways", "status", "v1/s/b/bench", "--broker", broker, "--wait", "1"])
        expect(status).toMatchObject({ gateway: { name: "v1/s/b/bench" } })
        const points = yield* cliJson(["gateways", "points", "bench", "--config", config, "--wait", "1"])
        expect(JSON.stringify(points)).toContain("temperature-setpoint")

        const exported = yield* cliJson(["gateways", "export", "--broker", broker, "--wait", "1", "--format", "json"])
        expect(exported).toMatchObject({ ok: true, format: "json", count: 1 })

        // The running gateway stays; one that is gone (its offline health retained) is cleared, a dry run first.
        expect(
          yield* cliJsonFailure(["gateways", "forget", "v1/s/b/bench", "--broker", broker, "--wait", "1"])
        ).toMatchObject({
          code: "gateway-online"
        })
        const offline = JSON.stringify({ status: "offline", reason: "connection-lost" })
        yield* cliJson(["publish", "v1/s/b/$gateway/old/health", offline, "--config", config, "--retain"])
        const dry = yield* cliJson(["gateways", "forget", "v1/s/b/old", "--broker", broker, "--wait", "1", "--dry-run"])
        expect(dry).toMatchObject({ dryRun: true })
        expect(control.retained.has("v1/s/b/$gateway/old/health")).toBe(true)
        yield* cliJson(["gateways", "forget", "old", "--config", config, "--wait", "1"])
        expect(control.retained.has("v1/s/b/$gateway/old/health")).toBe(false)
      }),
    { timeout: 30_000 }
  )
})
