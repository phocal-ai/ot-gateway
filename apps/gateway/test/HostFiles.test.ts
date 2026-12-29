/**
 * What the CLI and the gateway read and write beside the config, a folder the gateway's container may write too:
 * whose variables an env file sets, where the databases may be, when a broker password reaches the file, and what is
 * cleared on the broker.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as NodeSocketServer from "@effect/platform-node/NodeSocketServer"
import { describe, expect, it } from "@effect/vitest"
import { type ConfigChange, ConfigApplyFailed, type HistorySeries } from "@ot-gateway/api"
import { parseConfig, readCertificateFile } from "@ot-gateway/core"
import { makeBrokerControl, publishToSubscribers, serveMqtt } from "@ot-gateway/mqtt"
import { Effect, type Scope } from "effect"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, truncateSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { makeConfigEditor } from "../src/ConfigEditor.ts"
import { certificateIssues } from "../src/ConfigPaths.ts"
import { etagOf } from "../src/ConfigStore.ts"
import { dropOtherFolders, loadEnvFile } from "../src/EnvFile.ts"
import { composeFolderOf } from "../src/Folder.ts"
import { gapsOf } from "../src/HistoryReport.ts"
import { runInit } from "../src/Init.ts"
import { ownLeftover } from "../src/Leftover.ts"
import { csvLine, withoutFormulaGuard } from "../src/Csv.ts"
import { databasePathHeld, loadConfig } from "../src/LoadConfig.ts"
import { makePageSecrets } from "../src/PageSecrets.ts"
import { devicesFromPointsList } from "../src/PointsList.ts"
import { writeEnvVariable } from "../src/Secret.ts"

const run = <A, E>(effect: Effect.Effect<A, E, NodeServices.NodeServices | Scope.Scope>) =>
  effect.pipe(Effect.scoped, Effect.provide(NodeServices.layer))

const folder = () => realpathSync(mkdtempSync(join(tmpdir(), "ot-gateway-host-")))

const configText = (more: Record<string, unknown> = {}, mqtt: Record<string, unknown> = {}) =>
  JSON.stringify({ site: "s", building: "b", mqtt: { url: "mqtt://broker:1883", ...mqtt }, devices: [], ...more })

const login = { username: "u", passwordEnv: "MQTT_PASSWORD" }

const withCa = (caFile: string) => parseConfig(configText({}, { url: "mqtts://broker", tls: { caFile } }))

const meta = (gateway: string) => JSON.stringify({ gateway })

const series = (from: number, to: number): HistorySeries => ({
  device: "d",
  point: "p",
  from,
  to,
  stepMs: 1,
  resolution: "read",
  buckets: []
})

describe("an env file", () => {
  it("takes a variable back when it no longer says it, and leaves the shell's", () => {
    const file = join(folder(), "ot-gateway.env")
    const env: Record<string, string | undefined> = { SHELL_ONLY: "s" }
    writeFileSync(file, "OT_GATEWAY_EDIT_TOKEN=token\nMQTT_PASSWORD=p\nSHELL_ONLY=f\n")
    loadEnvFile(file, env)
    expect(env).toEqual({ SHELL_ONLY: "s", OT_GATEWAY_EDIT_TOKEN: "token", MQTT_PASSWORD: "p" })
    writeFileSync(file, "OT_GATEWAY_EDIT_TOKEN=\nMQTT_PASSWORD=q\n")
    loadEnvFile(file, env)
    expect(env).toEqual({ SHELL_ONLY: "s", MQTT_PASSWORD: "q" })
  })

  it("does not say who the person is, where their login came from or where the databases go", () => {
    const file = join(folder(), "ot-gateway.env")
    const env: Record<string, string | undefined> = {}
    const names = ["SSH_CONNECTION", "USER", "LOGNAME", "GITHUB_TOKEN", "npm_config_registry", "OT_GATEWAY_DATA_DIR"]
    writeFileSync(file, [...names.map((name) => `${name}=x`), "SITE_PASSWORD=p"].join("\n"))
    loadEnvFile(file, env)
    expect(env).toEqual({ SITE_PASSWORD: "p" })
    // The shell's own, also when the file says the same.
    const shell: Record<string, string | undefined> = { USER: "x" }
    loadEnvFile(file, shell)
    dropOtherFolders(folder(), composeFolderOf, shell)
    expect(shell).toEqual({ USER: "x" })
  })

  it("of one gateway is not another's", () => {
    const root = folder()
    const file = (site: string) => {
      mkdirSync(join(root, site, "config"), { recursive: true })
      const path = join(root, site, "config", "ot-gateway.env")
      writeFileSync(path, `${site.toUpperCase()}_PASSWORD=p\nMQTT_PASSWORD=${site}\n`)
      return path
    }
    const env: Record<string, string | undefined> = { SHELL_ONLY: "s" }
    const [a, b] = [file("a"), file("b")]
    loadEnvFile(a, env)
    dropOtherFolders(composeFolderOf(b), composeFolderOf, env)
    loadEnvFile(b, env)
    expect(env).toEqual({ SHELL_ONLY: "s", B_PASSWORD: "p", MQTT_PASSWORD: "b" })
    // The gateway's own folder, and the file OT_GATEWAY_ENV_FILE names, stay.
    dropOtherFolders(composeFolderOf(b), composeFolderOf, env)
    env["OT_GATEWAY_ENV_FILE"] = b
    dropOtherFolders(composeFolderOf(a), composeFolderOf, env)
    expect(env["MQTT_PASSWORD"]).toBe("b")
  })

  it.live("keeps every one of several writes at once", () =>
    run(
      Effect.gen(function* () {
        const file = join(folder(), "ot-gateway.env")
        const names = Array.from({ length: 8 }, (_, index) => `SECRET_${index}`)
        yield* Effect.forEach(names, (name) => writeEnvVariable(file, name, "x"), { concurrency: "unbounded" })
        expect(readFileSync(file, "utf8").trim().split("\n").toSorted()).toEqual(names.map((name) => `${name}=x`))
      })
    )
  )
})

describe("a config file", () => {
  it.effect("that is a pipe or far too large is an error, not a wait", () =>
    run(
      Effect.gen(function* () {
        const root = folder()
        const pipe = join(root, "pipe.json")
        execFileSync("mkfifo", [pipe])
        expect((yield* Effect.flip(loadConfig(pipe))).message).toContain("not a regular file")
        const large = join(root, "large.json")
        writeFileSync(large, "")
        truncateSync(large, 65 * 1024 * 1024)
        expect((yield* Effect.flip(loadConfig(large))).message).toContain("larger than 64 MB")
        expect((yield* Effect.flip(readCertificateFile(pipe))).message).toContain("not a regular file")
        expect((yield* Effect.flip(readCertificateFile(large))).message).toContain("larger than 1 MB")
      })
    )
  )

  it("keeps its databases in its folder, or in the one the person's OT_GATEWAY_DATA_DIR names", () => {
    const root = folder()
    const config = join(root, "site", "config")
    const data = join(root, "data")
    mkdirSync(config, { recursive: true })
    mkdirSync(data)
    const path = join(config, "ot-gateway.json")
    const held = (database: string, dataFolder?: string) =>
      databasePathHeld({ buffer: { path: database, maxRows: 1 } }, path, dataFolder)?.message
    expect(held(join(config, "buffer.sqlite"))).toBeUndefined()
    expect(held(join(config, "data", "buffer.sqlite"))).toBeUndefined()
    expect(held(":memory:")).toBeUndefined()
    expect(held(join(data, "buffer.sqlite"))).toContain("is outside")
    expect(held(`file:${join(config, "buffer.sqlite")}`)).toContain("is outside")
    expect(held(join(data, "buffer.sqlite"), data)).toBeUndefined()
    symlinkSync(data, join(config, "elsewhere"))
    expect(held(join(config, "elsewhere", "buffer.sqlite"))).toContain("is outside")
    symlinkSync(join(data, "mine"), join(config, "buffer.sqlite-wal"))
    expect(held(join(config, "buffer.sqlite"))).toContain("is a link")
    // The outbox the gateway opens beside it for a public test broker.
    symlinkSync(join(data, "mine"), join(config, "other.sqlite-public-broker"))
    expect(held(join(config, "other.sqlite"))).toContain("is a link")
  })

  it.effect("names certificates the gateway runs with or in its folder, from the page", () =>
    Effect.gen(function* () {
      const running = yield* withCa("/etc/ssl/site-ca.pem")
      const issues = (candidate: typeof running) => certificateIssues(candidate, candidate, running)
      for (const fine of ["/etc/ssl/site-ca.pem", "certs/ca.pem", "./ca.pem", "certs/gerät (1).pem"]) {
        expect(issues(yield* withCa(fine))).toEqual([])
      }
      for (const elsewhere of ["/etc/shadow", "../ca.pem", "certs/../../ca.pem", ".ssh/id", "C:\\ca.pem"]) {
        expect(issues(yield* withCa(elsewhere))).toMatchObject([{ path: ["mqtt", "tls", "caFile"] }])
      }
    })
  )
})

const change: ConfigChange = { summary: "broker", changes: ["broker"], restartNeeded: [] }

/** An editor over a folder whose gateway logs in, and what `apply` saw in the env file. */
const editorWith = (apply: (path: string) => Effect.Effect<ConfigChange, ConfigApplyFailed>) =>
  Effect.gen(function* () {
    const path = join(folder(), "ot-gateway.json")
    const env = join(path, "..", "ot-gateway.env")
    const text = configText({}, login)
    writeFileSync(path, text)
    writeFileSync(env, "MQTT_PASSWORD=before\n")
    const running = yield* parseConfig(text)
    const editor = yield* makeConfigEditor({
      file: { path, resolve: (config) => config },
      bindAddress: "127.0.0.1",
      running: () => running,
      secrets: yield* makePageSecrets({ configPath: path, passwordVariable: "MQTT_PASSWORD" }),
      apply: () => apply(path)
    })
    const moved = configText({}, { ...login, url: "mqtt://elsewhere:1883" })
    return { save: editor.save(moved, etagOf(text), "typed"), env, path, text }
  })

