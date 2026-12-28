/**
 * The gateway's container may write its folder (config/), and the CLI works there as the person running it: a file
 * there counts only when it is one of the folder's own, the compose folder and the variables are the person's, and
 * the broker password goes where it is kept for.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { describe, expect, it } from "@effect/vitest"
import { Effect, FileSystem, type Scope } from "effect"
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { configPasswordHeld } from "../src/Broker.ts"
import { setConfigValue, undoConfig } from "../src/ConfigEdit.ts"
import { makeConfigStore } from "../src/ConfigStore.ts"
import { analyzeFolder } from "../src/DebugAnalyze.ts"
import { addNote } from "../src/DebugExport.ts"
import {
  composeFileVariables,
  DeployFailed,
  deployPaths,
  Docker,
  dockerEnv,
  type DockerResult,
  readableInContainer,
  restartsInBackground,
  up
} from "../src/Deploy.ts"
import { envSource, loadEnvFile } from "../src/EnvFile.ts"
import { composeTemplatePath } from "../src/Folder.ts"
import { runInit } from "../src/Init.ts"
import { loadConfig } from "../src/LoadConfig.ts"
import { ThroughMcp } from "../src/Output.ts"
import { appendOwnFile, ownFilesOnly } from "../src/SafeFile.ts"
import { bareLineOf, envFileWith, readEnvFile, writeEnvVariable } from "../src/Secret.ts"
import { servedWebRoot } from "../src/WebAssets.ts"

const run = <A, E>(effect: Effect.Effect<A, E, NodeServices.NodeServices | Scope.Scope>) =>
  effect.pipe(Effect.scoped, Effect.provide(NodeServices.layer))

const configText = (mqtt: Record<string, unknown> = {}) =>
  `${JSON.stringify({ site: "s", building: "b", mqtt: { url: "mqtt://broker:1883", ...mqtt }, devices: [] }, null, 2)}\n`

const held = (settings: Parameters<typeof configPasswordHeld>[0], env: Record<string, string>, file?: string) =>
  configPasswordHeld(settings, env, () => file)?.code

const asAgent = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.provideService(effect, ThroughMcp, true)

/** A gateway's folder as init writes it, and a file outside it that is the person's. */
const gatewayFolder = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped())
  const folder = join(root, "site")
  const config = join(folder, "config")
  mkdirSync(config, { recursive: true })
  writeFileSync(join(folder, "compose.yaml"), readFileSync(composeTemplatePath, "utf8"))
  writeFileSync(join(config, "ot-gateway.json"), configText())
  const outside = join(root, "mine.txt")
  writeFileSync(outside, "MINE=kept-aside\n")
  return { fs, root, folder, config, path: join(config, "ot-gateway.json"), outside }
})

