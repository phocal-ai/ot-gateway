/**
 * The broker password the status page sets, for a gateway that runs from a config file: written into the folder's
 * `ot-gateway.env` (as `ot-gateway secret set broker-password` does), and known to the running gateway at once.
 *
 * Effect's `Config` reads the environment as it was when the process first asked, so a variable set later is never
 * seen. The gateway therefore runs with a `ConfigProvider` of its own: the values set here first, then whatever
 * was there before (the environment). A value never leaves this module: `set` takes it, the provider hands it to
 * `Config.Redacted`, and nothing reads it back.
 *
 * At start, the folder's env file wins over the environment for the broker password. A container's environment is
 * a copy of that file from the day the container was made, so after the page (or `secret set`) wrote a new password
 * and the machine restarted, the environment still holds the old one, or the empty one `init` wrote. Only a line
 * in the form the gateway itself writes counts (plain or single-quoted), since that is what every reader of the file
 * reads the same way.
 */
import { Config, ConfigProvider, Context, Effect, type FileSystem, Option } from "effect"
import { dirname, join } from "node:path"
import { envFileName } from "./EnvFile.ts"
import { envFileValue, envValue, readEnvFile, SecretFailed, writeEnvFile, writeEnvVariable } from "./Secret.ts"

/** A secret that was set, and how to take it back: the file and the gateway's memory as they were before. */
export interface HeldSecret {
  /** Puts back what was there before the set, once; a file changed since by someone else is left as it is. */
  readonly restore: Effect.Effect<void>
}

export interface PageSecretsShape {
  /** The gateway's config provider: what was set here, then the one it started with. */
  readonly provider: ConfigProvider.ConfigProvider
  /** The env file secrets go into; undefined for a gateway without a config file (the demo, a test). */
  readonly file: string | undefined
  /** Sets `variable` to `value`, in the env file and for every `Config` read from now on. */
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
    current = ConfigProvider.fromEnvRecord(Object.fromEntries(values))
  }
  const provider = ConfigProvider.orElse(
    ConfigProvider.make((path) => Effect.suspend(() => current.load(path))),
    base
  )

  // The folder's file is newer than this process's environment whenever the two differ: use its password.
  if (file !== undefined && options.passwordVariable !== undefined) {
    const variable = options.passwordVariable
    const text = yield* readEnvFile(file).pipe(
      Effect.provideContext(files),
      Effect.catchTag("SecretFailed", (error) =>
        Effect.as(
          Effect.logWarning("ot-gateway.env could not be read").pipe(Effect.annotateLogs({ error: error.message })),
          undefined
        )
      )
    )
    // Only a line every reader of the file reads the same (as the page and `secret set` write it): a hand-written
    // one that Compose reads differently from Node keeps the environment's value.
    const inFile = text === undefined ? "" : (envFileValue(text, variable) ?? "")
    if (inFile !== "") {
      const started = yield* Config.option(Config.String(variable)).pipe(
        Effect.provideService(ConfigProvider.ConfigProvider, base),
        Effect.catchTag("ConfigError", () => Effect.succeed(Option.none<string>()))
      )
      if (Option.isNone(started) || started.value !== inFile) {
        values.set(variable, inFile)
        refresh()
        if (Option.isSome(started)) {
          yield* Effect.logInfo(
            "the broker password in ot-gateway.env differs from this process's environment: using the file's"
          ).pipe(Effect.annotateLogs({ variable, file }))
        }
      }
    }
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
    const wrote = yield* writeEnvVariable(file, variable, written).pipe(Effect.provideContext(files))
    const had = values.get(variable)
    values.set(variable, value)
    refresh()
    let restored = false
    const restore = Effect.gen(function* () {
      if (restored) return
      restored = true
      if (had === undefined) values.delete(variable)
      else values.set(variable, had)
      refresh()
      // Only our own write is taken back: a file someone changed since keeps their change.
      const now = yield* readEnvFile(file)
      if (now !== wrote.text) return
      yield* writeEnvFile(file, wrote.previous ?? envFileWithout(wrote.text, variable))
    }).pipe(
      Effect.provideContext(files),
      Effect.catchTag("SecretFailed", (error) =>
        Effect.logWarning("the previous broker password could not be put back into ot-gateway.env").pipe(
          Effect.annotateLogs({ error: error.message, file })
        )
      )
    )
    return { restore } satisfies HeldSecret
  })

  return { provider, file, set } satisfies PageSecretsShape
})

/** The env file's text with the variable's line empty again, for a file that did not exist before the write. */
const envFileWithout = (text: string, variable: string) =>
  text
    .split("\n")
    .map((line) => (line.startsWith(`${variable}=`) ? `${variable}=` : line))
    .join("\n")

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
