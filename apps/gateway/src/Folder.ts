/**
 * The folder a gateway runs from with Docker Compose: `compose.yaml` (packaging/compose.yaml) at the top, and in
 * `config/` the gateway's own files: `ot-gateway.json` and `ot-gateway.env`, the one place for what does not belong
 * in the config: the broker password (left empty for the operator, when the broker needs a login) and the
 * telemetry variables (commented out). `init` writes compose.yaml above the config's folder and the env file next to
 * the config.
 *
 * Compose mounts `config/` alone, writable (the status page saves the config there), and never the folder that
 * holds compose.yaml: a gateway that could write there could add a `compose.override.yaml` or a `.env`, or change
 * compose.yaml itself (privileged, the Docker socket, another image), and own the machine at the next `up`.
 *
 * On macOS and Windows there is no compose.yaml (`dockerDesktopReason`): the gateway runs there with `start`.
 *
 * Neither file is ever replaced: a compose.yaml may have been edited, and an env file holds a secret. The env
 * file is created readable by its owner only, and nothing here reads it back.
 */
import type { GatewayConfig } from "@ot-gateway/core"
import { Effect, FileSystem, Path } from "effect"
import { existsSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

/** packaging/compose.yaml, as installed next to this app: in a checkout, the npm package and the image alike. */
export const composeTemplatePath = fileURLToPath(new URL("../../../packaging/compose.yaml", import.meta.url))

/**
 * The name a gateway's folder gets in Docker: the Compose project, its container, and with `_data` its volume.
 * `ot-gateway-<site>-<building>`, as init names the MQTT client, and the gateway's `id` when it is not the default.
 * Two folders on one machine need two names: Compose takes one name for one gateway, so `up` in the second folder
 * would replace the first one's container and take its volume. The template's own name, `ot-gateway`, is what every
 * folder had until v0.43.0; a folder that has it keeps it, and with it its outbox and history.
 */
export const composeNameFor = (config: Pick<GatewayConfig, "site" | "building" | "id">) =>
  ["ot-gateway", config.site, config.building, ...(config.id === "main" ? [] : [config.id])].join("-")

/** The template (packaging/compose.yaml) with `name` as its project and container, and in the comment on its volume. */
export const withComposeName = (template: string, name: string) =>
  template
    .replace(/^name: ot-gateway$/m, () => `name: ${name}`)
    .replace(/^( *container_name: )ot-gateway$/m, (_, key: string) => `${key}${name}`)
    .replace("`ot-gateway_data`", () => `\`${name}_data\``)

/**
 * Why there is no compose.yaml on macOS and Windows: Docker Desktop runs containers in a VM that reaches no device on
 * the LAN, so the gateway runs on the machine itself (`ot-gateway start`). `ot-gateway up --force` writes one anyway.
 */
export const dockerDesktopReason =
  "Docker Desktop on this machine cannot reach devices on the LAN, so the gateway runs here with ot-gateway start (up --force writes compose.yaml for simulated devices)"

/** The config's name: compose.yaml mounts `./config` and runs its `ot-gateway.json`. */
export const folderConfigName = "ot-gateway.json"

/** The folder beside compose.yaml that holds the gateway's files, the only one Compose mounts. */
export const configFolderName = "config"

/**
 * Moves a folder made before config/ into it, run in that folder: the config and its .bak, and the env file when
 * there is one (a plain `mv` of a missing file would stop the chain). Files `mqtt.tls` or `status.tls` name move by hand.
 */
export const moveIntoConfigFolder = `mkdir -p ${configFolderName} && mv ot-gateway.json* ${configFolderName}/ && { [ ! -e ot-gateway.env ] || mv ot-gateway.env ${configFolderName}/; }`

/** Where a folder's config is: `config/ot-gateway.json`. */
export const folderConfigPath = (folder: string) => join(folder, configFolderName, folderConfigName)

/**
 * The config a command reads when it names none: `./ot-gateway.json` where a folder has it at the top (a folder
 * without Compose, or one made before `config/`), else `config/ot-gateway.json`, as init writes it.
 */
export const defaultConfigIn = (cwd: string) =>
  existsSync(join(cwd, folderConfigName)) ? folderConfigName : join(configFolderName, folderConfigName)

/** The folder that holds compose.yaml for the config at `config`: the one above its `config/`, else its own. */
export const composeFolderOf = (config: string) => {
  const folder = dirname(resolve(config))
  return basename(folder) === configFolderName ? dirname(folder) : folder
}

/** Whether `config` is where compose.yaml runs it: `ot-gateway.json` in a folder named `config`. */
export const isComposeConfig = (config: string) =>
  basename(config) === folderConfigName && basename(dirname(resolve(config))) === configFolderName

export interface FolderFiles {
  /** Files written now. */
  readonly written: ReadonlyArray<string>
  /** Files that were there already and were left as they are. */
  readonly kept: ReadonlyArray<string>
  /** Why compose.yaml was not written, when it was not. */
  readonly noCompose?: string | undefined
}

/**
 * The env file's text: the password variable, empty, when the broker needs a login, and the telemetry
 * variables commented out, so the operator finds where both go without reading the docs first.
 */
export const envFileText = (passwordEnv: string | undefined, timeZone?: string) =>
  [
    "# Secrets and settings for this gateway, kept out of ot-gateway.json. The gateway and ot-gateway read",
    "# this file; keep it yours alone (chmod 600) and out of git.",
    ...(passwordEnv === undefined ? [] : ["", "# The MQTT broker password.", `${passwordEnv}=`]),
    // A container knows no time zone of its host (mounting /etc/localtime does not reach Node), so the gateway's own
    // log lines would be in UTC while the ot-gateway command shows this machine's time.
    ...(timeZone === undefined || timeZone === "" || timeZone === "UTC"
      ? []
      : ["", "# This machine's time zone (IANA), so the gateway's log lines show its clock time.", `TZ=${timeZone}`]),
    "",
    "# Telemetry: uncomment and fill in to send traces, metrics and logs over OTLP (observability/README.md).",
    "# OTEL_EXPORTER_OTLP_ENDPOINT=https://otlp.example.com/otlp",
    "# OTEL_EXPORTER_OTLP_HEADERS=Authorization=Basic%20<token>",
    "# OTEL_TRACES_EXPORTER=otlp",
    "# OTEL_METRICS_EXPORTER=otlp",
    "# OTEL_LOGS_EXPORTER=otlp",
    "# OTEL_RESOURCE_ATTRIBUTES=deployment.environment=production",
    "# OTEL_TRACES_SAMPLER=traceidratio",
    "# OTEL_TRACES_SAMPLER_ARG=0.1",
    ""
  ].join("\n")

/**
 * Writes ot-gateway.env next to the config at `configPath`, and compose.yaml in the folder above its `config/`. A
 * dry run writes nothing and says what it would write.
 */
export const writeFolderFiles = Effect.fn("writeFolderFiles")(function* (
  configPath: string,
  config: GatewayConfig,
  options: { readonly dryRun?: boolean; readonly timeZone?: string; readonly platform?: string } = {}
) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const folder = path.dirname(configPath)
  const written: Array<string> = []
  const kept: Array<string> = []

  const create = Effect.fnUntraced(function* (file: string, text: string, mode: number) {
    if (yield* fs.exists(file)) return kept.push(file)
    if (options.dryRun !== true) yield* fs.writeFileString(file, text, { flag: "wx", mode })
    return written.push(file)
  })

  const noCompose =
    options.platform === "darwin" || options.platform === "win32"
      ? dockerDesktopReason
      : isComposeConfig(configPath)
        ? undefined
        : `compose.yaml runs ./${configFolderName}/${folderConfigName}; this config is ${configPath}`
  if (options.dryRun !== true) yield* fs.makeDirectory(folder, { recursive: true })
  if (noCompose === undefined) {
    yield* create(
      path.join(composeFolderOf(configPath), "compose.yaml"),
      withComposeName(yield* fs.readFileString(composeTemplatePath), composeNameFor(config)),
      0o644
    )
  }
  yield* create(path.join(folder, "ot-gateway.env"), envFileText(config.mqtt.passwordEnv, options.timeZone), 0o600)
  return { written, kept, noCompose } satisfies FolderFiles
})