const failed = new ConfigApplyFailed({ message: "did not start" })

describe("a broker password from the page", () => {
  it.live("is in the env file once the config it is for runs, not before", () =>
    run(
      Effect.gen(function* () {
        let during = ""
        const { save, env } = yield* editorWith((path) =>
          Effect.sync(() => {
            during = readFileSync(join(path, "..", "ot-gateway.env"), "utf8")
            return change
          })
        )
        yield* save
        expect(during).toBe("MQTT_PASSWORD=before\n")
        expect(readFileSync(env, "utf8")).toBe("MQTT_PASSWORD=typed\n")
      })
    )
  )

  it.live("leaves the one before when the config does not start", () =>
    run(
      Effect.gen(function* () {
        const { save, env, path, text } = yield* editorWith(() => Effect.fail(failed))
        yield* Effect.flip(save)
        expect(readFileSync(env, "utf8")).toBe("MQTT_PASSWORD=before\n")
        expect(readFileSync(path, "utf8")).toBe(text)
      })
    )
  )

  it.live("leaves none when the file still names the other broker after a config that did not start", () =>
    run(
      Effect.gen(function* () {
        const edited = configText({ site: "edited" }, { ...login, url: "mqtt://elsewhere:1883" })
        const { save, env, path } = yield* editorWith((file) =>
          Effect.andThen(
            Effect.sync(() => writeFileSync(file, edited)),
            Effect.fail(failed)
          )
        )
        yield* Effect.flip(save)
        expect(readFileSync(path, "utf8")).toBe(edited)
        expect(readFileSync(env, "utf8")).toBe("MQTT_PASSWORD=\n")
      })
    )
  )
})

