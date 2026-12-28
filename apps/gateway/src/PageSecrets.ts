/**
 * The broker password the status page sets, for a gateway that runs from a config file: written into the folder's
 * `ot-gateway.env` (as `ot-gateway secret set broker-password` does), and known to the running gateway at once.
 *
 * Effect's `Config` reads the environment as it was when the process first asked, so a variable set later is never
 * seen. The gateway therefore runs with a `ConfigProvider` of its own: the values set here first, then whatever
 * was there before (the environment). A value never leaves this module: `set` takes it, the provider hands it to
 * `Config.Redacted`, and nothing reads it back.
 *
 * At start, the folder's env file wins over the environment for the broker password, the page password and the edit
 * token. A container's environment is a copy of that file from the day the container was made, so after the page (or
 * `secret set`) wrote a new secret and the machine restarted, the environment still holds the old one, or the empty
 * one `init` wrote. A page password or edit token whose line is there and empty is not set. Only a line
 * in the form the gateway itself writes counts (plain or single-quoted), since that is what every reader of the file
 * reads the same way.
 */
import { Config, ConfigProvider, Context, Effect, type FileSystem, Option } from "effect"
import { dirname, join } from "node:path"
import { parseEnv } from "node:util"
import { EDIT_TOKEN_VARIABLE } from "./EditGuard.ts"
import { envFileName } from "./EnvFile.ts"
import { PAGE_PASSWORD_VARIABLE } from "./PageLogin.ts"
import {
  envFileValue,
  envFileWith,
  envValue,
  readEnvFile,
  SecretFailed,
  tryEnvFile,
  withEnvFileLock,
  writeEnvFile,
  writeEnvVariable
} from "./Secret.ts"

/**
 * A secret the running gateway uses, not yet in the env file: the file gets it once what it is for runs, so a gateway
 * that ends in between starts with the config and the secret from before.
 */
export interface HeldSecret {
  /** The gateway's memory as it was before the set. The file never changed. */
  readonly restore: Effect.Effect<void>
  /**
   * Empties the variable in the file, so whichever config the next start reads has no secret that was for the other.
   * With `ifUnchanged`, only while the file is as it was at the set: a secret someone set since stays.
   */
  readonly clearKept: (options?: { readonly ifUnchanged: boolean }) => Effect.Effect<void, SecretFailed>
  /** Writes the secret into the file. */
  readonly keep: Effect.Effect<void, SecretFailed>
}

export interface PageSecretsShape {
  /** The gateway's config provider: what was set here, then the one it started with. */
  readonly provider: ConfigProvider.ConfigProvider
  /** The env file secrets go into; undefined for a gateway without a config file (the demo, a test). */
  readonly file: string | undefined
  /**
   * Sets `variable` to `value` for every `Config` read from now on, once the env file is known to take it; `keep`
   * then writes it there.
   */
  readonly set: (variable: string, value: string) => Effect.Effect<HeldSecret, SecretFailed>
}

export class PageSecrets extends Context.Service<PageSecrets, PageSecretsShape>()("@ot-gateway/gateway/PageSecrets") {}

/** The longest broker password the page may send: MQTT's own limit is 65,535 bytes, a real one is far shorter. */
export const MAX_PASSWORD_LENGTH = 1024