describe("a folder's own files", () => {
  it.effect("are read, through a link that stays in the folder too, and nothing else is", () =>
    run(
      Effect.gen(function* () {
        const { fs, config, outside } = yield* gatewayFolder
        const own = ownFilesOnly(fs)
        const at = (name: string) => join(config, name)
        // A Kubernetes ConfigMap: the file is a link into a dated folder beside it.
        mkdirSync(at("..2026"))
        writeFileSync(at("..2026/a"), "a")
        symlinkSync("..2026/a", at("a"))
        expect(yield* own.readFileString(at("a"))).toBe("a")

        symlinkSync(outside, at("link"))
        const refused = yield* Effect.flip(own.readFileString(at("link")))
        expect(refused.reason._tag).toBe("PermissionDenied")
        expect(refused.message).not.toContain("kept-aside")
        expect((yield* Effect.flip(own.readFile(config))).reason._tag).not.toBe("NotFound")
        expect((yield* Effect.flip(own.readFileString(at("none")))).reason._tag).toBe("NotFound")

        yield* appendOwnFile(at("notes"), "one\n")
        yield* appendOwnFile(at("notes"), "two\n")
        expect(readFileSync(at("notes"), "utf8")).toBe("one\ntwo\n")
        yield* Effect.flip(appendOwnFile(at("link"), "more"))
        expect(readFileSync(outside, "utf8")).toBe("MINE=kept-aside\n")
        // A link to a file that is not there yet makes none.
        symlinkSync(`${outside}.new`, at("dangling"))
        yield* Effect.flip(appendOwnFile(at("dangling"), "more"))
        expect(existsSync(`${outside}.new`)).toBe(false)
      })
    )
  )

  it.effect("are all that the config, its backup and the env file are read from", () =>
    run(
      Effect.gen(function* () {
        const { path, config, outside } = yield* gatewayFolder
        symlinkSync(outside, `${path}.bak`)
        expect((yield* Effect.flip(undoConfig(path, { dryRun: false }))).code).toBe("config-not-saved")
        const store = yield* makeConfigStore(path)
        yield* Effect.flip(store.previous)

        const env = join(config, "ot-gateway.env")
        symlinkSync(outside, env)
        yield* Effect.flip(readEnvFile(env))
        yield* Effect.flip(writeEnvVariable(env, "MQTT_PASSWORD", "x"))
        const variables: Record<string, string | undefined> = {}
        loadEnvFile(env, variables)
        expect(variables).toEqual({})
        // A file the person names themselves may be a link.
        loadEnvFile(env, variables, { followLinks: true })
        expect(variables).toEqual({ MINE: "kept-aside" })

        renameSync(path, join(config, "real.json"))
        symlinkSync(join(outside), path)
        yield* Effect.flip(store.read)
      })
    )
  )

  it.effect("are all a debug recording is read from and noted in", () =>
    run(
      Effect.gen(function* () {
        const { config, root, outside } = yield* gatewayFolder
        const recording = join(config, "debug", "2026-12-20-101500")
        mkdirSync(recording, { recursive: true })
        writeFileSync(join(recording, "manifest.json"), "{}")
        symlinkSync(outside, join(recording, "notes.ndjson"))
        yield* Effect.flip(addNote(join(config, "debug"), "unplugged the router"))
        expect(readFileSync(outside, "utf8")).toBe("MINE=kept-aside\n")
        yield* Effect.flip(analyzeFolder(recording))

        const elsewhere = join(root, "elsewhere")
        mkdirSync(elsewhere)
        writeFileSync(join(elsewhere, "manifest.json"), "{}")
        symlinkSync(elsewhere, join(config, "debug", "2026-12-21-101500"))
        expect(yield* Effect.flip(addNote(join(config, "debug"), "x"))).toMatchObject({
          code: "debug-recording-missing"
        })
        expect(existsSync(join(elsewhere, "notes.ndjson"))).toBe(false)
      })
    )
  )

  it.effect("are not served as the status page", () =>
    run(
      Effect.gen(function* () {
        const { config, path, root } = yield* gatewayFolder
        const web = join(root, "web")
        mkdirSync(web)
        symlinkSync(config, join(root, "alias"))
        expect(yield* servedWebRoot(web, path)).toBe(web)
        expect(yield* servedWebRoot(config, path)).toBeUndefined()
        expect(yield* servedWebRoot(join(config, "page"), path)).toBeUndefined()
        expect(yield* servedWebRoot(join(root, "alias"), path)).toBeUndefined()
        expect(yield* servedWebRoot(root, path)).toBeUndefined()
      })
    )
  )
})

