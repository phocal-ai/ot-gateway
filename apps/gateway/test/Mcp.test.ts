/**
 * `ot-gateway mcp`: the protocol over stdio, the tools' arguments as command lines, and tool calls that run the
 * real CLI with --json.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { describe, expect, it } from "@effect/vitest"
import { Console, Effect, Exit, Predicate, Sink, Stream } from "effect"
import * as Stdio from "effect/Stdio"
import { runCli } from "../src/Cli.ts"
import {
  boundedLines,
  lineConsole,
  type McpPrompt,
  MAX_RESULT_CHARS,
  PROTOCOL_VERSIONS,
  runTool,
  serveMcp,
  type RunCommand
} from "../src/Mcp.ts"
import { mcpTools, toolNamesUnique } from "../src/McpTools.ts"
import { printJson } from "../src/Output.ts"
import { mcpPreface, readSetupGuide, withoutFrontmatter } from "../src/SetupGuide.ts"

const silent = lineConsole(() => {})

const endless: RunCommand<never> = () =>
  Effect.gen(function* () {
    const line = "x".repeat(MAX_RESULT_CHARS / 4)
    for (let index = 0; index < 8; index++) yield* printJson({ index, line })
  })

const toolNamed = (name: string) => {
  const tool = mcpTools.find((each) => each.name === name)
  if (tool === undefined) throw new Error(`no tool ${name}`)
  return tool
}

const argvOf = (name: string, input: unknown) => Effect.runSync(Effect.exit(toolNamed(name).argv(input)))

/** Serves the lines as stdin until they end, and returns each line the server wrote, parsed. */
const serve = (lines: ReadonlyArray<unknown>, run: RunCommand<never>, prompts: ReadonlyArray<McpPrompt> = []) =>
  Effect.gen(function* () {
    const written: Array<string> = []
    const stdio = Stdio.layerTest({
      stdin: Stream.make(...lines.map((line) => `${typeof line === "string" ? line : JSON.stringify(line)}\n`)).pipe(
        Stream.encodeText
      ),
      stdout: () =>
        Sink.forEach((chunk: string | Uint8Array) =>
          Effect.sync(() => {
            written.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk))
          })
        )
    })
    yield* serveMcp({ tools: mcpTools, version: "1.2.3", run, log: silent, prompts }).pipe(Effect.provide(stdio))
    return written
      .join("")
      .split("\n")
      .filter((line) => line !== "")
      .map((line): unknown => JSON.parse(line))
  })

const byId = (messages: ReadonlyArray<unknown>, id: number) =>
  messages.find((message) => Predicate.isObject(message) && "id" in message && message.id === id)

const request = (id: number, method: string, params?: unknown) => ({
  jsonrpc: "2.0",
  id,
  method,
  ...(params === undefined ? {} : { params })
})

/** A stand-in CLI that prints what it was asked as its JSON result. */
const echo: RunCommand<never> = (argv) => printJson({ ok: true, argv })