export const makePageSecrets = Effect.fn("makePageSecrets")(function* (options: {
  /** The gateway's config file; its folder holds `ot-gateway.env`. */
  readonly configPath?: string | undefined
  /** The variable the running config's `mqtt.passwordEnv` names, when it names one. */
  readonly passwordVariable?: string | undefined
}) {
  const base = yield* ConfigProvider.ConfigProvider
  const files = yield* Effect.context<FileSystem.FileSystem>()
  const file = options.configPath === undefined ? undefined : join(dirname(options.configPath), envFileName)
  const values = new Map<string, string>()
  let current = ConfigProvider.fromEnvRecord({})
  const refresh = () => {
    // An empty value is one the file emptied: it stays empty here, rather than falling back to the environment's.
    current = ConfigProvider.fromEnvRecord(Object.fromEntries(values), { preserveEmptyStrings: true })
  }
  const provider = ConfigProvider.orElse(
    ConfigProvider.make((path) => Effect.suspend(() => current.load(path))),
    base
  )

  // The folder's file is newer than this process's environment whenever the two differ: use what it says.
  if (file !== undefined) {
    const text = yield* readEnvFile(file).pipe(
      Effect.provideContext(files),
      Effect.catchTag("SecretFailed", (error) =>
        Effect.as(
          Effect.logWarning("ot-gateway.env could not be read: using this process's environment").pipe(
            Effect.annotateLogs({ error: error.message })
          ),
          undefined
        )
      )
    )
    const brokerVariable = options.passwordVariable
    const variables = new Set([
      ...(brokerVariable === undefined ? [] : [brokerVariable]),
      PAGE_PASSWORD_VARIABLE,
      EDIT_TOKEN_VARIABLE
    ])
    for (const variable of text === undefined ? [] : variables) {
      // Only a line every reader of the file reads the same (as the page and `secret set` write it): a hand-written
      // one that Compose reads differently from Node keeps the environment's value.
      const inFile = envFileValue(text ?? "", variable)
      // `init` writes the broker password's line empty, so an empty one says nothing about it. An empty line for one
      // of the page's own secrets was emptied by hand: that secret is not set any more.
      if (inFile === undefined || (inFile === "" && variable === brokerVariable)) continue
      const started = yield* Config.option(Config.String(variable)).pipe(
        Effect.provideService(ConfigProvider.ConfigProvider, base),
        Effect.map(Option.getOrElse(() => "")),
        Effect.catchTag("ConfigError", () => Effect.succeed(""))
      )
      if (started === inFile) continue
      values.set(variable, inFile)
      // A container keeps the environment it was made with, so a newer value in the file is nothing unusual.
      if (started !== "") {
        yield* (
          inFile === ""
            ? Effect.logWarning(
                "a secret is empty in ot-gateway.env but set in this process's environment: it counts as not set"
              )
            : Effect.logInfo("a secret in ot-gateway.env differs from this process's environment: using the file's")
        ).pipe(Effect.annotateLogs({ variable, file }))
      }
    }
    refresh()
  }

  const set = Effect.fn("PageSecrets.set")(function* (variable: string, value: string) {
    if (file === undefined) {
      return yield* new SecretFailed({
        message: "this gateway runs without a config file, so it has no ot-gateway.env to keep a password in",
        code: "secret-not-writable"
      })
    }
    if (value === "") {
      return yield* new SecretFailed({ message: "the password is empty: nothing was written", code: "secret-empty" })
    }
    const written = envValue(value)
    if (written instanceof SecretFailed) return yield* written
    const text = yield* tryEnvFile(file, variable).pipe(Effect.provideContext(files))
    const had = values.get(variable)
    values.set(variable, value)
    refresh()
    let restored = false
    const restore = Effect.sync(() => {
      if (restored) return
      restored = true
      if (had === undefined) values.delete(variable)
      else values.set(variable, had)
      refresh()
    })
    const clearKept = (clear?: { readonly ifUnchanged: boolean }) =>
      withEnvFileLock(
        file,
        Effect.gen(function* () {
          const now = yield* readEnvFile(file)
          if (now === undefined || (clear?.ifUnchanged === true && now !== text)) return
          if ((parseEnv(now)[variable] ?? "") !== "") yield* writeEnvFile(file, envFileWith(now, variable, ""))
        })
      ).pipe(Effect.provideContext(files))
    const keep = writeEnvVariable(file, variable, written).pipe(Effect.asVoid, Effect.provideContext(files))
    return { restore, clearKept, keep } satisfies HeldSecret
  })

  return { provider, file, set } satisfies PageSecretsShape
})

/** `effect` with every `Config` read going through the gateway's secrets, and `PageSecrets` for whoever sets one. */
export const withPageSecrets =
  (options: Parameters<typeof makePageSecrets>[0]) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.flatMap(makePageSecrets(options), (secrets) =>
      effect.pipe(
        Effect.provideService(PageSecrets, secrets),
        Effect.provideService(ConfigProvider.ConfigProvider, secrets.provider)
      )
    )