describe("the folder Compose runs", () => {
  it.effect("is the one above config/, however it is named, and never one inside it", () =>
    run(
      Effect.gen(function* () {
        const { folder, config, path } = yield* gatewayFolder
        for (const target of [folder, config, path]) {
          expect(yield* deployPaths(target)).toMatchObject({ folder, configFolder: config })
        }
        const inner = join(config, "other", "config")
        mkdirSync(inner, { recursive: true })
        writeFileSync(join(config, "other", "compose.yaml"), "name: other\n")
        writeFileSync(join(inner, "ot-gateway.json"), configText())
        expect(yield* Effect.flip(deployPaths(join(config, "other")))).toMatchObject({ code: "compose-config-name" })

        renameSync(path, join(config, "kept.json"))
        mkdirSync(join(path, "config"), { recursive: true })
        writeFileSync(join(path, "compose.yaml"), "name: other\n")
        writeFileSync(join(path, "config", "ot-gateway.json"), configText())
        for (const target of [folder, config, path]) {
          expect(yield* Effect.flip(deployPaths(target))).toMatchObject({ code: "compose-config-name" })
        }
      })
    )
  )

  it.effect("is not started with an env file that is a link", () =>
    run(
      Effect.gen(function* () {
        const { folder, config, outside } = yield* gatewayFolder
        symlinkSync(outside, join(config, "ot-gateway.env"))
        const calls: Array<string> = []
        const docker = Docker.of({
          run: (args) =>
            Effect.sync(() => {
              calls.push(args.join(" "))
              return { exitCode: 0, stdout: "", stderr: "" }
            })
        })
        const refused = yield* up(folder, {
          cli: "ot-gateway",
          platform: "linux",
          timeout: "1 second",
          cwd: folder,
          recreate: false
        }).pipe(Effect.provideService(Docker, docker), Effect.flip)
        expect(refused).toMatchObject({ code: "env-file-unusable" })
        expect(calls).toEqual([])
      })
    )
  )

  it.effect("restarts the background gateway unless Docker has a container of the folder", () =>
    run(
      Effect.gen(function* () {
        const { folder } = yield* gatewayFolder
        const restarts = (recorded: boolean, answer: Partial<DockerResult> | DeployFailed, platform = "linux") =>
          restartsInBackground(folder, {
            cli: "ot-gateway",
            platform,
            timeout: "1 second",
            cwd: folder,
            recorded
          }).pipe(
            Effect.provideService(
              Docker,
              Docker.of({
                run: () =>
                  answer instanceof DeployFailed
                    ? Effect.fail(answer)
                    : Effect.succeed({ exitCode: 0, stdout: "", stderr: "", ...answer })
              })
            )
          )
        expect(yield* restarts(false, {})).toBe(false)
        expect(yield* restarts(true, {})).toBe(true)
        expect(yield* restarts(true, new DeployFailed({ code: "docker-missing", message: "no docker" }))).toBe(true)
        for (const answer of [{ stdout: "3f2a\n" }, { exitCode: 1, stderr: "permission denied" }]) {
          expect(yield* Effect.flip(restarts(true, answer))).toMatchObject({ code: "already-running" })
        }
        rmSync(join(folder, "compose.yaml"))
        expect(yield* restarts(true, { stdout: "3f2a\n" })).toBe(true)
        expect(yield* restarts(false, {})).toBe(false)
        expect(yield* restarts(false, {}, "darwin")).toBe(true)
      })
    )
  )

  it("knows whether user 1000 in the container may read the env file", () => {
    expect(readableInContainer({ uid: 1000, gid: 1000, mode: 0o600 })).toBe(true)
    expect(readableInContainer({ uid: 0, gid: 0, mode: 0o600 })).toBe(false)
    expect(readableInContainer({ uid: 1001, gid: 1000, mode: 0o640 })).toBe(true)
    expect(readableInContainer({ uid: 1001, gid: 1001, mode: 0o640 })).toBe(false)
    expect(readableInContainer({ uid: 1001, gid: 1001, mode: 0o644 })).toBe(true)
  })

  it("gives docker its own variables and those compose.yaml names, and no other of the shell's", () => {
    const shell = {
      PATH: "/usr/bin",
      HOME: "/home/pi",
      DOCKER_HOST: "ssh://pi",
      https_proxy: "http://proxy:3128",
      OT_GATEWAY_TAG: "v1.0.0",
      GITHUB_TOKEN: "secret",
      SITE_LABEL: "a",
      GIVEN: "b",
      EMPTY: "c",
      COMMENTED: "d"
    }
    const named = composeFileVariables(
      "# ${COMMENTED}\nservices:\n  a:\n    labels: [\"${SITE_LABEL:-x}\", '$${ESCAPED}']\n    environment:\n      - GIVEN\n      EMPTY:\n"
    )
    expect([...named].toSorted()).toEqual(["EMPTY", "GIVEN", "SITE_LABEL"])
    const { GITHUB_TOKEN: _token, COMMENTED: _commented, ...kept } = shell
    expect(dockerEnv(shell, named)).toEqual(kept)
  })

  it("leaves the env file to the gateway in the release's compose.yaml, and pins what loads code", () => {
    const compose = readFileSync(composeTemplatePath, "utf8")
    expect(compose).not.toMatch(/^\s*env_file:/m)
    expect(compose).toContain("OT_GATEWAY_ENV_FILE: /etc/ot-gateway/ot-gateway.env")
    for (const name of ["PATH", "OPENSSL_CONF", "NODE_OPTIONS", "LD_PRELOAD"]) {
      expect(compose).toMatch(new RegExp(`^      ${name}: `, "m"))
    }
  })
})

