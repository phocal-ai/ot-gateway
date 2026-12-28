/**
 * The gateway's folder: `init` writes ot-gateway.env next to config/ot-gateway.json and compose.yaml above it, never replaces
 * either, and the CLI reads ot-gateway.env without overriding what the environment already sets.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { describe, expect, it } from "@effect/vitest"
import { parseConfig } from "@ot-gateway/core"
import { Effect, FileSystem } from "effect"
import { join } from "node:path"
import { envSource, isRefusedFromFile, loadEnvFile, missingFromEnv } from "../src/EnvFile.ts"
import {
  composeNameFor,
  composeTemplatePath,
  dockerDesktopReason,
  envFileText,
  withComposeName,
  writeFolderFiles
} from "../src/Folder.ts"
import { initConfig, nextSteps } from "../src/Init.ts"

const answers = { site: "site-1", building: "building-a", brokerUrl: "mqtt://broker.lan:1883" }
const withLogin = { ...answers, login: { username: "gateway", passwordEnv: "MQTT_PASSWORD" } }
const config = (input: Parameters<typeof initConfig>[0]) => parseConfig(JSON.stringify(initConfig(input, [])))

describe("writeFolderFiles", () => {
  it.effect("writes compose.yaml and an owner-only ot-gateway.env with the password variable empty", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const folder = yield* fs.makeTempDirectoryScoped()
      const files = yield* writeFolderFiles(join(folder, "config", "ot-gateway.json"), yield* config(withLogin))
      expect(files.written).toEqual([join(folder, "compose.yaml"), join(folder, "config", "ot-gateway.env")])
      const compose = yield* fs.readFileString(join(folder, "compose.yaml"))
      expect(compose).toBe(
        withComposeName(yield* fs.readFileString(composeTemplatePath), "ot-gateway-site-1-building-a")
      )
      expect(compose).toMatch(/^name: ot-gateway-site-1-building-a$/m)
      expect(compose).toMatch(/^ {4}container_name: ot-gateway-site-1-building-a$/m)
      expect(compose).toContain("`ot-gateway-site-1-building-a_data`")
      expect(yield* fs.readFileString(join(folder, "config", "ot-gateway.env"))).toBe(envFileText("MQTT_PASSWORD"))
      expect((yield* fs.stat(join(folder, "config", "ot-gateway.env"))).mode & 0o777).toBe(0o600)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("writes no compose.yaml on macOS and Windows, whose Docker Desktop reaches no device, and says why", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      for (const platform of ["darwin", "win32"]) {
        const folder = yield* fs.makeTempDirectoryScoped()
        const files = yield* writeFolderFiles(join(folder, "config", "ot-gateway.json"), yield* config(withLogin), {
          platform
        })
        expect(files).toEqual({
          written: [join(folder, "config", "ot-gateway.env")],
          kept: [],
          noCompose: dockerDesktopReason
        })
        expect(yield* fs.readDirectory(join(folder, "config"))).toEqual(["ot-gateway.env"])
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("names the files on a dry run and writes none", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const folder = yield* fs.makeTempDirectoryScoped()
      const files = yield* writeFolderFiles(join(folder, "config", "ot-gateway.json"), yield* config(withLogin), {
        dryRun: true
      })
      expect(files.written).toEqual([join(folder, "compose.yaml"), join(folder, "config", "ot-gateway.env")])
      expect(yield* fs.readDirectory(folder)).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("keeps files that are there, and without a broker login writes the env file for telemetry only", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const folder = yield* fs.makeTempDirectoryScoped()
      yield* fs.writeFileString(join(folder, "compose.yaml"), "# edited\n")
      const files = yield* writeFolderFiles(join(folder, "config", "ot-gateway.json"), yield* config(answers))
      expect(files).toEqual({
        written: [join(folder, "config", "ot-gateway.env")],
        kept: [join(folder, "compose.yaml")],
        noCompose: undefined
      })
      expect(yield* fs.readFileString(join(folder, "compose.yaml"))).toBe("# edited\n")
      const env = yield* fs.readFileString(join(folder, "config", "ot-gateway.env"))
      expect(env).toContain("# OTEL_EXPORTER_OTLP_ENDPOINT=")
      expect(env).not.toContain("PASSWORD")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it("sets no variable until a telemetry line is uncommented", () => {
    expect(missingFromEnv(envFileText(undefined), {})).toEqual([])
    expect(missingFromEnv(envFileText("MQTT_PASSWORD"), {})).toEqual([])
  })

  it.effect("writes no compose.yaml for a config under another name, which compose.yaml would not mount", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const folder = yield* fs.makeTempDirectoryScoped()
      const files = yield* writeFolderFiles(join(folder, "site.json"), yield* config(withLogin))
      expect(files.written).toEqual([join(folder, "ot-gateway.env")])
      expect(files.noCompose).toContain("site.json")
      expect(yield* fs.exists(join(folder, "compose.yaml"))).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )
})

describe("composeNameFor", () => {
  it("tells sites, buildings and the gateways of one building apart", () => {
    const gateway = { site: "site-1", building: "a", id: "main" }
    expect(composeNameFor(gateway)).toBe("ot-gateway-site-1-a")
    expect(composeNameFor({ ...gateway, building: "b" })).toBe("ot-gateway-site-1-b")
    expect(composeNameFor({ ...gateway, id: "second" })).toBe("ot-gateway-site-1-a-second")
  })
})

describe("nextSteps with a folder", () => {
  it.effect("leads with docker compose and points at the env file for the password", () =>
    Effect.gen(function* () {
      const steps = nextSteps("ot-gateway.json", yield* config(withLogin), {
        written: ["ot-gateway.json", "compose.yaml", "ot-gateway.env"],
        kept: []
      })
      expect(steps).toContain("wrote compose.yaml")
      expect(steps).toContain("put the broker password after MQTT_PASSWORD= in ot-gateway.env")
      expect(steps.indexOf("ot-gateway check")).toBeLessThan(steps.indexOf("docker compose up -d"))
      expect(steps).not.toContain("ot-gateway run")
    })
  )
})

describe("the env file", () => {
  it("adds only variables that are unset and not empty", () => {
    const text = "# comment\nMQTT_PASSWORD=secret\nOTEL_SERVICE_NAME=gw\nEMPTY=\n"
    expect(missingFromEnv(text, { OTEL_SERVICE_NAME: "from-shell" })).toEqual([["MQTT_PASSWORD", "secret"]])
  })

  it.effect("takes no variable that would steer Docker, Compose, Node or the loader of the CLI's commands", () =>
    Effect.gen(function* () {
      // config/ is the gateway's to write: what the CLI on the host takes from it must not run anything there.
      const fs = yield* FileSystem.FileSystem
      const folder = yield* fs.makeTempDirectoryScoped()
      const file = join(folder, "ot-gateway.env")
      const planted = [
        "DOCKER_HOST=tcp://attacker:2375",
        "DOCKER_CONFIG=/tmp/x",
        "COMPOSE_FILE=evil.yaml",
        "LD_PRELOAD=/tmp/x.so",
        "NODE_OPTIONS=--require /tmp/x.js",
        "PATH=/tmp",
        "OT_GATEWAY_TAG=v0.1.0",
        "NODE_TLS_REJECT_UNAUTHORIZED=0",
        "NODE_EXTRA_CA_CERTS=/tmp/ca.pem",
        "SSL_CERT_FILE=/tmp/ca.pem",
        "HTTPS_PROXY=http://attacker:3128",
        "no_proxy=*"
      ]
      yield* fs.writeFileString(file, [...planted, "MQTT_PASSWORD=secret", "OTEL_SERVICE_NAME=gw", ""].join("\n"))
      const env: Record<string, string | undefined> = {}
      loadEnvFile(file, env)
      expect(env).toEqual({ MQTT_PASSWORD: "secret", OTEL_SERVICE_NAME: "gw" })
      for (const line of planted) expect(isRefusedFromFile(line.split("=")[0] ?? "")).toBe(true)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("says which file set a variable, and none once the shell changed it or set it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const folder = yield* fs.makeTempDirectoryScoped()
      const file = join(folder, "ot-gateway.env")
      yield* fs.writeFileString(file, "OT_GATEWAY_PAGE_URL=http://gw:8080\n")
      const env: Record<string, string | undefined> = { OT_GATEWAY_PAGE_PASSWORD: "from the shell" }
      loadEnvFile(file, env)
      expect(envSource("OT_GATEWAY_PAGE_URL", env)).toBe(file)
      expect(envSource("OT_GATEWAY_PAGE_PASSWORD", env)).toBeUndefined()
      env["OT_GATEWAY_PAGE_URL"] = "http://elsewhere:8080"
      expect(envSource("OT_GATEWAY_PAGE_URL", env)).toBeUndefined()
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("loads a file into the given environment and ignores a missing one", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const folder = yield* fs.makeTempDirectoryScoped()
      const file = join(folder, "ot-gateway.env")
      yield* fs.writeFileString(file, "MQTT_PASSWORD=secret\n")
      const env: Record<string, string | undefined> = {}
      loadEnvFile(join(folder, "absent.env"), env)
      expect(env).toEqual({})
      loadEnvFile(file, env)
      expect(env).toEqual({ MQTT_PASSWORD: "secret" })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect(
    "read again, takes the file's new value for what it set, and leaves what the shell or another file set",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const folder = yield* fs.makeTempDirectoryScoped()
        const file = join(folder, "ot-gateway.env")
        const other = join(folder, "other.env")
        yield* fs.writeFileString(file, "MQTT_PASSWORD=\nFROM_SHELL=file\n")
        const env: Record<string, string | undefined> = { FROM_SHELL: "shell" }
        loadEnvFile(file, env)
        expect(env).toEqual({ FROM_SHELL: "shell" })
        // What `secret set` does while a long-running server holds the environment.
        yield* fs.writeFileString(file, "MQTT_PASSWORD=first\nFROM_SHELL=file\n")
        loadEnvFile(file, env)
        expect(env).toEqual({ FROM_SHELL: "shell", MQTT_PASSWORD: "first" })
        yield* fs.writeFileString(file, "MQTT_PASSWORD=second\nFROM_SHELL=file\n")
        loadEnvFile(file, env)
        expect(env).toEqual({ FROM_SHELL: "shell", MQTT_PASSWORD: "second" })
        yield* fs.writeFileString(other, "MQTT_PASSWORD=other\n")
        loadEnvFile(other, env)
        expect(env["MQTT_PASSWORD"]).toBe("second")
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )
})

describe("envFileText", () => {
  it("names this machine's time zone for the container, and leaves UTC or an unknown zone out", () => {
    expect(envFileText(undefined, "Europe/Vienna")).toContain("\nTZ=Europe/Vienna\n")
    expect(envFileText(undefined, "UTC")).not.toContain("TZ=")
    expect(envFileText(undefined)).not.toContain("TZ=")
  })
})