describe("init --force", () => {
  const flags = { yes: true, force: true, username: "u", devices: "none", site: "s", building: "b" } as const

  it.live("keeps the config before as .bak, and empties a password kept for another broker", () =>
    run(
      Effect.gen(function* () {
        const root = folder()
        const [path, env] = [join(root, "ot-gateway.json"), join(root, "ot-gateway.env")]
        const before = configText(
          {
            devices: [
              {
                id: "d",
                protocol: "simulator",
                points: [{ id: "p", name: "P", waveform: "sine", min: 0, max: 1, periodSeconds: 60 }]
              }
            ]
          },
          login
        )
        writeFileSync(path, before)
        writeFileSync(env, "MQTT_PASSWORD=p\nOTHER=o\n")
        yield* runInit(path, { ...flags, broker: "mqtt://broker:1883" })
        expect(readFileSync(env, "utf8")).toBe("MQTT_PASSWORD=p\nOTHER=o\n")
        expect(readFileSync(`${path}.bak`, "utf8")).toBe(before)
        yield* runInit(path, { ...flags, broker: "mqtt://elsewhere:1883" })
        expect(readFileSync(env, "utf8")).toBe("MQTT_PASSWORD=\nOTHER=o\n")
        expect(yield* loadConfig(path)).toMatchObject({ mqtt: { url: "mqtt://elsewhere:1883" } })
      })
    )
  )

  it.live("puts the password back when the config is not replaced", () =>
    run(
      Effect.gen(function* () {
        const root = folder()
        const [path, env] = [join(root, "ot-gateway.json"), join(root, "ot-gateway.env")]
        const before = configText({}, login)
        writeFileSync(path, before)
        writeFileSync(env, "MQTT_PASSWORD=p\nOTHER=o\n")
        // No place for the .bak: the save fails before it touches the config.
        mkdirSync(join(`${path}.bak`, "kept"), { recursive: true })
        yield* Effect.flip(runInit(path, { ...flags, broker: "mqtt://elsewhere:1883" }))
        expect(readFileSync(env, "utf8")).toBe("MQTT_PASSWORD=p\nOTHER=o\n")
        expect(readFileSync(path, "utf8")).toBe(before)
      })
    )
  )

  it.live("replaces no file that is not a gateway config", () =>
    run(
      Effect.gen(function* () {
        const path = join(folder(), "package.json")
        writeFileSync(path, "{}")
        const error = yield* Effect.flip(runInit(path, { ...flags, broker: "mqtt://broker:1883" }))
        expect(error.message).toContain("is not a gateway config")
        expect(readFileSync(path, "utf8")).toBe("{}")
      })
    )
  )
})