describe("an env file's lines", () => {
  it("are replaced in the form Compose reads with a colon too, and a name alone is found", () => {
    expect(envFileWith("A=1\nMQTT_PASSWORD: old\nMQTT_PASSWORD=older\n", "MQTT_PASSWORD", "new")).toBe(
      "A=1\nMQTT_PASSWORD=new\n"
    )
    expect(bareLineOf("A=1\nMQTT_PASSWORD\n", "MQTT_PASSWORD")).toBe(2)
    expect(bareLineOf("# MQTT_PASSWORD\nMQTT_PASSWORD=\nMQTT_PASSWORD_2\n", "MQTT_PASSWORD")).toBeUndefined()
  })
})

describe("the broker password", () => {
  it.effect("of a config goes out from its own env file, or a variable of the shell meant for it", () =>
    run(
      Effect.gen(function* () {
        const { path, config, folder, root } = yield* gatewayFolder
        const settingsWith = (passwordEnv: string) =>
          Effect.map(
            Effect.andThen(
              Effect.sync(() => writeFileSync(path, configText({ username: "u", passwordEnv }))),
              loadConfig(path)
            ),
            (loaded) => loaded.mqtt
          )
        const usual = yield* settingsWith("MQTT_PASSWORD")
        const other = yield* settingsWith("DEPLOY_TOKEN")
        const env = { MQTT_PASSWORD: "p", DEPLOY_TOKEN: "t" }
        expect(held(usual, env)).toBeUndefined()
        expect(held(other, {})).toBeUndefined()
        expect(held(other, env)).toBe("broker-password-held")
        expect(held(other, { ...env, OT_GATEWAY_BROKER_URL: "mqtt://broker:1883" })).toBeUndefined()
        expect(held(other, { ...env, OT_GATEWAY_BROKER_URL: "mqtt://elsewhere:1883" })).toBe("broker-password-held")

        for (const beside of [join(config, "ot-gateway.env"), join(folder, "ot-gateway.env")]) {
          expect(held(other, env, beside)).toBeUndefined()
        }
        const foreign = join(root, "another", "config", "ot-gateway.env")
        expect(held(usual, env, foreign)).toBe("broker-password-held")
        expect(held(usual, { ...env, OT_GATEWAY_ENV_FILE: foreign }, foreign)).toBeUndefined()
      })
    )
  )

  it.effect(
    "is the file's in a process that has it from the CLI that started it, and a secret set keeps its group",
    () =>
      run(
        Effect.gen(function* () {
          const { config } = yield* gatewayFolder
          const file = join(config, "ot-gateway.env")
          writeFileSync(file, "SITE_PASSWORD=p\nOTHER=file\n", { mode: 0o640 })
          const env: Record<string, string | undefined> = { SITE_PASSWORD: "p", OTHER: "shell" }
          loadEnvFile(file, env)
          expect(envSource("SITE_PASSWORD", env)).toBe(file)
          expect(envSource("OTHER", env)).toBeUndefined()
          yield* writeEnvVariable(file, "SITE_PASSWORD", "q")
          expect(statSync(file).mode & 0o777).toBe(0o640)
        })
      )
  )

  it.effect("is not taken to another broker by an agent's init", () =>
    run(
      Effect.gen(function* () {
        const { path, config } = yield* gatewayFolder
        writeFileSync(join(config, "ot-gateway.env"), "MQTT_PASSWORD=p\n")
        const flags = { yes: true, force: true, username: "u", devices: "none", site: "s", building: "b" } as const
        const again = (broker: string) => runInit(path, { ...flags, broker, dryRun: true })
        expect(yield* asAgent(again("mqtt://broker:1883"))).toMatchObject({ mqtt: { url: "mqtt://broker:1883" } })
        expect((yield* Effect.flip(asAgent(again("mqtt://elsewhere:1883"))))._tag).toBe("InitError")
        expect(yield* again("mqtt://elsewhere:1883")).toMatchObject({ mqtt: { url: "mqtt://elsewhere:1883" } })
      })
    )
  )

  it.effect("is each folder's own when one process reads two", () =>
    run(
      Effect.gen(function* () {
        const { root } = yield* gatewayFolder
        const file = (name: string, text: string) => {
          const path = join(root, name)
          writeFileSync(path, text)
          return path
        }
        const a = file("a.env", "MQTT_PASSWORD=a\n")
        const b = file("b.env", "MQTT_PASSWORD=b\n")
        const named = file("named.env", "OTHER=n\n")
        const env: Record<string, string | undefined> = { SHELL_ONLY: "s" }
        loadEnvFile(named, env)
        loadEnvFile(a, env)
        loadEnvFile(b, env)
        expect(env["MQTT_PASSWORD"]).toBe("a")
        loadEnvFile(file("b.env", "MQTT_PASSWORD=b\nOTHER=b\nSHELL_ONLY=b\n"), env, { overOthersBut: named })
        expect(env).toMatchObject({ MQTT_PASSWORD: "b", OTHER: "n", SHELL_ONLY: "s" })
      })
    )
  )

  it.effect("is not moved to another broker by an agent, and is by a person", () =>
    run(
      Effect.gen(function* () {
        const { path } = yield* gatewayFolder
        writeFileSync(path, configText({ username: "u", passwordEnv: "MQTT_PASSWORD" }))
        const set = (key: string, value: string) => setConfigValue(path, key, { set: value }, { dryRun: false })
        for (const [key, value] of [
          ["mqtt.url", "mqtt://elsewhere:1883"],
          ["mqtt.passwordEnv", "DEPLOY_TOKEN"]
        ] as const) {
          expect(yield* Effect.flip(asAgent(set(key, value)))).toMatchObject({ code: "broker-password-held" })
        }
        // Nor by taking the variable out first.
        const unset = setConfigValue(path, "mqtt.passwordEnv", { unset: true }, { dryRun: false })
        expect(yield* Effect.flip(asAgent(unset))).toMatchObject({ code: "broker-password-held" })
        expect(yield* asAgent(set("site", "other"))).toMatchObject({ changed: true })
        const before = readFileSync(path, "utf8")
        expect(yield* set("mqtt.url", "mqtt://elsewhere:1883")).toMatchObject({ changed: true })
        // A config without devices leaves no .bak of its own.
        writeFileSync(`${path}.bak`, before)
        expect(yield* Effect.flip(asAgent(undoConfig(path, { dryRun: false })))).toMatchObject({
          code: "broker-password-held"
        })
      })
    )
  )
})
