/**
 * `ot-gateway secret set|list`: what does not belong in `ot-gateway.json` (the broker password, the status page's
 * edit token) put into `ot-gateway.env` next to the config, the file Docker Compose and the CLI read.
 *
 * A value is never an argument (it would stay in the shell's history and show in the process list), never printed
 * and never in a result: `set` asks for it without echo in a terminal and reads it from stdin otherwise, or makes a
 * random one (`--generate`). So an agent can say what is missing (`list`, by name only) and hand the person the one
 * command to run, without the secret passing through the conversation. The file is written whole through a
 * temporary one and is the owner's alone (0600).
 */
import type { GatewayConfig } from "@ot-gateway/core"
import { Effect, FileSystem, Option, Path, Schema } from "effect"
import { randomBytes } from "node:crypto"
import { parseEnv } from "node:util"
import { EDIT_TOKEN_VARIABLE, isLoopbackAddress, MIN_EDIT_TOKEN_LENGTH } from "./EditGuard.ts"
import { MIN_PAGE_PASSWORD_LENGTH, PAGE_PASSWORD_VARIABLE } from "./PageLogin.ts"
import { envFileName } from "./EnvFile.ts"
import { defaultConfigPath } from "./Import.ts"
import { loadConfig } from "./LoadConfig.ts"
import { shellArgument } from "./Output.ts"
import { ownFilesOnly } from "./SafeFile.ts"
import { makeFileLock } from "./ConfigStore.ts"
import { temporaryBeside, writeNewFile } from "./TempFile.ts"

/** Why a secret was not set; the file is as it was. */
export class SecretFailed extends Schema.TaggedError<SecretFailed>()("SecretFailed", {
  message: Schema.String,
  code: Schema.String,
  hint: Schema.optionalKey(Schema.String)
}) {}

const VARIABLE = /^[A-Za-z_][A-Za-z0-9_]*$/

/**
 * The variable a secret's name stands for: `broker-password` is the one the config's `mqtt.passwordEnv` names,
 * `page-password` and `edit-token` the status page's, and a variable's own name is itself.
 */
export const secretVariable = (name: string, config: GatewayConfig, cli = "ot-gateway"): string | SecretFailed => {
  if (name === "broker-password") {
    const variable = config.mqtt.passwordEnv
    if (variable === undefined) {
      return new SecretFailed({
        message:
          "the config names no variable for the broker password (mqtt.passwordEnv), so the gateway would not read one",
        code: "no-password-variable",
        hint: `${cli} config set mqtt.username <username>, then ${cli} config set mqtt.passwordEnv MQTT_PASSWORD, then this again`
      })
    }
    // The config takes any text there; an env file takes a variable's name.
    return VARIABLE.test(variable)
      ? variable
      : new SecretFailed({
          message: `mqtt.passwordEnv is ${JSON.stringify(variable)}, which no env file can hold: a variable's name is letters, digits and _`,
          code: "no-password-variable",
          hint: `${cli} config set mqtt.passwordEnv MQTT_PASSWORD, then this again`
        })
  }
  if (name === "page-password") return PAGE_PASSWORD_VARIABLE
  if (name === "edit-token") return EDIT_TOKEN_VARIABLE
  return VARIABLE.test(name)
    ? name
    : new SecretFailed({
        message: `${name} is not broker-password, page-password, edit-token or a variable's name (letters, digits and _)`,
        code: "usage",
        hint: `${cli} secret set broker-password`
      })
}

/** What needs no quotes in an env file, for Docker Compose, systemd and Node alike. */
const PLAIN = /^[A-Za-z0-9_@%+=:,./-]*$/

/**
 * A value as an env file's line holds it: as it is when it is plain, in single quotes otherwise, where Docker
 * Compose, systemd and Node all take every character as itself (`$` too). A single quote or a line break has no
 * spelling all three agree on, so such a value is refused.
 */