describe("a retained message an agent clears", () => {
  it.live("is one this gateway left behind", () =>
    run(
      Effect.gen(function* () {
        const control = makeBrokerControl()
        const server = yield* NodeSocketServer.make({ host: "127.0.0.1", port: 0 })
        yield* serveMqtt(server, control).pipe(Effect.forkScoped)
        const port = server.address._tag === "UnixPathAddress" ? 0 : server.address.port
        const path = join(folder(), "ot-gateway.json")
        const url = `mqtt://127.0.0.1:${port}`
        const point = { id: "power", name: "Power", waveform: "sine", min: 0, max: 1, periodSeconds: 60 }
        const devices = [{ id: "meter", protocol: "simulator", points: [point] }]
        writeFileSync(path, configText({ id: "main", site: "new", devices }, { url }))
        writeFileSync(`${path}.bak`, configText({ id: "main", site: "old" }, { url }))
        const config = yield* loadConfig(path)
        publishToSubscribers(control, {
          topic: "v1/new/b/gone/x/$meta",
          payload: meta("main"),
          qos: 1,
          retain: true
        })
        publishToSubscribers(control, {
          topic: "v1/old/b/meter/power/$meta",
          payload: meta("main"),
          qos: 1,
          retain: true
        })
        publishToSubscribers(control, {
          topic: "v1/new/b/theirs/x/$meta",
          payload: meta("other"),
          qos: 1,
          retain: true
        })
        const refused = (topic: string) =>
          ownLeftover(config, path, topic).pipe(
            Effect.flip,
            Effect.map((error) => error.message)
          )
        yield* ownLeftover(config, path, "v1/new/b/gone/x/$meta")
        yield* ownLeftover(config, path, "v1/old/b/meter/power/$meta")
        yield* ownLeftover(config, path, "v1/old/b/$gateway/main/health")
        expect(yield* refused("v1/new/b/theirs/x/$meta")).toContain("another gateway's")
        expect(yield* refused("v1/new/b/meter/power/$meta")).toContain("sends it again")
        expect(yield* refused("v1/new/b/$gateway/main/health")).toContain("keeps up to date")
        expect(yield* refused("v1/new/b/$gateway/other/health")).toContain("no $meta or health topic")
        expect(yield* refused("v1/third/b/meter/power/$meta")).toContain("outside this gateway's topic prefix")
        // On the broker the config left, everything the gateway kept there may go.
        const old = `${path}.bak`
        writeFileSync(old, configText({ id: "main", site: "old", devices }, { url }))
        writeFileSync(path, configText({ id: "main", site: "old", devices }, { url: "mqtt://elsewhere:1883" }))
        yield* ownLeftover(yield* loadConfig(old), old, "v1/old/b/meter/power/$meta")
        yield* ownLeftover(yield* loadConfig(old), old, "v1/old/b/$gateway/main/health")
        // The same for the file diff --against named.
        const against = join(path, "..", "old.json")
        writeFileSync(against, readFileSync(old))
        yield* ownLeftover(yield* loadConfig(against), against, "v1/old/b/meter/power/$meta")
        expect(yield* refused("home/lamp/config")).toContain("no $meta or health topic")
      })
    )
  )
})

