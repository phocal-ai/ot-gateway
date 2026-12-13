/**
 * The commands that work on files alone (the points list, the config, its secrets, profiles, the contract, the
 * codes), each run through the command line with its real flags: a flag wired to the wrong argument fails here.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { describe, expect, it } from "@effect/vitest"
import type { GatewayConfig } from "@ot-gateway/core"
import { Effect, Exit, FileSystem, Stream } from "effect"
import * as Stdio from "effect/Stdio"
import { fileURLToPath } from "node:url"
import { loadConfig } from "../src/LoadConfig.ts"
import { cli, cliJson, cliJsonFailure, readJson, record, records, strings } from "./support/Cli.ts"

const pointsCsv = fileURLToPath(new URL("../../../examples/points.csv", import.meta.url))
const edeFile = fileURLToPath(new URL("../../../examples/building.ede.csv", import.meta.url))

/** A folder with an empty config of site s, building b; its path and the config's. */
const folder = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.makeTempDirectoryScoped()
  const config = `${directory}/ot-gateway.json`
  yield* fs.writeFileString(
    config,
    JSON.stringify({
      site: "s",
      building: "b",
      mqtt: { url: "mqtt://127.0.0.1:1883", username: "gateway", passwordEnv: "MQTT_PASSWORD" },
      devices: []
    })
  )
  return { directory, config }
})

/** A folder whose config has the devices of examples/points.csv. */
const imported = Effect.gen(function* () {
  const paths = yield* folder
  yield* cliJson(["import", pointsCsv, paths.config])
  return paths
})

/** The ids of the config's devices, as the file has them now. */
const deviceIds = (path: string) => Effect.map(loadConfig(path), (config) => config.devices.map((device) => device.id))

/** A Modbus device's first holding register point: one that can be made writable. */
const holdingOf = (device: GatewayConfig["devices"][number]) =>
  device.protocol === "modbus-tcp" ? device.points.find((point) => point.table === "holding") : undefined

/** The first line of a CSV answer: its columns. */
const header = (answer: Record<string, unknown>) => String(answer["csv"]).split("\n")[0]