export const envValue = (value: string): string | SecretFailed => {
  if (PLAIN.test(value)) return value
  return /['\r\n]/.test(value)
    ? new SecretFailed({
        message:
          "a value with a single quote or a line break cannot be written so that Docker Compose, systemd and the CLI all read it the same",
        code: "secret-not-writable",
        hint: "use a secret without them, or write the line into ot-gateway.env by hand in the form your setup reads"
      })
    : `'${value}'`
}

/**
 * The env file's text with `name` set: its line replaced where there is one (the empty one `init` writes, or a
 * commented-out `# NAME=`), a new line at the end otherwise. Every other line stays.
 */
export const envFileWith = (text: string, name: string, written: string) => {
  const lines = text.split("\n")
  // `NAME: value` too, which Docker Compose reads as `NAME=value`: left there it would keep the old secret.
  const own = new RegExp(`^\\s*(export\\s+)?${name}\\s*[=:]`)
  const commented = new RegExp(`^\\s*#\\s*${name}\\s*=`)
  const at = lines.findIndex((line) => own.test(line))
  const line = `${name}=${written}`
  if (at >= 0) {
    // One line per variable: a second one further down would win or lose depending on who reads the file.
    return lines
      .filter((each, index) => index === at || !own.test(each))
      .map((each) => (own.test(each) ? line : each))
      .join("\n")
  }
  const hint = lines.findIndex((each) => commented.test(each))
  if (hint >= 0) return lines.map((each, index) => (index === hint ? line : each)).join("\n")
  const body = text === "" || text.endsWith("\n") ? text : `${text}\n`
  return `${body}${line}\n`
}

/**
 * The line of the env file (from 1) that names `name` and gives it no value: Docker Compose then takes the variable
 * from its own environment, whatever another line sets, so nothing is written beside it.
 */
export const bareLineOf = (text: string, name: string): number | undefined => {
  const bare = new RegExp(`^\\s*(export\\s+)?${name}\\s*(#.*)?$`)
  const at = text.split("\n").findIndex((line) => bare.test(line.replace(/\r$/, "")))
  return at < 0 ? undefined : at + 1
}

/** Where the env file of the config at `configPath` is. */
export const envFileOf = Effect.fn("envFileOf")(function* (configPath: string) {
  const paths = yield* Path.Path
  return paths.join(paths.dirname(configPath), envFileName)
})

/**
 * The value of `name` in an env file's text, when its line is in a form `envValue` writes: plain, or in single
 * quotes. Docker Compose, systemd and Node read exactly those the same way; a line written by hand with a `#`, a
 * `$` or double quotes in it may mean one thing to Compose and another to Node, so it has no value here.
 */
export const envFileValue = (text: string, name: string): string | undefined => {
  const own = new RegExp(`^\\s*(?:export\\s+)?${name}\\s*[=:](.*)$`)
  const raw = text
    .split("\n")
    .map((line) => own.exec(line.replace(/\r$/, ""))?.[1])
    .findLast((value) => value !== undefined)
  if (raw === undefined) return undefined
  if (PLAIN.test(raw)) return raw
  return /^'[^']*'$/.test(raw) ? raw.slice(1, -1) : undefined
}

/** The variable's name as an env file takes it: letters, digits and _. */
export const isVariableName = (name: string) => VARIABLE.test(name)

const notWritten = (what: string, file: string) => (error: { readonly message: string }) =>
  new SecretFailed({
    message: `could not ${what} ${file}: ${error.message}`,
    code: "secret-not-writable",
    hint: `the user running this must be able to write ${file} and its folder`
  })

/** The mode of a new env file: the owner's alone. */
const OWNER_ONLY = 0o600

/**
 * Replaces the env file's text, its owner, and its group and their reading of it, kept (a gateway in a container may
 * read it by its group): written beside it, the owner's alone from the first byte, then moved over it, so
 * there is never half a file of secrets.
 */