describe("mcp tools", () => {
  it("discover_save only says what it would save unless told otherwise, and discover stays read-only", () => {
    expect(argvOf("discover_save", { save: "boiler,1002" })).toEqual(
      Exit.succeed(["discover", "--save=boiler,1002", "--dry-run"])
    )
    expect(argvOf("discover_save", { save: "all", dryRun: false })).toEqual(Exit.succeed(["discover", "--save=all"]))
    expect(Exit.isFailure(argvOf("discover_save", { save: "--points-list=x.csv" }))).toBe(true)
    // BACnet/SC: through the config's hub, with neither a BACnet/IP address nor a Modbus range.
    expect(argvOf("discover_save", { save: "all", protocol: "bacnet-sc", wait: 5 })).toEqual(
      Exit.succeed(["discover", "sc", "--save=all", "--wait=5", "--dry-run"])
    )
    expect(Exit.isFailure(argvOf("discover_save", { save: "all", protocol: "bacnet-sc", address: "10.0.0.5" }))).toBe(
      true
    )
    // Modbus: the same tool, the scan's range and the config by flag, a dry run unless told otherwise.
    expect(argvOf("discover_save", { save: "all", protocol: "modbus" })).toEqual(
      Exit.succeed(["discover", "modbus", "--save=all", "--dry-run"])
    )
    expect(
      argvOf("discover_save", {
        save: "demo-room-modbus",
        protocol: "modbus",
        range: "192.168.0.171:1502",
        config: "site.json",
        profile: "./bms-controller.json",
        dryRun: false
      })
    ).toEqual(
      Exit.succeed([
        "discover",
        "modbus",
        "192.168.0.171:1502",
        "--config=site.json",
        "--save=demo-room-modbus",
        "--profile=./bms-controller.json"
      ])
    )
    expect(Exit.isFailure(argvOf("discover_save", { save: "all", protocol: "modbus", range: "--rate=200" }))).toBe(true)
    // An input of the other protocol is refused, not dropped: the scan would ask somewhere else.
    expect(Exit.isFailure(argvOf("discover_save", { save: "all", protocol: "modbus", address: "192.168.0.171" }))).toBe(
      true
    )
    expect(Exit.isFailure(argvOf("discover_save", { save: "all", range: "192.168.0.0/24" }))).toBe(true)
    expect(toolNamed("otg").annotations.readOnlyHint).toBe(true)
    expect(toolNamed("discover_save").annotations.readOnlyHint).toBe(false)
    expect(argvOf("start", { timeout: 60 })).toEqual(Exit.succeed(["start", "--timeout=60"]))
    expect(argvOf("stop", {})).toEqual(Exit.succeed(["stop"]))
    expect(argvOf("start", { debug: true, debugHours: 4 })).toEqual(
      Exit.succeed(["start", "--debug", "--debug-hours=4"])
    )
    expect(argvOf("debug_note", { note: "pulled the cable to floor 2" })).toEqual(
      Exit.succeed(["debug", "note", "pulled the cable to floor 2"])
    )
    expect(argvOf("debug_export", { config: "site/ot-gateway.json" })).toEqual(
      Exit.succeed(["debug", "export", "--config=site/ot-gateway.json"])
    )
    expect(Exit.isFailure(argvOf("debug_note", { note: "--output=/tmp/x" }))).toBe(true)
  })

  it("otg runs a read-only command as it is written, a group's read-only subcommands too", () => {
    expect(argvOf("otg", { args: ["status", "--fail-on-alarm"] })).toEqual(Exit.succeed(["status", "--fail-on-alarm"]))
    expect(argvOf("otg", { args: ["doctor", "network", "site-1/ot-gateway.json"] })).toEqual(
      Exit.succeed(["doctor", "network", "site-1/ot-gateway.json"])
    )
    expect(argvOf("otg", { args: ["discover", "modbus", "192.168.1.0/24", "--unit-ids=1-247"] })).toEqual(
      Exit.succeed(["discover", "modbus", "192.168.1.0/24", "--unit-ids=1-247"])
    )
    expect(argvOf("otg", { args: ["history", "meter/power", "--since", "1h"] })).toEqual(
      Exit.succeed(["history", "meter/power", "--since", "1h"])
    )
    expect(argvOf("otg", { args: ["watch", "--seconds=10", "--check"] })).toEqual(
      Exit.succeed(["watch", "--seconds=10", "--check"])
    )
    // Without --seconds, --until-values would wait for the slowest point, past an MCP call's time limit.
    expect(argvOf("otg", { args: ["watch", "--until-values"] })).toEqual(
      Exit.succeed(["watch", "--until-values", "--seconds=300"])
    )
    expect(argvOf("otg", { args: ["watch", "--until-values", "--seconds=60"] })).toEqual(
      Exit.succeed(["watch", "--until-values", "--seconds=60"])
    )
    expect(argvOf("otg", { args: ["config", "get", "mqtt.url"] })).toEqual(Exit.succeed(["config", "get", "mqtt.url"]))
    expect(argvOf("otg", { args: ["check", "--json"] })).toEqual(Exit.succeed(["check"]))
    expect(argvOf("otg", { args: ["points", "from-ede", "-", "--text=#EDE"] })).toEqual(
      Exit.succeed(["points", "from-ede", "-", "--text=#EDE"])
    )
    expect(argvOf("otg", { args: ["points", "match", "found.csv", "mapping.csv"] })).toEqual(
      Exit.succeed(["points", "match", "found.csv", "mapping.csv"])
    )
    expect(argvOf("otg", { args: ["points", "vocabulary", "hot", "water"] })).toEqual(
      Exit.succeed(["points", "vocabulary", "hot", "water"])
    )
    expect(argvOf("otg", { args: ["profiles", "get", "eastron-sdm630"] })).toEqual(
      Exit.succeed(["profiles", "get", "eastron-sdm630"])
    )
    expect(argvOf("otg", { args: ["events", "--seconds", "60"] })).toEqual(Exit.succeed(["events", "--seconds", "60"]))
  })

  it("otg refuses what writes, sends, changes the config or runs until stopped", () => {
    for (const args of [
      [],
      ["init", "."],
      ["write", "a/b", "1"],
      ["config", "set", "mqtt.url", "--value=x"],
      ["points", "allow-commands", "a/b"],
      ["publish", "a/b", "x"],
      ["run"],
      ["discover", "--save=all"],
      ["discover", "--points-list", "points.csv"],
      ["discover", "modbus", "10.0.0.0/24", "--points-list=x.csv"],
      ["read", "--publish"],
      ["events", "--follow"],
      ["points", "export", "--output=~/x.csv"],
      ["points", "from-ede", "a.csv", "--force"],
      ["status", "--help"],
      ["events", "--seconds", "100000"],
      ["logs", "--seconds=0"],
      ["explain", "a\u009b31m"],
      ["status", "-h"],
      ["status", "--"],
      ["status", "a\nb"],
      ["watch"],
      ["watch", "--seconds=0"],
      ["watch", "--seconds", "301"],
      ["watch", "--seconds=10", "--seconds=100000"],
      ["events", "--since", "1h", "--since=2h"]
    ]) {
      expect({ args, refused: Exit.isFailure(argvOf("otg", { args })) }).toEqual({ args, refused: true })
    }
  })

  it("have one name each, an object input schema and a description", () => {
    expect(toolNamesUnique(mcpTools)).toBe(true)
    for (const tool of mcpTools) {
      expect(tool.name).toMatch(/^[a-z_]+$/)
      expect(tool.description.length).toBeGreaterThan(20)
      expect(tool.inputSchema).toMatchObject({ type: "object" })
    }
  })

  it("pass flag values as --name=value and leave out what is not given", () => {
    expect(argvOf("start", { config: "site/ot-gateway.json", timeout: 60 })).toEqual(
      Exit.succeed(["start", "site/ot-gateway.json", "--timeout=60"])
    )
    expect(argvOf("stop", {})).toEqual(Exit.succeed(["stop"]))
  })

  it("write a number, a switch or a release as the CLI takes them", () => {
    expect(argvOf("write", { point: "room/setpoint", value: -2.5 })).toEqual(
      Exit.succeed(["write", "room/setpoint", "-2.5"])
    )
    expect(argvOf("write", { point: "plant/pump", value: true })).toEqual(Exit.succeed(["write", "plant/pump", "true"]))
    expect(argvOf("write", { point: "ahu/damper", value: null })).toEqual(Exit.succeed(["write", "ahu/damper", "null"]))
  })

  it("refuse unknown keys, wrong types and arguments that would be flags", () => {
    for (const [name, input] of [
      ["otg", { arg: ["status"] }],
      ["otg", { args: "status" }],
      ["init", { directory: "--points=/etc/passwd" }],
      ["write", { point: "a/b", value: "--retain" }],
      ["write", { point: "a/b", value: Number.NaN }],
      ["write", { point: "a/b" }],
      ["start", { timeout: 1.5 }]
    ] as const) {
      const exit = argvOf(name, input)
      expect(Exit.isFailure(exit), `${name} ${JSON.stringify(input)}`).toBe(true)
    }
  })

  it("import only checks unless told otherwise", () => {
    expect(argvOf("import", { pointsList: "points.csv" })).toEqual(Exit.succeed(["import", "points.csv", "--dry-run"]))
    expect(argvOf("import", { pointsList: "points.csv", dryRun: false })).toEqual(
      Exit.succeed(["import", "points.csv"])
    )
  })

  it("import takes the list as text or as rows, so no file has to be written first", () => {
    expect(argvOf("import", { text: "device_id,point_id\nmeter,power\n" })).toEqual(
      Exit.succeed(["import", "-", "--text=device_id,point_id\nmeter,power\n", "--dry-run"])
    )
    expect(argvOf("import", { rows: [{ device_id: "meter", point_id: "power" }], dryRun: false })).toEqual(
      Exit.succeed(["import", "-", '--text=[{"device_id":"meter","point_id":"power"}]'])
    )
    // A text that starts as a flag does is still one value of --text.
    expect(argvOf("import", { text: "--config=/etc/passwd" })).toEqual(
      Exit.succeed(["import", "-", "--text=--config=/etc/passwd", "--dry-run"])
    )
  })

  it("import takes one source: none, or a file and a text together, is refused before the command", () => {
    expect(Exit.isFailure(argvOf("import", { config: "site/ot-gateway.json", dryRun: false }))).toBe(true)
    expect(Exit.isFailure(argvOf("import", { pointsList: "a.csv", text: "device,point\n" }))).toBe(true)
    expect(Exit.isFailure(argvOf("import", { text: "device,point\n", rows: [] }))).toBe(true)
  })

  it("init asks nothing, only works it out unless told otherwise, and has no place for a password", () => {
    expect(argvOf("init", { site: "plant", broker: "mqtt://broker:1883", devices: "none" })).toEqual(
      Exit.succeed(["init", ".", "--site=plant", "--broker=mqtt://broker:1883", "--devices=none", "--dry-run"])
    )
    expect(
      argvOf("init", { directory: "gateway", yes: true, history: false, statusPort: 8081, dryRun: false })
    ).toEqual(Exit.succeed(["init", "gateway", "--status-port=8081", "--no-history", "--yes"]))
    expect(JSON.stringify(toolNamed("init").inputSchema)).toContain('"passwordEnv"')
    expect(JSON.stringify(toolNamed("init").inputSchema)).not.toContain('"password"')
    expect(Exit.isFailure(argvOf("init", { site: "plant", password: "secret" }))).toBe(true)
  })

  it("clears a retained topic, and offers no tool that publishes a message or sets a secret", () => {
    expect(argvOf("clear_retained", { topic: "plant/hall/meter/power" })).toEqual(
      Exit.succeed(["publish", "plant/hall/meter/power", "--retain"])
    )
    expect(Exit.isFailure(argvOf("clear_retained", { topic: "--retain=false" }))).toBe(true)
    expect(argvOf("otg", { args: ["secret", "list", "--config=site/ot-gateway.json"] })).toEqual(
      Exit.succeed(["secret", "list", "--config=site/ot-gateway.json"])
    )
    expect(Exit.isFailure(argvOf("otg", { args: ["secret", "set", "broker-password"] }))).toBe(true)
    const names = mcpTools.map((tool) => tool.name)
    expect(names).not.toContain("publish")
    expect(names.filter((name) => name.startsWith("secret"))).toEqual([])
  })

  it("mark write, making a point writable, changing or removing config, and stopping, restarting or upgrading the gateway, as the tools that may break something", () => {
    const changing = mcpTools.filter((tool) => tool.annotations.destructiveHint).map((tool) => tool.name)
    expect(changing).toEqual([
      // The exports write over the file they name with force.
      "gateways_export",
      "write",
      // With replace, a device of the list takes the place of one in the config.
      "import",
      "points_export",
      "devices_export",
      "topics_export",
      "points_allow_commands",
      "points_read_only",
      // It can move the broker the kept password goes to.
      "config_set",
      "config_remove",
      "config_undo",
      "report_send",
      "init",
      "clear_retained",
      // They run the folder named in place of the gateway there; with debug it takes no commands.
      "up",
      "start",
      "stop",
      "restart",
      "down",
      "upgrade"
    ])
  })

  it("exports devices, topics and gateways with the same format, output and force as points_export", () => {
    expect(argvOf("devices_export", { config: "site/ot-gateway.json", output: "~/Downloads/devices.csv" })).toEqual(
      Exit.succeed(["devices", "export", "site/ot-gateway.json", "--output=~/Downloads/devices.csv"])
    )
    expect(argvOf("topics_export", { format: "json", force: true })).toEqual(
      Exit.succeed(["topics", "export", "--format=json", "--force"])
    )
    expect(argvOf("gateways_export", { broker: "mqtt://broker:1883", wait: 3, output: "gateways.csv" })).toEqual(
      Exit.succeed(["gateways", "export", "--broker=mqtt://broker:1883", "--wait=3", "--output=gateways.csv"])
    )
    expect(Exit.isFailure(argvOf("topics_export", { format: "xml" }))).toBe(true)
  })

  it("config_set only checks unless told otherwise, and passes the value as JSON in a flag", () => {
    expect(argvOf("config_set", { key: "devices.meter.pollIntervalMs", value: 10_000 })).toEqual(
      Exit.succeed(["config", "set", "devices.meter.pollIntervalMs", "--value=10000", "--dry-run"])
    )
    // A text stays a text, digits and a leading - too.
    expect(argvOf("config_set", { key: "mqtt.clientId", value: "5000", dryRun: false })).toEqual(
      Exit.succeed(["config", "set", "mqtt.clientId", '--value="5000"'])
    )
    expect(
      argvOf("config_set", {
        key: "devices.meter.points.t.scaling",
        value: { offset: -40 },
        config: "a/ot-gateway.json"
      })
    ).toEqual(
      Exit.succeed([
        "config",
        "set",
        "devices.meter.points.t.scaling",
        '--value={"offset":-40}',
        "--config=a/ot-gateway.json",
        "--dry-run"
      ])
    )
    expect(argvOf("config_set", { key: "devices.meter.pollIntervalMs", unset: true })).toEqual(
      Exit.succeed(["config", "unset", "devices.meter.pollIntervalMs", "--dry-run"])
    )
    expect(Exit.isFailure(argvOf("config_set", { key: "--config=/etc/passwd", value: 1 }))).toBe(true)
    expect(argvOf("config_remove", { target: "meter/power" })).toEqual(
      Exit.succeed(["config", "remove", "meter/power", "--dry-run"])
    )
    expect(argvOf("config_undo", {})).toEqual(Exit.succeed(["config", "undo", "--dry-run"]))
    expect(argvOf("config_undo", { dryRun: false })).toEqual(Exit.succeed(["config", "undo"]))
  })

  it("points_allow_commands only checks unless told otherwise, and passes limits as flags, negative ones too", () => {
    expect(argvOf("points_allow_commands", { point: "heat-pump-1/setpoint", min: -5, max: 25 })).toEqual(
      Exit.succeed(["points", "allow-commands", "heat-pump-1/setpoint", "--min=-5", "--max=25", "--dry-run"])
    )
    expect(
      argvOf("points_allow_commands", { point: "plant/enable", config: "site/ot-gateway.json", dryRun: false })
    ).toEqual(Exit.succeed(["points", "allow-commands", "plant/enable", "site/ot-gateway.json"]))
    expect(Exit.isFailure(argvOf("points_allow_commands", { point: "--config=/etc/passwd" }))).toBe(true)
    // A dry run unless asked otherwise, as points_allow_commands is.
    expect(argvOf("points_read_only", { point: "heat-pump-1/setpoint" })).toEqual(
      Exit.succeed(["points", "read-only", "heat-pump-1/setpoint", "--dry-run"])
    )
    expect(argvOf("points_read_only", { point: "heat-pump-1/setpoint", dryRun: false })).toEqual(
      Exit.succeed(["points", "read-only", "heat-pump-1/setpoint"])
    )
  })

  it("passes up and upgrade's flags as flags", () => {
    expect(argvOf("up", { config: "site/ot-gateway.json", timeout: 60 })).toEqual(
      Exit.succeed(["up", "site/ot-gateway.json", "--timeout=60"])
    )
    expect(argvOf("upgrade", { check: true, to: "v0.16.0" })).toEqual(
      Exit.succeed(["upgrade", "--check", "--to=v0.16.0"])
    )
    expect(Exit.isFailure(argvOf("upgrade", { to: "--force" }))).toBe(true)
  })
})

