/**
 * Reading the config file at start-up, for the gateway, `--check` and `--discover`. Whatever goes wrong comes
 * back as one `ConfigFileError` whose message says what to change: a missing file names the ways to get one, and
 * an invalid one lists every problem with its path.
 *
 * Relative file paths in the config (`buffer.path`, `history.path`) are resolved here, once: against the folder
 * the config file is in, so `ot-gateway run /home/pi/site-1/ot-gateway.json` keeps its outbox in that folder
 * wherever it is started from. `OT_GATEWAY_DATA_DIR` names another base: the container image sets it to its data
 * volume, so the outbox and the history outlive the container and stay out of the folder Compose mounts. The
 * certificate files of `mqtt.tls` always start at the config's folder, where a person puts them.
 */
import { type GatewayConfig, type MqttSettings, parseConfig, publicBrokerSuffix } from "@ot-gateway/core"
import { Config, Effect, Option, Schema } from "effect"
import { realpathSync } from "node:fs"
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path"
import { configIssues } from "./ConfigStore.ts"
import { dropOtherFolders, envFileName, loadEnvFile } from "./EnvFile.ts"
import { composeFolderOf } from "./Folder.ts"
import { isLinkSync, MAX_CONFIG_BYTES, readRegularFile } from "./SafeFile.ts"
import { LISTED, named, plural } from "./Words.ts"

/**
 * One mistake in a config: where (`mqtt.url`, `devices.0.points.2.dataType`; none for the file as a whole) and what
 * is wrong there. A points list's mistakes have a line and a column instead (PointsList.ts).
 */
export const ConfigFileIssue = Schema.Struct({ path: Schema.optionalKey(Schema.String), message: Schema.String })

/**
 * The config file is missing (`code` `no-config`) or does not describe a valid gateway (`invalid-config`, with
 * every mistake in `issues`). `message` says what to change.
 */
export class ConfigFileError extends Schema.TaggedError<ConfigFileError>()("ConfigFileError", {
  path: Schema.String,
  message: Schema.String,
  code: Schema.optionalKey(Schema.Literals(["no-config", "invalid-config"])),
  issues: Schema.optionalKey(Schema.Array(ConfigFileIssue))
}) {}

/**
 * Where relative paths in the config resolve when the config's own folder is not the place: the container image
 * sets it to `/var/lib/ot-gateway`, the data volume. Empty or unset means the config's folder.
 */
export const dataDirectory = Config.String("OT_GATEWAY_DATA_DIR").pipe(
  Config.option,
  Config.map(Option.filter((directory) => directory !== ""))
)

/** SQLite names that are not files in a folder: an in-memory database, a `file:` URI. */
const notAFile = (path: string) => path === ":memory:" || path.startsWith("file:")

const resolvePath = (base: string, path: string) => (isAbsolute(path) || notAFile(path) ? path : resolve(base, path))

/** `folder` with every link in it resolved, also when its last parts are not there yet. */
const realFolder = (folder: string): string => {
  try {
    return realpathSync(folder)
  } catch {
    const parent = dirname(folder)
    return parent === folder ? folder : join(realFolder(parent), basename(folder))
  }
}

/**
 * The files SQLite keeps beside a database, and the database itself; the same for the outbox of a public test broker,
 * whatever broker the config names now, since the status page can change that while the gateway runs.
 */
const databaseSuffixes = ["", publicBrokerSuffix].flatMap((name) =>
  ["", "-wal", "-shm", "-journal"].map((suffix) => `${name}${suffix}`)
)

/**
 * Why the gateway does not open the databases `config` (its paths resolved) names, or undefined when it does. For a
 * `run` or `start` in a folder Docker Compose also runs, where the config is one the container may write: the
 * databases are files of the config's folder, or of the one `OT_GATEWAY_DATA_DIR` names in the environment of
 * whoever starts it, and no links.
 */
