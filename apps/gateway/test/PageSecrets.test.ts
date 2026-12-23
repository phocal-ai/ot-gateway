/**
 * The gateway's secrets: the folder's env file wins over the environment for the broker password at start, a
 * password set from the page is read at once, and taking it back leaves the file and the memory as before.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { describe, expect, it } from "@effect/vitest"
import { Config, ConfigProvider, Effect, FileSystem, Option, Redacted } from "effect"
import { editToken } from "../src/EditGuard.ts"
import { pagePassword } from "../src/PageLogin.ts"
import { makePageSecrets } from "../src/PageSecrets.ts"

const VARIABLE = "MQTT_PASSWORD"

const read = (provider: ConfigProvider.ConfigProvider) =>
  Config.option(Config.String(VARIABLE)).pipe(
    Effect.provideService(ConfigProvider.ConfigProvider, provider),
    Effect.map(Option.getOrUndefined)
  )

/** A gateway folder with `env` as its ot-gateway.env, and a process environment of `environment`. */
const folderWith = (env: string | undefined, environment: Record<string, string>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const folder = yield* fs.makeTempDirectoryScoped()
    const file = `${folder}/ot-gateway.env`
    if (env !== undefined) yield* fs.writeFileString(file, env)
    const secrets = yield* makePageSecrets({
      configPath: `${folder}/ot-gateway.json`,
      passwordVariable: VARIABLE
    }).pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnvRecord(environment)))
    return { fs, file, secrets }
  })

describe("PageSecrets", () => {
  it.effect("reads the folder's password over the one the process started with", () =>
    Effect.gen(function* () {
      const stale = yield* folderWith(`${VARIABLE}=new\n`, { [VARIABLE]: "old" })
      expect(yield* read(stale.secrets.provider)).toBe("new")
      // An empty variable, as a container gets it from the line `init` writes, is no password either.
      const empty = yield* folderWith(`${VARIABLE}='n e w'\n`, { [VARIABLE]: "" })
      expect(yield* read(empty.secrets.provider)).toBe("n e w")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("keeps the environment's for a hand-written line that not every reader reads the same", () =>
    Effect.gen(function* () {
      // Compose passes abc#123 here, Node's parser reads abc: the environment is what the broker accepted.
      const comment = yield* folderWith(`${VARIABLE}=abc#123\n`, { [VARIABLE]: "abc#123" })
      expect(yield* read(comment.secrets.provider)).toBe("abc#123")
      const dollar = yield* folderWith(`${VARIABLE}=pa$HOME\n`, { [VARIABLE]: "pa/root" })
      expect(yield* read(dollar.secrets.provider)).toBe("pa/root")
      const double = yield* folderWith(`${VARIABLE}="a\\nb"\n`, { [VARIABLE]: "from-env" })
      expect(yield* read(double.secrets.provider)).toBe("from-env")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("keeps the environment's when the file has none", () =>
    Effect.gen(function* () {
      const none = yield* folderWith(undefined, { [VARIABLE]: "old" })
      expect(yield* read(none.secrets.provider)).toBe("old")
      const blank = yield* folderWith(`${VARIABLE}=\nTZ=Europe/Vienna\n`, { [VARIABLE]: "old" })
      expect(yield* read(blank.secrets.provider)).toBe("old")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("reads the page's own secrets from the file over the environment, and an emptied line as not set", () =>
    Effect.gen(function* () {
      const { secrets } = yield* folderWith(`OT_GATEWAY_PAGE_PASSWORD=new-password\nOT_GATEWAY_EDIT_TOKEN=\n`, {
        OT_GATEWAY_PAGE_PASSWORD: "old-password",
        OT_GATEWAY_EDIT_TOKEN: "an-old-token-long-enough"
      })
      const provided = Effect.provideService(ConfigProvider.ConfigProvider, secrets.provider)
      expect(Option.map(yield* provided(pagePassword), Redacted.value)).toEqual(Option.some("new-password"))
      expect(yield* provided(editToken)).toEqual(Option.none())
      // A file without the lines leaves what the environment (systemd, `environment:` in compose) sets.
      const other = yield* folderWith("TZ=UTC\n", { OT_GATEWAY_PAGE_PASSWORD: "old-password" })
      const kept = yield* pagePassword.pipe(
        Effect.provideService(ConfigProvider.ConfigProvider, other.secrets.provider)
      )
      expect(Option.isSome(kept)).toBe(true)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("sets a password for the next read, and in the file only when it is kept", () =>
    Effect.gen(function* () {
      const text = (value: string) => `# The MQTT broker password.\n${VARIABLE}=${value}\nTZ=UTC\n`
      const { fs, file, secrets } = yield* folderWith(text("before"), {})
      const held = yield* secrets.set(VARIABLE, "first")
      expect(yield* read(secrets.provider)).toBe("first")
      expect(yield* fs.readFileString(file)).toBe(text("before"))
      yield* held.restore
      // Twice is once.
      yield* held.restore
      expect(yield* read(secrets.provider)).toBe("before")
      expect(yield* fs.readFileString(file)).toBe(text("before"))
      const second = yield* secrets.set(VARIABLE, "second")
      yield* second.clearKept()
      expect(yield* fs.readFileString(file)).toBe(text(""))
      yield* second.keep
      expect(yield* fs.readFileString(file)).toBe(text("second"))
      expect(yield* read(secrets.provider)).toBe("second")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("leaves a file someone else changed since, and refuses what no env file spells", () =>
    Effect.gen(function* () {
      const { fs, file, secrets } = yield* folderWith(undefined, {})
      const held = yield* secrets.set(VARIABLE, "typed")
      yield* fs.writeFileString(file, `${VARIABLE}=by-hand\n`)
      yield* held.clearKept({ ifUnchanged: true })
      expect(yield* fs.readFileString(file)).toBe(`${VARIABLE}=by-hand\n`)
      const refused = yield* secrets.set(VARIABLE, "it's").pipe(Effect.flip)
      expect(refused.code).toBe("secret-not-writable")
      expect((yield* secrets.set(VARIABLE, "").pipe(Effect.flip)).code).toBe("secret-empty")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )
})