describe("mcp server", () => {
  it.effect("answers initialize with the version asked for, or its newest", () =>
    Effect.gen(function* () {
      const messages = yield* serve(
        [
          request(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {} }),
          { jsonrpc: "2.0", method: "notifications/initialized" },
          request(2, "initialize", { protocolVersion: "1999-01-01" }),
          request(3, "ping")
        ],
        echo
      )
      expect(byId(messages, 1)).toMatchObject({
        result: {
          protocolVersion: "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "ot-gateway", version: "1.2.3" }
        }
      })
      expect(byId(messages, 2)).toMatchObject({ result: { protocolVersion: PROTOCOL_VERSIONS[0] } })
      expect(byId(messages, 3)).toEqual({ jsonrpc: "2.0", id: 3, result: {} })
      // The notification has no answer.
      expect(messages).toHaveLength(3)
    })
  )

  it.effect("serves the setup guide as a prompt, and offers prompts only when it has one", () =>
    Effect.gen(function* () {
      const setup: McpPrompt = { name: "setup", title: "Set up", description: "From nothing", text: "Run otg init." }
      const messages = yield* serve(
        [
          request(1, "initialize", { protocolVersion: "2025-06-18" }),
          request(2, "prompts/list"),
          request(3, "prompts/get", { name: "setup" }),
          request(4, "prompts/get", { name: "other" })
        ],
        echo,
        [setup]
      )
      expect(byId(messages, 1)).toMatchObject({ result: { capabilities: { tools: {}, prompts: {} } } })
      expect(byId(messages, 2)).toMatchObject({
        result: { prompts: [{ name: "setup", title: "Set up", description: "From nothing" }] }
      })
      expect(byId(messages, 3)).toMatchObject({
        result: { messages: [{ role: "user", content: { type: "text", text: "Run otg init." } }] }
      })
      expect(byId(messages, 4)).toMatchObject({ error: { code: -32602 } })
      const without = yield* serve([request(1, "initialize", { protocolVersion: "2025-06-18" })], echo)
      expect(byId(without, 1)).not.toMatchObject({ result: { capabilities: { prompts: {} } } })
    })
  )

  it.effect("reads the setup guide of this checkout without its frontmatter, and names the tools for MCP", () =>
    Effect.gen(function* () {
      const text = yield* readSetupGuide
      expect(text.startsWith("---")).toBe(false)
      expect(text).toContain("otg init")
      expect(withoutFrontmatter("---\nname: x\n---\n\nBody")).toBe("Body")
      expect(mcpPreface).toContain("discover_save")
      expect(argvOf("setup_guide", {})).toEqual(Exit.succeed(["guide", "setup", "--mcp"]))
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("lists the tools with their schemas and annotations", () =>
    Effect.gen(function* () {
      const messages = yield* serve([request(1, "tools/list")], echo)
      const listed = byId(messages, 1)
      expect(listed).toMatchObject({ result: { tools: expect.any(Array) } })
      const tools = Predicate.isObject(listed) && "result" in listed ? listed.result : undefined
      expect(tools).toMatchObject({
        tools: mcpTools.map((tool) => ({
          name: tool.name,
          inputSchema: tool.inputSchema,
          annotations: tool.annotations
        }))
      })
    })
  )

  it.effect("runs a tool as its command with --json, the JSON as structured content", () =>
    Effect.gen(function* () {
      const messages = yield* serve(
        [request(1, "tools/call", { name: "otg", arguments: { args: ["read", "room", "--timeout=5"] } })],
        echo
      )
      expect(byId(messages, 1)).toMatchObject({
        result: {
          isError: false,
          structuredContent: { ok: true, argv: ["read", "room", "--timeout=5", "--json"] }
        }
      })
    })
  )

  it.effect("answers wrong arguments as a tool error, and an unknown tool or method as a protocol error", () =>
    Effect.gen(function* () {
      const messages = yield* serve(
        [
          request(1, "tools/call", { name: "otg", arguments: { args: ["init", "."] } }),
          request(2, "tools/call", { name: "nope" }),
          request(3, "resources/list"),
          "not json",
          { jsonrpc: "1.0", id: 4, method: "ping" }
        ],
        echo
      )
      expect(byId(messages, 1)).toMatchObject({ result: { isError: true, structuredContent: { code: "usage" } } })
      expect(byId(messages, 2)).toMatchObject({ error: { code: -32_602 } })
      expect(byId(messages, 3)).toMatchObject({ error: { code: -32_601 } })
      expect(messages).toContainEqual({ jsonrpc: "2.0", id: null, error: { code: -32_700, message: "not JSON" } })
      expect(byId(messages, 4)).toMatchObject({ error: { code: -32_600 } })
    })
  )

  it.effect("stops a call the client cancels, and answers nothing for it", () =>
    Effect.gen(function* () {
      const messages = yield* serve(
        [
          request(1, "tools/call", { name: "otg", arguments: { args: ["status"] } }),
          { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } },
          request(2, "ping")
        ],
        () => Effect.never
      )
      expect(messages).toEqual([{ jsonrpc: "2.0", id: 2, result: {} }])
    })
  )

  it.effect("answers a call that failed as isError, with what the command printed", () =>
    Effect.gen(function* () {
      const messages = yield* serve([request(1, "tools/call", { name: "otg", arguments: { args: ["status"] } })], () =>
        Console.log("progress, not the result").pipe(
          Effect.andThen(printJson({ ok: false, code: "unreachable" })),
          Effect.andThen(Effect.fail("no"))
        )
      )
      expect(byId(messages, 1)).toMatchObject({
        result: { isError: true, structuredContent: { ok: false, code: "unreachable" } }
      })
    })
  )
})

describe("mcp server limits", () => {
  it.effect("cuts lines across chunks and drops one that is too long without keeping it", () =>
    Effect.gen(function* () {
      const lines = yield* Stream.make("ab", "c\r\nde", "fghij", "k\nxy\n", "z").pipe(
        boundedLines(4),
        Stream.runCollect
      )
      expect(lines.map((line) => (typeof line === "string" ? line : "TOO LONG"))).toEqual([
        "abc",
        "TOO LONG",
        "xy",
        "z"
      ])
    })
  )

  it.effect("refuses a second call under an id still running, and runs changing tools one at a time", () =>
    Effect.gen(function* () {
      let running = 0
      let most = 0
      const counting: RunCommand<never> = (argv) =>
        Effect.gen(function* () {
          running += 1
          most = Math.max(most, running)
          yield* Effect.yieldNow
          yield* Effect.yieldNow
          running -= 1
          yield* printJson({ ok: true, argv })
        })
      const messages = yield* serve(
        [
          request(1, "tools/call", { name: "import", arguments: { pointsList: "a.csv", dryRun: false } }),
          request(2, "tools/call", { name: "import", arguments: { pointsList: "b.csv", dryRun: false } }),
          request(2, "tools/call", { name: "import", arguments: { pointsList: "c.csv", dryRun: false } })
        ],
        counting
      )
      expect(most).toBe(1)
      expect(byId(messages, 1)).toMatchObject({ result: { isError: false } })
      expect(messages.filter((message) => Predicate.isObject(message) && "error" in message)).toHaveLength(1)
    })
  )
})

const run: RunCommand<NodeServices.NodeServices> = (argv) => runCli(argv)
const cli = <A, E>(effect: Effect.Effect<A, E, NodeServices.NodeServices>) =>
  effect.pipe(Effect.provide(NodeServices.layer))

describe("mcp tool calls through the CLI", () => {
  it.effect("contract: the command's JSON, and nothing but it", () =>
    cli(
      Effect.gen(function* () {
        const result = yield* runTool(run, ["contract", "health"], silent)
        expect(result.isError).toBe(false)
        expect(result.structuredContent).toMatchObject({ $id: expect.stringContaining("health.schema.json") })
      })
    )
  )

  it.effect("ends a result that is too long with a line that says it was cut", () =>
    Effect.gen(function* () {
      const result = yield* runTool(endless, ["events"], silent)
      expect(result.isError).toBe(true)
      const [content] = result.content
      expect(content?.text.length).toBeLessThan(MAX_RESULT_CHARS + 1_000)
      expect(content?.text).toContain('"code":"output-too-large"')
    })
  )

  it.effect("setup_guide: the guide, starting with which tool each command is; guide setup without --mcp too", () =>
    cli(
      Effect.gen(function* () {
        const result = yield* runTool(run, ["guide", "setup", "--mcp"], silent)
        expect(result.isError).toBe(false)
        expect(result.structuredContent).toMatchObject({
          ok: true,
          name: "setup",
          text: expect.stringMatching(/^You are talking to the ot-gateway MCP server/)
        })
        const plain = yield* runTool(run, ["guide", "setup"], silent)
        expect(plain.structuredContent).toMatchObject({ ok: true, text: expect.not.stringContaining("MCP server") })
      })
    )
  )

  it.effect("check: a config that is not there is an error with its code", () =>
    cli(
      Effect.gen(function* () {
        const result = yield* runTool(run, ["check", "no-such-config.json"], silent)
        expect(result.isError).toBe(true)
        expect(result.structuredContent).toMatchObject({ ok: false, code: "no-config" })
      })
    )
  )

  it.effect("a usage mistake the CLI finds is a JSON failure too", () =>
    cli(
      Effect.gen(function* () {
        const result = yield* runTool(run, ["status", "--no-such-flag"], silent)
        expect(result.isError).toBe(true)
        expect(result.structuredContent).toMatchObject({ ok: false, code: "usage" })
      })
    )
  )
})