describe("what comes from elsewhere", () => {
  it("reads back from a CSV as it was written, whatever it starts with", () => {
    const parts = ["\n", "\t", " ", "'", "=", "-", "1", ";", ",", '"', "a"]
    const pairs = parts.flatMap((a) => parts.map((b) => a + b))
    const fields = pairs.flatMap((a) => pairs.map((b) => `${a}${b}x`))
    const read = fields.map((field) => {
      // One field, quoted or not: what a reader has once the quotes are off.
      const line = csvLine([field])
      return withoutFormulaGuard(line.startsWith('"') ? line.slice(1, -1).replaceAll('""', '"') : line)
    })
    expect(read).toEqual(fields)
  })

  it("has no gaps to walk when its times are too large to count in", () => {
    expect(gapsOf(series(2 ** 60, 2 ** 60 + 4096))).toEqual([])
    expect(gapsOf(series(0, 3))).toEqual([{ from: 0, to: 3 }])
  })

  it.effect("is a points list only with a bounded header, and an error does not repeat what it does not know", () =>
    run(
      Effect.gen(function* () {
        const columns = Array.from({ length: 501 }, (_, index) => `c${index}`)
        const wide = [
          `device,point,${columns.join(",")}\n`,
          JSON.stringify([Object.fromEntries(columns.map((c) => [c, 1]))])
        ]
        for (const text of wide) {
          expect((yield* Effect.flip(devicesFromPointsList(text))).message).toContain("more than 500 columns")
        }
        const other = yield* Effect.flip(devicesFromPointsList("root:x:0:0,unit\n1,2\n"))
        expect(other.message).toContain("its header has unit and 1 column the list does not read")
        expect(other.message).not.toContain("root")
      })
    )
  )
})