export const writeEnvFile = Effect.fn("writeEnvFile")(function* (file: string, text: string) {
  const fs = yield* FileSystem.FileSystem
  const temporary = temporaryBeside(file)
  yield* Effect.gen(function* () {
    const before = Option.getOrUndefined(yield* fs.stat(file).pipe(Effect.option))
    yield* writeNewFile(temporary, text, {
      mode: OWNER_ONLY,
      prepare: async (handle) => {
        const [uid, gid] = [
          Option.getOrUndefined(before?.uid ?? Option.none()),
          Option.getOrUndefined(before?.gid ?? Option.none())
        ]
        if (before === undefined || uid === undefined || gid === undefined) return
        const kept = await handle.chown(uid, gid).then(
          () => true,
          () => false
        )
        // 640 is someone's choice of a group; a file every user could read is closed to the owner's alone.
        if (kept && (before.mode & 0o044) === 0o040) await handle.chmod(OWNER_ONLY | 0o040)
      }
    })
    yield* fs.rename(temporary, file)
  }).pipe(
    Effect.mapError(notWritten("write", file)),
    Effect.tapError(() => Effect.ignore(fs.remove(temporary)))
  )
})

/** The env file's text, or undefined when there is no file. */
export const readEnvFile = Effect.fn("readEnvFile")(function* (file: string) {
  const fs = ownFilesOnly(yield* FileSystem.FileSystem)
  return yield* fs.readFileString(file).pipe(
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined)),
    Effect.mapError(notWritten("read", file))
  )
})

/**
 * `change` with the env file to itself (`ot-gateway.env.lock`, as a config save takes the config's): `secret set`,
 * `telemetry grafana` and the page each read the file and write it back, and none may undo another's change.
 */
export const withEnvFileLock = <A, E, R>(file: string, change: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const services = yield* Effect.context<R>()
    const { locked } = yield* makeFileLock(file)
    return yield* locked(Effect.result(Effect.provideContext(change, services))).pipe(
      Effect.catchTag("ConfigWriteFailed", (error) =>
        Effect.fail(
          new SecretFailed({
            message: error.message,
            code: "secret-not-writable",
            hint: `the user running this must be able to write the folder of ${file}; a lock an ended command left goes by itself after a few seconds`
          })
        )
      ),
      Effect.flatMap(Effect.fromResult)
    )
  })

/** Why `variable` cannot be set in an env file that holds `text`, or undefined when it can. */
const bareLineProblem = (text: string, file: string, variable: string) => {
  const bare = bareLineOf(text, variable)
  return bare === undefined
    ? undefined
    : new SecretFailed({
        message: `line ${bare} of ${file} names ${variable} without a value: nothing was written`,
        code: "secret-not-writable",
        hint: `take that line out, then run this again`
      })
}

/**
 * Whether `variable` can be set in the env file, found out by writing the file as it is (or, where there is none, with
 * the variable empty), and the text it holds.
 */
export const tryEnvFile = Effect.fn("tryEnvFile")(function* (file: string, variable: string) {
  return yield* withEnvFileLock(
    file,
    Effect.gen(function* () {
      const text = (yield* readEnvFile(file)) ?? `${variable}=\n`
      const problem = bareLineProblem(text, file, variable)
      if (problem !== undefined) return yield* problem
      yield* writeEnvFile(file, text)
      return text
    })
  )
})

/** Sets `variable` to `written` (a value as `envValue` spells it) in the env file `file`; every other line stays. */
export const writeEnvVariable = Effect.fn("writeEnvVariable")(function* (
  file: string,
  variable: string,
  written: string
) {
  return yield* withEnvFileLock(
    file,
    Effect.gen(function* () {
      const before = (yield* readEnvFile(file)) ?? ""
      const problem = bareLineProblem(before, file, variable)
      if (problem !== undefined) return yield* problem
      yield* writeEnvFile(file, envFileWith(before, variable, written))
      return { replaced: (parseEnv(before)[variable] ?? "") !== "" }
    })
  )
})

export interface SecretSetReport {
  readonly ok: true
  /** The name as asked: broker-password, page-password, edit-token or a variable. */
  readonly secret: string
  readonly variable: string
  readonly file: string
  /** Whether the file had a value for it before. */
  readonly replaced: boolean
  readonly generated: boolean
  readonly next: ReadonlyArray<{ readonly command: string; readonly description: string }>
}

/** The config at `configPath` and the variable the secret `name` goes into there, or why it has none. */
export const secretTarget = Effect.fn("secretTarget")(function* (configPath: string, name: string, cli?: string) {
  const config = yield* loadConfig(configPath)
  const variable = secretVariable(name, config, cli)
  if (variable instanceof SecretFailed) return yield* variable
  return { config, variable }
})

