/**
 * One change to the config file from the CLI (`points allow-commands`, `config set`, `config remove`, …): read
 * once, changed as the raw JSON object so every key stays, checked with the gateway's schema, then saved through
 * the config store (the previous file is the `.bak`, the write is atomic, and a file that changed meanwhile is
 * refused). The file is written as `init` and the status page write it: two spaces, one key per line.
 *
 * Nothing here talks to a running gateway: it reads the file when it restarts, which each command's `next` says.
 */
import { type GatewayConfig, parseConfig } from "@ot-gateway/core"
import { Effect, FileSystem, Predicate, Schema } from "effect"
import { describeConfigChange } from "./ConfigChange.ts"
import { configIssues, describeIssues, etagOf, makeConfigStore } from "./ConfigStore.ts"
import { defaultConfigPath } from "./Import.ts"
import { ConfigFileIssue, loadConfig } from "./LoadConfig.ts"
import { shellArgument } from "./Output.ts"
import { ownFilesOnly } from "./SafeFile.ts"
import { closestMatch } from "./Suggest.ts"

/** Why the config was not changed; nothing was written. */
export class ConfigEditFailed extends Schema.TaggedError<ConfigEditFailed>()("ConfigEditFailed", {
  message: Schema.String,
  code: Schema.String,
  hint: Schema.optionalKey(Schema.String),
  issues: Schema.optionalKey(Schema.Array(ConfigFileIssue))
}) {}

/** The config file as it is, every key kept. */
export type RawConfig = Readonly<Record<string, unknown>>
const ConfigObject = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown))

/** The config file's text for a raw object, as `init` writes it. */
export const configText = (raw: RawConfig) => `${JSON.stringify(raw, null, 2)}\n`

/** ` <path>` for a command to run next, when the config is not the one a command finds itself. */
export const configArgument = (path: string) => (path === defaultConfigPath ? "" : ` ${shellArgument(path)}`)

export interface ConfigEdit<A> {
  /** The command as typed, to run again: `ot-gateway config set mqtt.url …`. */
  readonly again: string
  /** What the change is called in a refusal: `heat-pump-1/setpoint cannot take commands`. */
  readonly refused: string
  /**
   * The new raw object and what the command reports about the config it makes, or why not. The report is made
   * before anything is written, so a refusal there leaves the file as it was.
   */
  readonly change: (
    raw: RawConfig,
    current: GatewayConfig
  ) => { readonly raw: RawConfig; readonly report: (after: GatewayConfig) => A | ConfigEditFailed } | ConfigEditFailed
  /** A last word on the config the change makes, before it is written. */
  readonly allowed?: (before: GatewayConfig, after: GatewayConfig) => ConfigEditFailed | undefined
}

export interface ConfigEdited<A> {
  readonly report: A
  /** False when the file said so already: nothing was written. */
  readonly changed: boolean
  /** The previous file, when one was written. */
  readonly backup?: string
  readonly config: GatewayConfig
  /** What the change does, part by part, as the status page's save says it (ConfigChange.ts). */
  readonly changes: ReadonlyArray<string>
}

type IssuePath = ReadonlyArray<string | number>

const childOf = (value: unknown, key: string | number): unknown =>
  Array.isArray(value)
    ? value[Number(key)]
    : Predicate.isObject(value) && Predicate.hasProperty(value, String(key))
      ? value[String(key)]
      : undefined

/**
 * An issue's path as `config set` takes it: a device or a point by its id, where the schema counts them
 * (`devices.1.points.0.unit` is `devices.heat-pump-1.points.setpoint.unit`). An entry without an id keeps its number.
 */
export const pathByIds = (raw: unknown, path: IssuePath): IssuePath => {
  let at: unknown = raw
  return path.map((segment) => {
    const listed = Array.isArray(at)
    at = childOf(at, segment)
    const id = listed ? childOf(at, "id") : undefined
    return typeof id === "string" && id !== "" ? id : segment
  })
}

/**
 * The key that was meant by one the schema does not know: the closest of the keys its neighbours have in the
 * config as it was read, defaults included (`pollIntervall` next to a `pollIntervalMs`).
 */
export const meantKey = (decoded: unknown, path: IssuePath): string | undefined => {
  const key = path.at(-1)
  if (typeof key !== "string") return undefined
  const parent = path.slice(0, -1).reduce<unknown>(childOf, decoded)
  if (typeof parent !== "object" || parent === null || Array.isArray(parent)) return undefined
  // A key the config has is not a typo: its value is what the schema refused.
  if (key in parent) return undefined
  const known = new Map(Object.keys(parent).map((each) => [each.toLowerCase(), each]))
  const closest = closestMatch(key, known.keys())
  return closest === undefined ? undefined : known.get(closest)
}