export const databasePathHeld = (
  config: Pick<GatewayConfig, "buffer" | "history">,
  configPath: string,
  dataFolder: string | undefined = process.env["OT_GATEWAY_DATA_DIR"]
): ConfigFileError | undefined => {
  const folder = dirname(resolve(configPath))
  const roots = [folder, ...(dataFolder === undefined || dataFolder === "" ? [] : [resolve(dataFolder)])].map(
    realFolder
  )
  for (const [key, path] of [
    ["buffer.path", config.buffer?.path],
    ["history.path", config.history?.path]
  ] as const) {
    if (path === undefined || path === ":memory:") continue
    const parent = path.startsWith("file:") ? undefined : realFolder(dirname(resolve(path)))
    const within = parent !== undefined && roots.some((root) => parent === root || parent.startsWith(`${root}${sep}`))
    const linked = within ? databaseSuffixes.find((suffix) => isLinkSync(`${path}${suffix}`)) : undefined
    if (within && linked === undefined) continue
    return new ConfigFileError({
      path: configPath,
      code: "invalid-config",
      message: within
        ? `${key}: ${path}${linked ?? ""} is a link, which the gateway does not follow in a folder Docker Compose also runs: put the file itself there, or name another path`
        : `${key}: ${path} is outside ${folder}, and Docker Compose also runs this folder: use a path in it, or set OT_GATEWAY_DATA_DIR to the database's folder in the shell that starts the gateway (not in ot-gateway.env)`,
      issues: [{ path: key, message: within ? "a link" : "outside the config's folder" }]
    })
  }
  return undefined
}

/**
 * `mqtt` with the files of its `tls` block resolved against `folder`, the config's own: certificates are put next
 * to the config by a person, so `OT_GATEWAY_DATA_DIR` does not move them as it moves the outbox.
 */
export const resolveTlsPaths = (mqtt: MqttSettings, folder: string): MqttSettings => {
  const tls = mqtt.tls
  if (tls === undefined) return mqtt
  return {
    ...mqtt,
    tls: {
      ...tls,
      ...(tls.caFile === undefined ? {} : { caFile: resolve(folder, tls.caFile) }),
      ...(tls.certFile === undefined ? {} : { certFile: resolve(folder, tls.certFile) }),
      ...(tls.keyFile === undefined ? {} : { keyFile: resolve(folder, tls.keyFile) })
    }
  }
}

/**
 * `config` with its relative file paths resolved: `buffer.path` and `history.path` against the folder `base`,
 * the files of `mqtt.tls`, `status.tls` and `bacnet.sc` against `folder`, the config's own (`base` when none is given).
 */
export const resolveConfigPaths = (config: GatewayConfig, base: string, folder: string = base): GatewayConfig => ({
  ...config,
  mqtt: resolveTlsPaths(config.mqtt, folder),
  // The BACnet/SC certificates too: the site's integrator hands them over as files, put next to the config.
  ...(config.bacnet.sc === undefined
    ? {}
    : {
        bacnet: {
          ...config.bacnet,
          sc: {
            ...config.bacnet.sc,
            caFile: resolve(folder, config.bacnet.sc.caFile),
            certFile: resolve(folder, config.bacnet.sc.certFile),
            ...(config.bacnet.sc.keyFile === undefined ? {} : { keyFile: resolve(folder, config.bacnet.sc.keyFile) })
          }
        }
      }),
  // The status page's certificate is put next to the config by a person, as the broker's are.
  ...(config.status?.tls === undefined
    ? {}
    : {
        status: {
          ...config.status,
          tls: {
            ...config.status.tls,
            certFile: resolve(folder, config.status.tls.certFile),
            keyFile: resolve(folder, config.status.tls.keyFile)
          }
        }
      }),
  ...(config.buffer === undefined ? {} : { buffer: { ...config.buffer, path: resolvePath(base, config.buffer.path) } }),
  ...(config.history === undefined
    ? {}
    : { history: { ...config.history, path: resolvePath(base, config.history.path) } })
})

/** How many kinds of mistake the message names when there are many; check --json has every one. */
const KINDS = 5