/**
 * Sets the secret `name` of the config at `configPath` to `value` in the folder's env file. The value is in no
 * result and no message.
 */
export const setSecret = Effect.fn("setSecret")(function* (
  configPath: string,
  name: string,
  value: { readonly value: string } | { readonly generate: true },
  options: { readonly command?: string | undefined } = {}
) {
  const cli = options.command ?? "ot-gateway"
  const { config, variable } = yield* secretTarget(configPath, name, cli)
  const secret = "generate" in value ? randomBytes(32).toString("hex") : value.value
  if (secret === "") {
    return yield* new SecretFailed({
      message: `no value for ${variable}: nothing was written`,
      code: "secret-empty",
      hint: `the person who has it runs ${cli} secret set ${name} in a terminal and types it there (an agent does not ask for it), or a script pipes it in: printf %s "$VALUE" | ${cli} secret set ${name}`
    })
  }
  // The gateway takes no shorter page password: said here, not by a page that stays closed after the restart.
  if (variable === PAGE_PASSWORD_VARIABLE && secret.length < MIN_PAGE_PASSWORD_LENGTH) {
    return yield* new SecretFailed({
      message: `the page password must be ${MIN_PAGE_PASSWORD_LENGTH} characters or more: nothing was written`,
      code: "page-password-too-short",
      hint: `a few words are easier to type on a phone than a short jumble: ${cli} secret set ${name} again`
    })
  }
  // The gateway turns editing off with a shorter edit token: said here, before the restart.
  if (variable === EDIT_TOKEN_VARIABLE && secret.length < MIN_EDIT_TOKEN_LENGTH) {
    return yield* new SecretFailed({
      message: `the edit token must be ${MIN_EDIT_TOKEN_LENGTH} characters or more: nothing was written`,
      code: "edit-token-too-short",
      hint: `let the CLI make a long random one: ${cli} secret set ${name} --generate`
    })
  }
  // A script sends it in an HTTP header (Authorization: Bearer), which holds printable ASCII only.
  if (variable === PAGE_PASSWORD_VARIABLE && !/^[\x20-\x7e]+$/.test(secret)) {
    return yield* new SecretFailed({
      message:
        "the page password can hold letters, digits, spaces and the signs of a US keyboard only (no accents, no emoji): nothing was written",
      code: "secret-not-writable",
      hint: `the CLI and scripts send it in an HTTP header, which takes no other characters: ${cli} secret set ${name} again`
    })
  }
  const written = envValue(secret)
  if (written instanceof SecretFailed) return yield* written
  const file = yield* envFileOf(configPath)
  const { replaced } = yield* writeEnvVariable(file, variable, written)
  const at = configPath === defaultConfigPath ? "" : ` ${shellArgument(configPath)}`
  return {
    ok: true,
    secret: name,
    variable,
    file,
    replaced,
    generated: "generate" in value,
    next: [
      ...(variable === config.mqtt.passwordEnv
        ? [
            {
              command: `${cli} broker${at}`,
              description: "Connect to the broker with it, and a message there and back"
            }
          ]
        : []),
      {
        command: `${cli} restart${at}`,
        description: "The running gateway reads ot-gateway.env again; under systemd, restart its service"
      }
    ]
  } satisfies SecretSetReport
})

export interface SecretStatus {
  /** The name `secret set` takes for it, or the variable itself. */
  readonly secret: string
  readonly variable: string
  readonly what: string
  /** Whether the gateway needs it as the config is. */
  readonly needed: boolean
  /** Whether the file (or this environment) has a value for it. Never the value. */
  readonly set: boolean
}

/** Variables ot-gateway.env carries that are settings, not secrets: `secret list` leaves them out. */
const notSecret: ReadonlySet<string> = new Set(["TZ", "OT_GATEWAY_TAG"])

/** The secrets the config can use, each with whether it is needed and set, by name only. */