describe("points", () => {
  it.effect("template --protocol keeps one protocol's columns, and --json carries the same CSV", () =>
    Effect.gen(function* () {
      const modbus = yield* cliJson(["points", "template", "--protocol", "modbus"])
      const bacnet = yield* cliJson(["points", "template", "--protocol", "bacnet-ip"])
      const all = yield* cliJson(["points", "template"])
      expect(modbus).toMatchObject({ ok: true, protocol: "modbus" })
      expect(bacnet).toMatchObject({ ok: true, protocol: "bacnet" })
      expect(all).toMatchObject({ ok: true, protocol: "all" })
      expect(header(modbus)).toContain("register")
      expect(header(modbus)).not.toContain("object_type")
      expect(header(bacnet)).toContain("object_type")
      expect(header(bacnet)).not.toContain("register")
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("schema: --json, --brief --json and --json-schema are three answers", () =>
    Effect.gen(function* () {
      const full = yield* cli(["points", "schema", "--json"])
      const brief = yield* cli(["points", "schema", "--brief", "--json"])
      const jsonSchema = yield* cli(["points", "schema", "--json-schema"])
      expect(full.out).not.toEqual(brief.out)
      expect(jsonSchema.json()).toMatchObject({ $schema: expect.stringContaining("2020-12") })
      expect(full.json()).not.toHaveProperty("$schema")
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("from-ede reads the file, or the same text given with --text", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const fromFile = yield* cliJson(["points", "from-ede", edeFile])
      const fromText = yield* cliJson(["points", "from-ede", "-", "--text", yield* fs.readFileString(edeFile)])
      expect(fromFile).toMatchObject({ ok: true, csv: expect.stringContaining("Supply air temperature") })
      expect(fromText).toEqual(fromFile)
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("export: --protocol, --columns, --format and --output each change the list, --force writes over it", () =>
    Effect.gen(function* () {
      const { directory, config } = yield* imported
      const output = `${directory}/modbus.json`
      const answer = yield* cliJson([
        "points",
        "export",
        config,
        "--protocol",
        "modbus",
        "--columns",
        "all",
        "--format",
        "json",
        "--output",
        output
      ])
      expect(answer).toMatchObject({ ok: true, path: config, protocol: "modbus", columnSet: "all", format: "json" })
      expect(answer["output"]).toContain("modbus.json")
      expect(answer).not.toHaveProperty("rows")
      const fs = yield* FileSystem.FileSystem
      const rows = records(JSON.parse(yield* fs.readFileString(output)))
      expect(rows.length).toBe(answer["points"])
      expect(Object.keys(rows[0] ?? {})).toContain("topic")

      // The file is there: without --force nothing is written, with it the list is.
      const refused = yield* cliJsonFailure(["points", "export", config, "--output", output])
      expect(refused).toMatchObject({ ok: false, path: config })
      const forced = yield* cliJson(["points", "export", config, "--output", output, "--force"])
      expect(forced).toMatchObject({ ok: true, format: "csv", columnSet: "import" })

      const common = yield* cliJson(["points", "export", config, "--columns", "common"])
      expect(common).toMatchObject({ columnSet: "common", next: [] })
      expect(String(common["csv"]).split("\n")[0]).toContain("protocol")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("allow-commands writes the limits only without --dry-run, and read-only undoes it", () =>
    Effect.gen(function* () {
      const { config } = yield* imported
      const device = (yield* loadConfig(config)).devices.find((each) => holdingOf(each) !== undefined)
      const holding = device === undefined ? undefined : holdingOf(device)
      const target = `${device?.id}/${holding?.id}`

      const dry = yield* cliJson(["points", "allow-commands", target, config, "--min=15", "--max=25", "--dry-run"])
      expect(dry).toMatchObject({ ok: true, dryRun: true })
      expect(JSON.stringify(yield* readJson(config))).not.toContain('"writable":true')

      yield* cliJson(["points", "allow-commands", target, config, "--min", "15", "--max", "25"])
      const written = (yield* loadConfig(config)).devices.find((each) => each.id === device?.id)
      expect(written?.points.find((point) => point.id === holding?.id)).toMatchObject({
        writable: true,
        limits: { min: 15, max: 25 }
      })

      yield* cliJson(["points", "read-only", target, config, "--dry-run"])
      expect(JSON.stringify(yield* readJson(config))).toContain('"writable":true')
      yield* cliJson(["points", "read-only", target, config])
      expect(JSON.stringify(yield* readJson(config))).not.toContain('"writable":true')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )
})

describe("import", () => {
  it.effect(
    "adds the list's devices to the config named, only checks them with --dry-run, and --replace takes their place",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const { config } = yield* folder
        const dry = yield* cliJson(["import", pointsCsv, config, "--dry-run"])
        expect(dry).toMatchObject({ ok: true, dryRun: true, path: config })
        expect(yield* deviceIds(config)).toEqual([])

        const added = yield* cliJson(["import", pointsCsv, config])
        expect(added).toMatchObject({ ok: true, dryRun: false, path: config, replaced: [] })
        const ids = yield* deviceIds(config)
        expect(ids.length).toBeGreaterThan(0)

        // Again with --replace: the same devices take their place; without it, they are refused as there already.
        const again = yield* cliJsonFailure(["import", pointsCsv, config])
        expect(again).toMatchObject({ ok: false })
        const replaced = yield* cliJson(["import", pointsCsv, config, "--replace"])
        expect(strings(replaced["replaced"]).toSorted()).toEqual(ids.toSorted())

        // --text takes the list itself, with - for the file.
        const text = yield* fs.readFileString(pointsCsv)
        const fromText = yield* cliJson(["import", "-", config, "--text", text, "--dry-run", "--replace"])
        expect(fromText["points"]).toBe(added["points"])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )
})

describe("devices export and topics export", () => {
  it.effect("list the config's devices and topics, in the format and file the flags name", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { directory, config } = yield* imported
      const devices = yield* cliJson(["devices", "export", config, "--format", "json"])
      expect(devices).toMatchObject({ ok: true, path: config, format: "json" })
      expect(devices["count"]).toBe((yield* deviceIds(config)).length)

      const output = `${directory}/topics.csv`
      const topics = yield* cliJson(["topics", "export", config, "-o", output])
      expect(topics).toMatchObject({ ok: true, format: "csv" })
      expect(topics).not.toHaveProperty("rows")
      expect(yield* fs.readFileString(output)).toContain("s/b/")
      expect((yield* cliJsonFailure(["topics", "export", config, "-o", output]))["ok"]).toBe(false)
      expect(
        (yield* cliJson(["topics", "export", config, "-o", output, "--force", "--format", "json"]))["format"]
      ).toBe("json")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )
})

describe("config", () => {
  it.effect("get, set, unset, remove and undo work on the config --config names, and --dry-run writes nothing", () =>
    Effect.gen(function* () {
      const { config } = yield* imported
      const [first] = yield* deviceIds(config)
      const key = `devices.${first}.pollIntervalMs`

      const set = yield* cliJson(["config", "set", key, "12000", "--config", config, "--dry-run"])
      expect(set).toMatchObject({ ok: true, dryRun: true })
      expect(yield* cliJson(["config", "get", key, "--config", config])).toMatchObject({ value: 5000 })

      yield* cliJson(["config", "set", key, "12000", "--config", config])
      expect(yield* cliJson(["config", "get", key, "--config", config])).toMatchObject({ value: 12000 })
      // A value that starts with - goes in as --value; both forms at once are refused.
      const both = yield* cliJsonFailure(["config", "set", key, "1", "--value=2", "--config", config])
      expect(both).toMatchObject({ ok: false, code: "usage" })

      yield* cliJson(["config", "unset", key, "--config", config])
      expect(yield* cliJson(["config", "get", key, "--config", config])).not.toMatchObject({ value: 12000 })

      yield* cliJson(["config", "remove", String(first), "--config", config, "--dry-run"])
      expect(yield* deviceIds(config)).toContain(first)
      yield* cliJson(["config", "remove", String(first), "--config", config])
      expect(yield* deviceIds(config)).not.toContain(first)

      yield* cliJson(["config", "undo", "--config", config, "--dry-run"])
      expect(yield* deviceIds(config)).not.toContain(first)
      yield* cliJson(["config", "undo", "--config", config])
      expect(yield* deviceIds(config)).toContain(first)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )
})

describe("secret", () => {
  it.effect("sets a secret from stdin or --generate in the env file next to the config, and lists them by name", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { directory, config } = yield* folder
      const before = yield* cliJson(["secret", "list", config])
      expect(JSON.stringify(before)).not.toContain("hunter2")

      const piped = Stdio.layerTest({ stdin: Stream.make("hunter2\n").pipe(Stream.encodeText) })
      const set = yield* cliJson(["secret", "set", "broker-password", "--config", config]).pipe(Effect.provide(piped))
      expect(set).toMatchObject({ ok: true })
      expect(JSON.stringify(set)).not.toContain("hunter2")
      const env = yield* fs.readFileString(`${directory}/ot-gateway.env`)
      expect(env).toContain("hunter2")

      yield* cliJson(["secret", "set", "edit-token", "--generate", "--config", config])
      expect(yield* fs.readFileString(`${directory}/ot-gateway.env`)).toContain("OT_GATEWAY_EDIT_TOKEN=")

      // The config as the argument and as --config is the same list; two different ones are refused.
      const byFlag = yield* cliJson(["secret", "list", "--config", config])
      expect(yield* cliJson(["secret", "list", config])).toEqual(byFlag)
      expect(JSON.stringify(byFlag)).not.toContain("hunter2")
      expect(yield* cliJsonFailure(["secret", "list", config, "--config", `${directory}/other.json`])).toMatchObject({
        code: "usage"
      })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )
})

describe("profiles", () => {
  it.effect("list, show (and its alias get) and schema", () =>
    Effect.gen(function* () {
      const list = yield* cli(["profiles", "list", "--json"])
      const ids = records(JSON.parse(list.out.at(-1) ?? "[]")).map((profile) => profile["id"])
      expect(ids).toContain("eastron-sdm630")
      const shown = yield* cliJson(["profiles", "show", "eastron-sdm630"])
      expect(shown).toMatchObject({ id: "eastron-sdm630" })
      expect(yield* cliJson(["profiles", "get", "eastron-sdm630"])).toEqual(shown)
      expect(yield* cliJson(["profiles", "schema"])).toMatchObject({ dialect: "draft-2020-12" })
      expect(yield* cliJsonFailure(["profiles", "show", "no-such-profile"])).toMatchObject({ ok: false })
    }).pipe(Effect.provide(NodeServices.layer))
  )
})

describe("contract and explain", () => {
  it.effect("contract prints every message's schema, or the one named", () =>
    Effect.gen(function* () {
      const all = yield* cliJson(["contract"])
      const value = yield* cliJson(["contract", "value"])
      expect(record(all["schemas"])["value"]).toEqual(value)
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("explain gives one code, all of them, or the Markdown table", () =>
    Effect.gen(function* () {
      expect(yield* cliJson(["explain", "broker-unreachable"])).toMatchObject({ ok: true, code: "broker-unreachable" })
      const all = yield* cliJson(["explain"])
      expect(records(all["codes"]).length).toBeGreaterThan(10)
      const markdown = yield* cli(["explain", "--markdown"])
      expect(markdown.out.join("\n")).toContain("| `broker-unreachable` |")
      expect(yield* cliJsonFailure(["explain", "no-such-code"])).toMatchObject({ ok: false, asked: "no-such-code" })
    }).pipe(Effect.provide(NodeServices.layer))
  )
})

describe("diff --against", () => {
  it.effect("compares the config with the older file the flag names", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { directory, config } = yield* imported
      const old = `${directory}/old.json`
      yield* fs.copyFile(config, old)
      const [first] = yield* deviceIds(config)
      yield* cliJson(["config", "remove", String(first), "--config", config])
      const diff = yield* cliJson(["diff", config, "--against", old])
      expect(diff).toMatchObject({ ok: true, path: config })
      expect(JSON.stringify(diff)).toContain(String(first))
      // --against and --url ask two different things.
      const both = yield* cliJsonFailure(["diff", config, "--against", old, "--url", "http://127.0.0.1:1"])
      expect(both).toMatchObject({ code: "usage" })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )
})

describe("a mistake in a flag", () => {
  it.effect("is the CLI's error, not a run with the flag ignored", () =>
    Effect.gen(function* () {
      const run = yield* cli(["points", "template", "--protocol", "knx"])
      expect(Exit.isFailure(run.exit)).toBe(true)
    }).pipe(Effect.provide(NodeServices.layer))
  )
})