/** Mistakes grouped by what is wrong, in the order first seen, each with the paths it is at. */
export const mistakeKinds = (issues: ReadonlyArray<{ readonly path?: string; readonly message: string }>) => {
  const byMessage = new Map<string, Array<string>>()
  for (const issue of issues) {
    const paths = byMessage.get(issue.message) ?? []
    if (issue.path !== undefined) paths.push(issue.path)
    byMessage.set(issue.message, paths)
  }
  return [...byMessage]
}

/**
 * Many mistakes in a few lines: a mistake repeated on every device (a column missing from a points list) is one
 * line with the first paths and how many more, rather than a line pair for each of 3,000 points.
 */
export const mistakesText = (issues: ReadonlyArray<{ readonly path?: string; readonly message: string }>) => {
  const kinds = mistakeKinds(issues)
  return [
    `${plural(issues.length, "mistake")}${kinds.length > 1 ? `, ${plural(kinds.length, "kind")}` : ""}`,
    ...kinds
      .slice(0, KINDS)
      .flatMap(([message, paths]) => [message, ...(paths.length === 0 ? [] : [`  at ${named(paths, 3)}`])]),
    ...(kinds.length > KINDS ? [`and ${plural(kinds.length - KINDS, "other kind")}`] : []),
    "check --json lists every mistake with its path"
  ].join("\n")
}

export const loadConfig = Effect.fn("loadConfig")(function* (path: string) {
  const text = yield* readRegularFile(path, MAX_CONFIG_BYTES).pipe(
    Effect.catchReason("PlatformError", "NotFound", () =>
      Effect.fail(
        new ConfigFileError({
          path,
          code: "no-config",
          message: `no config at ${path}. To see the gateway work first, run ot-gateway demo. To write your own, run ot-gateway init. ot-gateway --help lists every command.`
        })
      )
    )
  )
  const config = yield* parseConfig(text).pipe(
    Effect.catchTag("SchemaError", (error) => {
      // A mistake in the file as a whole (not JSON at all) has no path.
      const issues = configIssues(error.issue).map((issue) =>
        issue.path.length === 0 ? { message: issue.message } : { path: issue.path.join("."), message: issue.message }
      )
      return Effect.fail(
        new ConfigFileError({
          path,
          code: "invalid-config",
          message: `${path} is not a valid config${issues.length <= LISTED ? `:\n${error.message}` : `: ${mistakesText(issues)}`}`,
          issues
        })
      )
    })
  )
  yield* loadFolderEnv(path)
  const source = yield* configFileSource(path)
  const resolved = source.resolve(config)
  configFiles.set(resolved.mqtt, source.path)
  return resolved
})

/**
 * The gateway's folder holds ot-gateway.env too: started from elsewhere (a checkout's root), the CLI finds the
 * broker password there as well. main.ts has read the working directory's already, and set variables win.
 */
export const loadFolderEnv = (path: string) =>
  Effect.sync(() => {
    // Two folders in one process (the MCP server, a command run from elsewhere): each config's own file says its
    // secrets, and what another gateway's file said is not passed on.
    dropOtherFolders(composeFolderOf(path), composeFolderOf)
    const folder = dirname(resolve(path))
    if (folder === process.cwd()) return
    loadEnvFile(join(folder, envFileName), process.env, { overOthersBut: process.env["OT_GATEWAY_ENV_FILE"] })
  })

const configFiles = new WeakMap<MqttSettings, string>()

/** The config file `settings` were loaded from (`loadConfig`), absolute; undefined for settings made otherwise. */
export const configFileOf = (settings: MqttSettings) => configFiles.get(settings)

/**
 * The config file at `path` as the status page's editor needs it: its absolute path, and how a config saved there
 * gets its relative paths resolved, the same way as at start.
 */
export const configFileSource = Effect.fn("configFileSource")(function* (path: string) {
  const absolute = resolve(path)
  const folder = dirname(absolute)
  const base = Option.getOrElse(yield* dataDirectory, () => folder)
  return { path: absolute, resolve: (config: GatewayConfig) => resolveConfigPaths(config, base, folder) }
})