export const secretStatuses = (
  config: GatewayConfig,
  fileText: string,
  env: Readonly<Record<string, string | undefined>>
): ReadonlyArray<SecretStatus> => {
  const file = parseEnv(fileText)
  const valueOf = (variable: string) => file[variable] || env[variable] || ""
  // An edit token too short for the gateway to take counts as not set, so secret list names it as missing.
  const isSet = (variable: string) =>
    variable === EDIT_TOKEN_VARIABLE ? valueOf(variable).length >= MIN_EDIT_TOKEN_LENGTH : valueOf(variable) !== ""
  const passwordEnv = config.mqtt.passwordEnv
  const lan = config.status !== undefined && !isLoopbackAddress(config.status.bindAddress)
  const known = [
    ...(passwordEnv === undefined
      ? []
      : [{ secret: "broker-password", variable: passwordEnv, what: "the MQTT broker password", needed: true }]),
    {
      secret: "page-password",
      variable: PAGE_PASSWORD_VARIABLE,
      what: "the password the status page asks another machine (a phone, a laptop) for",
      // The edit token signs in too: with it the page opens without a password of its own.
      needed: lan && !isSet(EDIT_TOKEN_VARIABLE)
    },
    {
      secret: "edit-token",
      variable: EDIT_TOKEN_VARIABLE,
      what: "lets the status page save the config when it is reached over the network",
      needed: lan
    }
  ]
  // Every other variable of the file by name, except the settings that are no secret (the time zone init writes).
  const others = Object.keys(file)
    .filter((variable) => known.every((each) => each.variable !== variable) && !notSecret.has(variable))
    .map((variable) => ({ secret: variable, variable, what: "set in the file", needed: false }))
  return [...known, ...others].map((each) => ({ ...each, set: isSet(each.variable) }))
}

export interface SecretListReport {
  readonly ok: true
  readonly path: string
  readonly file: string
  readonly secrets: ReadonlyArray<SecretStatus>
  /** The ones the gateway needs and does not have. */
  readonly missing: ReadonlyArray<string>
  readonly next: ReadonlyArray<{ readonly command: string; readonly description: string }>
}

/** Which secrets the config at `configPath` needs and which its env file has, by name only. */
export const listSecrets = Effect.fn("listSecrets")(function* (
  configPath: string,
  options: { readonly command?: string | undefined } = {}
) {
  const fs = yield* FileSystem.FileSystem
  const cli = options.command ?? "ot-gateway"
  const config = yield* loadConfig(configPath)
  const file = yield* envFileOf(configPath)
  const text = yield* ownFilesOnly(fs)
    .readFileString(file)
    .pipe(
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed("")),
      Effect.mapError(
        (error) =>
          new SecretFailed({
            message: `could not read ${file}: ${error.message}`,
            code: "secret-not-writable",
            hint: `the user running this must be able to read ${file}`
          })
      )
    )
  const secrets = secretStatuses(config, text, process.env)
  const missing = secrets.filter((each) => each.needed && !each.set)
  const at = configPath === defaultConfigPath ? "" : ` --config=${shellArgument(configPath)}`
  return {
    ok: true,
    path: configPath,
    file,
    secrets,
    missing: missing.map((each) => each.secret),
    next: missing.map((each) => ({
      command: `${cli} secret set ${each.secret}${at}`,
      description: `For the person to run in a terminal: it asks for ${each.what} without showing it`
    }))
  } satisfies SecretListReport
})

export const formatSecretSet = (report: SecretSetReport) =>
  [
    `✓ ${report.variable} ${report.generated ? "is a new random value" : report.replaced ? "has its new value" : "is set"} in ${report.file} (yours alone, never printed)`,
    ...(report.generated ? [`  read it there when the status page asks for it`] : []),
    ...report.next.map((step) => `  next: ${step.command}   # ${step.description}`)
  ].join("\n")

export const formatSecretList = (report: SecretListReport) =>
  [
    ...report.secrets.map(
      (each) =>
        `${each.set ? "✓" : each.needed ? "✗" : "–"} ${each.secret.padEnd(16)} ${each.variable}: ${each.set ? "set" : each.needed ? "not set, and the gateway needs it" : "not set"} (${each.what})`
    ),
    ...report.next.map((step) => `  next: ${step.command}`)
  ].join("\n")