/** The config at `path` with `edit` applied; a dry run checks and reports without writing. */
export const editConfigFile = Effect.fn("editConfigFile")(function* <A>(
  path: string,
  edit: ConfigEdit<A>,
  options: { readonly dryRun: boolean; readonly command?: string | undefined }
) {
  const fs = yield* FileSystem.FileSystem
  const cli = options.command ?? "ot-gateway"
  // The config's own failures first, as every command reports them (no-config, invalid-config with its issues).
  yield* loadConfig(path)
  // The config is written back into its folder, with the old one beside it, so it is a file of that folder.
  yield* ownFilesOnly(fs)
    .readFileString(path)
    .pipe(Effect.mapError((error) => new ConfigEditFailed({ message: error.message, code: "config-not-saved" })))
  // Then one read: the text that is judged, changed and whose ETag the save checks, so a change in between is refused.
  const changedMeanwhile = new ConfigEditFailed({
    message: `${path} changed while this ran (saved from the status page, or edited): nothing was written`,
    code: "config-not-saved",
    hint: `run it again: ${edit.again}`
  })
  // tla:config-save begin (test/tla/config-save/ConfigSave.tla: CliRead, the text whose ETag the save sends)
  const fileText = yield* fs.readFileString(path).pipe(Effect.mapError(() => changedMeanwhile))
  const current = yield* parseConfig(fileText).pipe(Effect.mapError(() => changedMeanwhile))
  const raw = yield* Schema.decodeUnknownEffect(ConfigObject)(fileText).pipe(Effect.mapError(() => changedMeanwhile))
  // tla:config-save end
  const change = edit.change(raw, current)
  if (change instanceof ConfigEditFailed) return yield* change

  const text = configText(change.raw)
  const invalid = (found: ReadonlyArray<{ readonly path: IssuePath; readonly message: string }>) => {
    // As the command names things: devices and points by id, and for a key the schema does not know, the one meant.
    const issues = found.map((issue) => {
      // Only for a key the schema does not know; a known key with a value it refuses is no typo.
      const meant = /excess property/i.test(issue.message) ? meantKey(current, issue.path) : undefined
      return {
        path: pathByIds(change.raw, issue.path),
        message: meant === undefined ? issue.message : `${issue.message}; did you mean ${meant}?`
      }
    })
    return new ConfigEditFailed({
      message: `${edit.refused}${options.dryRun ? "" : ", so nothing was written"}:\n${describeIssues(issues).join("\n")}`,
      code: "invalid-config",
      hint: `fix what the message names, then run this again; ${cli} explain invalid-config`,
      issues: issues.map((issue) => ({ path: issue.path.join("."), message: issue.message }))
    })
  }
  const config = yield* parseConfig(text).pipe(
    Effect.catchTag("SchemaError", (error) => Effect.fail(invalid(configIssues(error.issue))))
  )
  const refusal = edit.allowed?.(current, config)
  if (refusal !== undefined) return yield* refusal
  const report = change.report(config)
  if (report instanceof ConfigEditFailed) return yield* report
  // tla:config-save begin (test/tla/config-save/ConfigSave.tla: CliSave, CliWriteBak, CliWriteFile, through the CLI's own store and permit)
  const changed = text !== configText(raw)
  const saved = changed && !options.dryRun
  const backedUp = !saved
    ? false
    : yield* Effect.flatMap(makeConfigStore(path), (store) => store.save(text, etagOf(fileText))).pipe(
        Effect.catchTags({
          ConfigConflict: () => Effect.fail(changedMeanwhile),
          ConfigInvalid: (error) => Effect.fail(invalid(error.issues)),
          ConfigUnreadable: (error) =>
            Effect.fail(new ConfigEditFailed({ message: error.message, code: "config-not-saved" })),
          ConfigWriteFailed: (error) =>
            Effect.fail(
              new ConfigEditFailed({
                message: `${error.message}; ${path} is as it was`,
                code: "config-not-saved",
                hint: `the user running this must be able to write ${path} and its folder`
              })
            )
        }),
        Effect.map((done) => done.backedUp)
      )
  // tla:config-save end
  return {
    report,
    changed,
    ...(backedUp ? { backup: `${path}.bak` } : {}),
    config,
    changes: describeConfigChange(current, config).changes
  } satisfies ConfigEdited<A>
})

/** After a saved change: what it does on the broker, and the restart that makes the running gateway read it. */
export const afterSave = (cli: string, path: string) => [
  {
    command: `${cli} diff${configArgument(path)}`,
    description: "What the saved config changes on the broker against the running gateway"
  },
  {
    command: `${cli} restart${configArgument(path)}`,
    description: "The running gateway reads the config again; under systemd, restart its service"
  }
]
