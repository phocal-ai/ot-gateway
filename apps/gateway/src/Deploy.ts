/**
 * `ot-gateway up`, `down`, `restart` and `upgrade`: the gateway of a folder under Docker Compose, in one command
 * each, and done only when values flow.
 *
 *   up        checks the config, writes compose.yaml when the folder has none (as init does), runs
 *             `docker compose up -d`, then waits until every point has a value
 *   restart   the same, with the container recreated (`--force-recreate`): it reads the config and
 *             ot-gateway.env again
 *   down      `docker compose down`: the container stops; the outbox and history volume stay
 *   upgrade   finds the newest release (or `--to <tag>`), pulls it, checks the config with the new release's own
 *             `check`, writes its tag into compose.yaml, recreates the gateway and waits until the points that had a
 *             value before have one again from the new release; if they do not, it writes the old tag back,
 *             recreates the old gateway and says why. `--check` only says whether there is a newer release.
 *
 * `upgrade`, `up` and `restart` hold the folder's upgrade lock while they run, so one changes the gateway at a time,
 * and the lock records what an upgrade killed halfway had moved away from, so the next one puts it back.
 *
 * Every failure is a `DeployFailed` with a `code`, a `hint` (what to check) and `next` (one command to run), as
 * `doctor`'s findings have them. Docker runs through the `Docker` service, so tests script it.
 *
 * Docker Desktop (macOS, Windows) runs containers in a VM that does not reach devices on the LAN and drops BACnet
 * broadcasts, so `up`, `restart` and `upgrade` refuse there unless `--force` (a simulated device, a test broker).
 */
import { type DeviceStatus, isDeviceLate } from "@ot-gateway/api"
import { type GatewayConfig, monotonicMillis } from "@ot-gateway/core"
import {
  Console,
  Context,
  Duration,
  Effect,
  FileSystem,
  Layer,
  Option,
  type PlatformError,
  Clock,
  Ref,
  Result,
  Schedule,
  Schema,
  type Scope,
  Semaphore,
  Stream
} from "effect"
import { randomBytes } from "node:crypto"
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { hostname } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { redactText } from "./Support.ts"
import { DEFAULT_DEBUG_HOURS } from "./DebugRun.ts"
import { defaultConfigPath } from "./Import.ts"
import { DEPLOY_FILE, type DeployRecord, writeDeployRecord } from "./DeployRecord.ts"
import { envFileName } from "./EnvFile.ts"
import {
  composeFolderOf,
  composeNameFor,
  composeTemplatePath,
  configFolderName,
  folderConfigName,
  folderConfigPath,
  isComposeConfig,
  moveIntoConfigFolder,
  withComposeName
} from "./Folder.ts"
import { compareReleases, gatewayVersionOf, parseRelease, type Release, versionName } from "./GatewayRelease.ts"
import { type ExpectedGateway, gatewayName, statusUrlOf } from "./GatewayTarget.ts"
import { dockerDesktopNote } from "./Init.ts"
import { loadConfig } from "./LoadConfig.ts"
import { withoutControls } from "./Discover.ts"
import { isLink } from "./SafeFile.ts"
import { temporaryBeside, writeAtomically, writeNewFile } from "./TempFile.ts"
import { shellArgument } from "./Output.ts"
import { fetchGatewayStatus, hintsFor, type GatewayAnswerUnreadable, type GatewayUnreachable } from "./StatusReport.ts"
import { count, named, plural } from "./Words.ts"

// ---------------------------------------------------------------------------------------------------------------
// Errors

export const DeployCode = Schema.Literals([
  "docker-desktop",
  "compose-config-name",
  "env-file-unusable",
  "no-compose",
  "docker-missing",
  "docker-permission",
  "docker-not-running",
  "compose-missing",
  "compose-failed",
  "docker-timeout",
  "gateway-not-answering",
  "wrong-gateway",
  "old-release",
  "device-failing",
  "values-missing",
  "no-status-page",
  "compose-no-tag",
  "compose-no-command",
  "compose-name-taken",
  "compose-renamed",
  "tag-overridden",
  "release-lookup-failed",
  "pull-failed",
  "config-rejected",
  "upgrade-rolled-back",
  "rollback-failed",
  "upgrade-running",
  "upgrade-lock-failed",
  "background-unsupported",
  "background-failed",
  "already-running",
  "gateway-exited",
  "pid-unconfirmed"
])
export type DeployCode = typeof DeployCode.Type

/** Something kept the gateway from running, or from running with values, under Compose. */
export class DeployFailed extends Schema.TaggedError<DeployFailed>()("DeployFailed", {
  message: Schema.String,
  code: DeployCode,
  hint: Schema.optionalKey(Schema.String),
  next: Schema.optionalKey(Schema.String)
}) {}

// ---------------------------------------------------------------------------------------------------------------
// Docker

/** What one `docker` command did. */
export interface DockerResult {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

/** The `docker` command line: run with arguments, its output collected. */
export class Docker extends Context.Service<
  Docker,
  {
    /** Runs `docker <args>` until it exits, within `timeout`; a non-zero exit is a result, not a failure. */
    readonly run: (
      args: ReadonlyArray<string>,
      options: { readonly timeout: Duration.Input }
    ) => Effect.Effect<DockerResult, DeployFailed>
  }
>()("@ot-gateway/gateway/Docker") {}

const dockerMissing = (detail: string) =>
  new DeployFailed({
    code: "docker-missing",
    message: `docker could not be started: ${detail}`,
    hint: "Install Docker Engine with its Compose plugin (docs/raspberry-pi-install.md, step 5)",
    next: "curl -fsSL https://get.docker.com | sh"
  })

const collect = (stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>) =>
  Stream.mkString(Stream.decodeText(stream))

/** What docker and its Compose plugin need of the shell: where they are, whose settings, which daemon and proxy. */
const DOCKER_ENV =
  /^(PATH|HOME|USER|LOGNAME|USERPROFILE|APPDATA|LOCALAPPDATA|PROGRAMDATA|PROGRAMFILES|SYSTEMROOT|PATHEXT|TMPDIR|TEMP|TMP|LANG|LC_.*|TZ|XDG_.*|SSH_AUTH_SOCK|DBUS_SESSION_BUS_ADDRESS|GNUPGHOME|SSL_CERT_FILE|SSL_CERT_DIR|DOCKER_.*|COMPOSE_.*|BUILDKIT_.*|BUILDX_.*|OT_GATEWAY_TAG|OT_GATEWAY_IMAGE|(?:https?|all|no)_proxy)$/i

/**
 * The environment `docker` is started with: `DOCKER_ENV` and the variables compose.yaml itself names (`fromCompose`).
 * Compose fills `${NAME}` in the files it reads from its environment, the gateway's env file among them in a
 * compose.yaml with `env_file`, so what else the shell holds stays out of it.
 */
export const dockerEnv = (
  env: Readonly<Record<string, string | undefined>>,
  fromCompose: ReadonlySet<string> = new Set()
): Record<string, string> =>
  Object.fromEntries(
    Object.entries(env).flatMap(([name, value]) =>
      value !== undefined && (DOCKER_ENV.test(name) || fromCompose.has(name)) ? [[name, value]] : []
    )
  )

/** The variables a compose file takes from the environment: `$NAME`, `${NAME…}`, and a list entry that is a name alone. */
export const composeFileVariables = (text: string): ReadonlySet<string> => {
  const lines = text
    .split("\n")
    .filter((line) => !/^\s*#/.test(line))
    .join("\n")
  return new Set([
    ...[...lines.matchAll(/(?<!\$)(?:\$\$)*\$\{?([A-Za-z_][A-Za-z0-9_]*)/g)].map((match) => match[1] ?? ""),
    ...[...lines.matchAll(/^\s*-\s*["']?([A-Z_][A-Z0-9_]*)["']?\s*$/gm)].map((match) => match[1] ?? ""),
    ...[...lines.matchAll(/^\s*([A-Z_][A-Z0-9_]*):\s*$/gm)].map((match) => match[1] ?? "")
  ])
}

/** The variables the compose.yaml of a `docker compose -f <file> …` names. */
const composeVariables = (fs: FileSystem.FileSystem, args: ReadonlyArray<string>) => {
  const file = args[0] === "compose" && args[1] === "-f" ? args[2] : undefined
  return file === undefined
    ? Effect.succeed<ReadonlySet<string>>(new Set())
    : fs.readFileString(file).pipe(
        Effect.map(composeFileVariables),
        Effect.orElseSucceed((): ReadonlySet<string> => new Set())
      )
}

/** The `docker` on this machine's PATH. */
export const dockerLayer = Layer.effect(
  Docker,
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const fs = yield* FileSystem.FileSystem
    const run = (args: ReadonlyArray<string>, options: { readonly timeout: Duration.Input }) =>
      Effect.scoped(
        Effect.gen(function* () {
          const handle = yield* spawner.spawn(
            ChildProcess.make("docker", args, {
              stdin: "ignore",
              extendEnv: false,
              env: dockerEnv(process.env, yield* composeVariables(fs, args))
            })
          )
          const [stdout, stderr, exitCode] = yield* Effect.all(
            [collect(handle.stdout), collect(handle.stderr), handle.exitCode],
            { concurrency: "unbounded" }
          )
          return { exitCode: Number(exitCode), stdout, stderr } satisfies DockerResult
        })
      ).pipe(
        Effect.mapError((error) => dockerMissing(error.message)),
        Effect.timeoutOrElse({
          duration: options.timeout,
          orElse: () =>
            Effect.fail(
              new DeployFailed({
                code: "docker-timeout",
                message: `docker ${args.slice(0, 2).join(" ")} did not finish within ${Duration.format(Duration.fromInputUnsafe(options.timeout))}`,
                hint: "A pull over a slow uplink, or a Docker daemon that hangs: docker ps answers when the daemon works",
                next: "docker ps"
              })
            )
        })
      )
    return Docker.of({ run })
  })
)

/** What started the release about to start, for its `gateway-started` event (DeployRecord.ts). Best effort. */
const recordDeploy = (paths: DeployPaths, record: Omit<DeployRecord, "at">) =>
  Effect.flatMap(Clock.currentTimeMillis, (at) =>
    writeDeployRecord(join(paths.configFolder, DEPLOY_FILE), { ...record, at })
  )

/** A gateway log entry's first line: `[08:13:22.123] ERROR (#12): …`, as Effect's default logger writes it. */
const LOG_ENTRY_START = /^\[[^\]]*\] (TRACE|DEBUG|INFO|WARN|ERROR|FATAL) \(#\d+\)/

/**
 * The gateway's last words in its log's tail: the last warning or error entry (else the last entry), with the
 * lines its annotations take joined into one, at most 300 characters. A log of other lines gives its last line
 * that says something, not a lone brace.
 */
export const lastLogEntry = (log: string): string | undefined => {
  // Colors, where the log went to a terminal, are not words.
  // oxlint-disable-next-line no-control-regex
  const lines = log.replace(/\u001b\[[0-9;]*m/g, "").split("\n")
  const starts = lines.flatMap((line, index) => (LOG_ENTRY_START.test(line) ? [index] : []))
  const loud = starts.findLast((index) => /\] (WARN|ERROR|FATAL) /.test(lines[index] ?? ""))
  const start = loud ?? starts.at(-1)
  const entry =
    start === undefined
      ? lines.findLast((line) => /[\p{L}\p{N}]/u.test(line))
      : lines
          .slice(start, starts.find((index) => index > start) ?? lines.length)
          .join(" ")
          .replace(LOG_ENTRY_START, "$1")
  // Any other escape in the log (a device's name, a topic) is not printed as one.
  const text = entry === undefined ? undefined : withoutControls(entry.replace(/\s+/g, " ")).trim()
  if (text === undefined || text === "") return undefined
  return text.length > 300 ? `${text.slice(0, 299)}…` : text
}

/**
 * The last line Docker wrote on stderr (else stdout): its reason, in its words, without what it quotes of an env file
 * (`failed to read …/ot-gateway.env: line 3: unexpected character …`), which holds the passwords.
 */
export const lastLine = (result: DockerResult) =>
  redactText(whole(result), []).replace(/(\benv\b.*?\bline \d+)\b.*$/i, "$1 is not a line NAME=value")

const whole = (result: DockerResult) =>
  (result.stderr.trim() === "" ? result.stdout : result.stderr)
    .split("\n")
    .map((line) => line.trim())
    .findLast((line) => line !== "") ?? `exit code ${result.exitCode}`

/**
 * A failed docker command as a finding: Docker not reachable (permission, daemon not running), Compose missing,
 * or else the command's own failure (`code`).
 */
export const dockerFailure = (result: DockerResult, code: DeployCode, what: string, next: string) => {
  const reason = lastLine(result)
  const all = `${result.stderr}\n${result.stdout}`
  if (/permission denied/i.test(all) && /docker\.sock|docker API|daemon/i.test(all)) {
    return new DeployFailed({
      code: "docker-permission",
      message: `Docker refused access: ${reason}`,
      hint: 'Add yourself to the docker group: sudo usermod -aG docker "$USER", then log out and in again',
      next: "newgrp docker"
    })
  }
  if (
    /Cannot connect to the Docker daemon|failed to connect to the docker API|Is the docker daemon running/i.test(all)
  ) {
    return new DeployFailed({
      code: "docker-not-running",
      message: `Docker is not running: ${reason}`,
      hint: "Start the Docker daemon, and enable it so it starts at boot",
      next: "sudo systemctl enable --now docker"
    })
  }
  if (/'compose' is not a docker command|unknown command "compose"|unknown shorthand flag: 'f'/i.test(all)) {
    return new DeployFailed({
      code: "compose-missing",
      message: `docker has no compose command: ${reason}`,
      hint: "Install the Docker Compose plugin (docker compose, not the old docker-compose)",
      next: "sudo apt-get install -y docker-compose-plugin"
    })
  }
  return new DeployFailed({ code, message: `${what}: ${reason}`, next })
}

// ---------------------------------------------------------------------------------------------------------------
// The folder

export interface DeployPaths {
  /** The config, as named (or the folder's config/ot-gateway.json). */
  readonly config: string
  /** The folder that holds compose.yaml, absolute: Compose sends absolute paths to the daemon. */
  readonly folder: string
  /** The config's own folder, absolute: the only one Compose mounts (`config/`). */
  readonly configFolder: string
  readonly compose: string
}

/** The config folder of a gateway under Compose that holds `folder` (or is it): a `config` with a compose.yaml above. */
const gatewayFolderAround = Effect.fnUntraced(function* (folder: string) {
  const fs = yield* FileSystem.FileSystem
  for (let at = folder; dirname(at) !== at; at = dirname(at)) {
    if (basename(at) === configFolderName && (yield* fs.exists(join(dirname(at), "compose.yaml")))) return at
  }
  return undefined
})

/**
 * The config and compose.yaml for `target`: a config file, or a folder holding `config/ot-gateway.json` (or, made
 * before `config/`, `ot-gateway.json` at the top, which `up` then refuses with the move to make).
 */
export const deployPaths = Effect.fn("deployPaths")(function* (target: string) {
  const fs = yield* FileSystem.FileSystem
  const isDirectory = (path: string) =>
    fs.stat(path).pipe(
      Effect.map((info) => info.type === "Directory"),
      Effect.orElseSucceed(() => false)
    )
  const isFolder = (yield* isDirectory(target)) && basename(resolve(target)) !== folderConfigName
  // The config folder itself, named instead of the folder above it, which holds its compose.yaml.
  const isConfigFolder =
    isFolder &&
    basename(resolve(target)) === configFolderName &&
    (yield* fs.exists(join(dirname(resolve(target)), "compose.yaml")))
  const older =
    isFolder && !(yield* fs.exists(folderConfigPath(target))) && (yield* fs.exists(join(target, folderConfigName)))
  const config = !isFolder
    ? target
    : older || isConfigFolder
      ? join(target, folderConfigName)
      : folderConfigPath(target)
  if (yield* isDirectory(config)) {
    return yield* new DeployFailed({
      code: "compose-config-name",
      message: `${config} is a folder, not the gateway's config file`,
      hint: `Look at what is in it before you move it away, then put the config back as a file: ${folderConfigName}.bak beside it is the one before the last save`,
      next: `ls -la ${shellArgument(dirname(resolve(config)))}`
    })
  }
  const folder = composeFolderOf(resolve(config))
  const within = yield* gatewayFolderAround(folder)
  if (within !== undefined) {
    return yield* new DeployFailed({
      code: "compose-config-name",
      message: `${folder} is inside ${within}, the config folder of another gateway, which that gateway may write: nothing is run from there`,
      hint: "Keep each gateway's folder outside the other's config/",
      next: `ls -la ${shellArgument(within)}`
    })
  }
  return {
    config,
    folder,
    configFolder: dirname(resolve(config)),
    compose: join(folder, "compose.yaml")
  } satisfies DeployPaths
})

/** The `docker compose` arguments for the folder's compose.yaml. */
const composeArgs = (paths: DeployPaths, ...args: ReadonlyArray<string>) => [
  "compose",
  "-f",
  paths.compose,
  "--project-directory",
  paths.folder,
  ...args
]

/** How a person runs Compose for the folder: `docker compose`, with `-f` when it is not the working directory. */
export const composeCommand = (paths: DeployPaths, cwd: string, args: string) =>
  resolve(cwd) === paths.folder ? `docker compose ${args}` : `docker compose -f ${shellArgument(paths.compose)} ${args}`

const tagPattern = /(\$\{OT_GATEWAY_TAG:-)([^}]*)(\})/

/**
 * The release compose.yaml runs: the default of `${OT_GATEWAY_TAG:-…}`, with its digest when upgrade pinned one
 * (`v0.31.0@sha256:…`).
 */
export const composeTag = (text: string) => tagPattern.exec(text)?.[2]

/** A compose tag without the digest upgrade pins it to: `v0.31.0@sha256:…` is `v0.31.0`. */
export const releaseOf = (tag: string) => tag.split("@")[0] ?? tag

/** An image name as Docker shortens it: `docker.io/library/node` is `node`, `docker.io/acme/x` is `acme/x`. */
const shortImageName = (image: string) =>
  image.replace(/^(?:docker\.io|index\.docker\.io)\//, "").replace(/^library\//, "")

/** The image's digest from `docker image inspect`'s RepoDigests (`ghcr.io/…/ot-gateway@sha256:…`), for `image`. */
export const digestOf = (repoDigests: ReadonlyArray<string>, image: string) =>
  repoDigests
    .map((reference) => /^(.+)@(sha256:[0-9a-f]{64})$/.exec(reference))
    .find((match) => match !== null && shortImageName(match[1] ?? "") === shortImageName(image))?.[2]

/** The first release whose CLI reads a tag pinned to a digest (`v0.31.0@sha256:…`) as its release. */
export const PINNED_SINCE: Release = [0, 31, 0]

/**
 * Whether upgrade pins `tag` to its digest: a release (not `dev`, `latest` or another tag that is meant to move)
 * from PINNED_SINCE on, so going back to an older release leaves a tag its own CLI reads.
 */
export const isPinnedRelease = (tag: string) => {
  const release = parseRelease(tag)
  return release !== undefined && compareReleases(release, PINNED_SINCE) >= 0
}

/** compose.yaml with its release set to `tag`. */
export const withComposeTag = (text: string, tag: string) => text.replace(tagPattern, `$1${tag}$3`)

/** A `command: [...]` on one line, with a comment after it or not. */
const commandLine = /^([ \t]*command:[ \t]*\[)([^\]\n]*)(\][ \t]*(?:#.*)?)$/

const indentOf = (line: string) => /^[ \t]*/.exec(line)?.[0].length ?? 0

/**
 * Where the `gateway` service's command is in compose.yaml's lines, and its parts: only within that service's block,
 * so another service's command (a broker beside it) is never taken for it. Undefined when that block has no
 * `command: [...]` on one line.
 */
const gatewayCommand = (lines: ReadonlyArray<string>) => {
  const service = lines.findIndex((line) => /^[ \t]+gateway:[ \t]*(?:#.*)?$/.test(line))
  if (service === -1) return undefined
  const indent = indentOf(lines[service] ?? "")
  for (let index = service + 1; index < lines.length; index++) {
    const line = lines[index] ?? ""
    if (line.trim() === "" || line.trim().startsWith("#")) continue
    if (indentOf(line) <= indent) return undefined
    const match = commandLine.exec(line)
    if (match !== null) return { index, start: match[1] ?? "", items: splitItems(match[2] ?? ""), end: match[3] ?? "" }
    if (/^[ \t]*command:/.test(line)) return undefined
  }
  return undefined
}

/** A flow sequence's items, split on the commas outside quotes. */
const splitItems = (text: string) => {
  const items: Array<string> = []
  let current = ""
  let quote: string | undefined
  for (const char of text) {
    if (quote === undefined && char === ",") {
      items.push(current.trim())
      current = ""
      continue
    }
    if (char === '"' || char === "'") quote = quote === undefined ? char : quote === char ? undefined : quote
    current += char
  }
  items.push(current.trim())
  return items.filter((item) => item !== "")
}

const unquoted = (item: string) => item.trim().replace(/^(["'])(.*)\1$/, "$2")

/**
 * The `--debug-hours` that compose.yaml's command runs the gateway with, the default when it gives `--debug` alone;
 * undefined when it runs without `--debug` or has no command on one line.
 */
export const composeDebugHours = (text: string, defaultHours: number): number | undefined => {
  const items = (gatewayCommand(text.split("\n"))?.items ?? []).map(unquoted)
  if (!items.includes("--debug")) return undefined
  const at = items.indexOf("--debug-hours")
  const given = at === -1 ? items.find((item) => item.startsWith("--debug-hours="))?.slice(14) : items[at + 1]
  const hours = given === undefined ? defaultHours : Number(given)
  return Number.isFinite(hours) ? hours : defaultHours
}

/**
 * compose.yaml with the gateway's command running it in debug mode for `hours` (`run --debug`, commands refused), or
 * without debug mode when `hours` is undefined. `--allow-commands` goes too, since `run` refuses it without `--debug`.
 * Undefined when the gateway service has no `command: [...]` on one line to change.
 */
export const withComposeDebug = (text: string, hours: number | undefined): string | undefined => {
  const lines = text.split("\n")
  const command = gatewayCommand(lines)
  if (command === undefined) return undefined
  const kept: Array<string> = []
  for (let index = 0; index < command.items.length; index++) {
    const item = unquoted(command.items[index] ?? "")
    if (item === "--debug-hours") index++
    else if (item !== "--debug" && item !== "--allow-commands" && !item.startsWith("--debug-hours=")) {
      kept.push(command.items[index] ?? "")
    }
  }
  const args = hours === undefined ? kept : [...kept, "--debug", "--debug-hours", `"${hours}"`]
  lines[command.index] = `${command.start}${args.join(", ")}${command.end}`
  return lines.join("\n")
}

/** The image compose.yaml runs, without its tag: `ghcr.io/phocal-ai/ot-gateway`. */
export const composeImage = (text: string) => /image:\s*["']?([^\s"'$]+):\$\{OT_GATEWAY_TAG/.exec(text)?.[1]

/** A tag as given: `0.16.0` is `v0.16.0`; anything else as it is. */
export const tagName = (tag: string) => (/^\d+\.\d+\.\d+/.test(tag) ? `v${tag}` : tag)

/** Whether `tag` is a Docker tag (so it can go into compose.yaml as it is). */
export const isDockerTag = (tag: string) => /^[\w][\w.-]{0,127}$/.test(tag)

// ---------------------------------------------------------------------------------------------------------------
// Waiting for values

/** What the wait needs of the gateway's status. */
export interface GatewaySnapshot {
  readonly site: string
  readonly building: string
  readonly id: string
  /** The release it says it runs (`host.version`); absent before its first host sample. */
  readonly version: string | undefined
  readonly devices: ReadonlyArray<DeviceStatus>
  readonly now: number
}

export type FetchSnapshot = (
  url: string
) => Effect.Effect<GatewaySnapshot, GatewayUnreachable | GatewayAnswerUnreadable, FileSystem.FileSystem>

/** The status of the gateway at `url`, with every point's value. */
export const liveSnapshot: FetchSnapshot = (url) =>
  fetchGatewayStatus(url, "all").pipe(
    Effect.map((status) => ({
      site: status.site,
      building: status.building,
      id: status.id,
      version: gatewayVersionOf(status),
      devices: status.devices,
      now: status.now
    }))
  )

/** `device/point`, the key of a point. */
const pointKey = (device: string, point: string) => `${device}/${point}`

/** The points of `snapshot` that have a value. */
export const pointsWithValue = (snapshot: Pick<GatewaySnapshot, "devices">) =>
  new Set(
    snapshot.devices.flatMap((device) =>
      device.points.filter((point) => point.value !== undefined).map((point) => pointKey(device.id, point.id))
    )
  )

/** Values flow: every point asked for has a value. */
export interface ValuesFlowing {
  /** Points waited for. */
  readonly points: number
  /** Milliseconds from the start of the wait. */
  readonly ms: number
  /** The release that answered. */
  readonly version: string | null
}

type Observation =
  | { readonly _tag: "Flowing"; readonly points: number; readonly version: string | undefined }
  | { readonly _tag: "Unreachable"; readonly message: string }
  | { readonly _tag: "Other"; readonly found: string }
  | { readonly _tag: "OldRelease"; readonly version: string | undefined }
  | {
      readonly _tag: "Partial"
      readonly withValue: number
      readonly total: number
      readonly missing: ReadonlyArray<string>
      readonly failing: ReadonlyArray<DeviceStatus>
      readonly late: ReadonlyArray<DeviceStatus>
      readonly devices: number
    }

/** The line after the wait: how many points have a value, or that the gateway runs with no device to read yet. */
export const valuesFlowLine = (values: { readonly points: number; readonly ms: number }) =>
  values.points === 0
    ? "✓ the gateway runs; its config has no points yet, so there are no values to wait for: add devices on the status page (Settings), or with discover or import"
    : `✓ values flow: ${plural(values.points, "point")} with a value after ${Math.round(values.ms / 1000)} s`

/** What one status answer says: values flow, or what is missing. */
export const observe = (
  snapshot: GatewaySnapshot,
  expected: ExpectedGateway,
  options: { readonly version?: string | undefined; readonly required?: ReadonlySet<string> | undefined }
): Observation => {
  if (snapshot.site !== expected.site || snapshot.building !== expected.building || snapshot.id !== expected.id) {
    return { _tag: "Other", found: gatewayName(snapshot) }
  }
  // tla:upgrade begin (Values, RbValues: only the release waited for passes)
  // The whole tag, so a release candidate still answering is not taken for the release.
  if (
    options.version !== undefined &&
    (snapshot.version === undefined || versionName(snapshot.version) !== versionName(options.version))
  ) {
    return { _tag: "OldRelease", version: snapshot.version }
  }
  // tla:upgrade end
  const all = snapshot.devices.flatMap((device) => device.points.map((point) => pointKey(device.id, point.id)))
  // A point the config no longer has is not waited for.
  const required = options.required === undefined ? all : all.filter((key) => options.required?.has(key) === true)
  const valued = pointsWithValue(snapshot)
  const missing = required.filter((key) => !valued.has(key))
  if (missing.length === 0) return { _tag: "Flowing", points: required.length, version: snapshot.version }
  return {
    _tag: "Partial",
    withValue: required.length - missing.length,
    total: required.length,
    missing,
    failing: snapshot.devices.filter((device) => device.status === "failing"),
    late: snapshot.devices.filter((device) => isDeviceLate(device, snapshot.now)),
    devices: snapshot.devices.length
  }
}

/** How often the wait asks the status page. */
export const WAIT_INTERVAL: Duration.Input = "1 second"

export interface WaitOptions {
  readonly url: string
  readonly expected: ExpectedGateway
  readonly timeout: Duration.Input
  /** The release that must answer (an upgrade): an older one still answering is not done. */
  readonly version?: string | undefined
  /** The points to wait for (`device/point`); every point when absent. */
  readonly required?: ReadonlySet<string> | undefined
  readonly fetchSnapshot: FetchSnapshot
  /** For the commands in `next`: how the user runs the CLI, and Compose's logs. */
  readonly cli: string
  readonly logs: string
}

const listed = (keys: ReadonlyArray<string>) => named(keys)

/** Why the wait ended without values, from what the gateway said last. */
export const waitFailure = (last: Observation, options: WaitOptions): DeployFailed => {
  const within = `within ${Duration.format(Duration.fromInputUnsafe(options.timeout))}`
  switch (last._tag) {
    case "Flowing":
    case "Unreachable":
      return new DeployFailed({
        code: "gateway-not-answering",
        message: `the gateway did not answer ${within}: ${last._tag === "Unreachable" ? last.message : "no answer"}`,
        hint: "Its container may be restarting after a failed start: its log says why",
        next: options.logs
      })
    case "Other":
      return new DeployFailed({
        code: "wrong-gateway",
        message: `${options.url} answers as ${withoutControls(last.found)}, not ${gatewayName(options.expected)}`,
        hint: "Another gateway uses this status port: stop it, or give this config's status block another port",
        next: "docker ps"
      })
    case "OldRelease":
      return new DeployFailed({
        code: "old-release",
        message: `${options.url} still answers as ${last.version === undefined ? "a release that does not say" : versionName(last.version)}, not ${versionName(options.version ?? "")}, ${within}`,
        hint: "The new container did not take over the status port: its log says why",
        next: options.logs
      })
    case "Partial": {
      const first = last.failing[0]
      if (first !== undefined) {
        return new DeployFailed({
          code: "device-failing",
          message: `the gateway runs, but ${count(last.failing.length)} of ${plural(last.devices, "device")} failing, ${count(last.withValue)} of ${plural(last.total, "point")} with a value ${within}; ${withoutControls(first.id)}: ${withoutControls(first.lastError ?? first.reason ?? "no reason given")}`,
          hint: hintsFor(first).checks[0] ?? "Check the device's address and that it answers",
          next: `${options.cli} status`
        })
      }
      return new DeployFailed({
        code: "values-missing",
        message: `the gateway runs, but ${count(last.withValue)} of ${plural(last.total, "point")} with a value ${within}; none yet for ${listed(last.missing)}`,
        hint:
          last.late.length > 0
            ? `${listed(last.late.map((device) => device.id))} answer slowly: a polling cycle is stuck or waits its turn, or its interval is long`
            : "A point may not exist on its device, its device answers slowly, or it reads something that is not published (the log names it, such as a 64-bit value beyond 2^53): status shows each device",
        next: `${options.cli} status`
      })
    }
  }
}

/** Waits until the gateway at `url` has a value for every point asked for, or fails with what is missing. */
export const waitForValues = Effect.fn("waitForValues")(function* (options: WaitOptions) {
  const started = yield* monotonicMillis
  let last: Observation = { _tag: "Unreachable", message: "no answer yet" }
  const poll = Effect.gen(function* () {
    for (;;) {
      const answer = yield* Effect.result(options.fetchSnapshot(options.url))
      last =
        answer._tag === "Success"
          ? observe(answer.success, options.expected, options)
          : { _tag: "Unreachable", message: answer.failure.message }
      if (last._tag === "Flowing") return last
      yield* Effect.sleep(WAIT_INTERVAL)
    }
  })
  const flowing = yield* poll.pipe(Effect.timeoutOption(options.timeout))
  if (Option.isNone(flowing)) return yield* waitFailure(last, options)
  return {
    points: flowing.value.points,
    ms: (yield* monotonicMillis) - started,
    version: flowing.value.version ?? null
  } satisfies ValuesFlowing
})

// ---------------------------------------------------------------------------------------------------------------
// up, restart, down

export interface DeployOptions {
  /** `process.platform`: Docker Desktop on darwin and win32. */
  readonly platform: string
  /** How the user runs the CLI (`ot-gateway`, `npx ot-gateway`), for `next`. */
  readonly cli: string
  /** The working directory, for how commands in `next` name compose.yaml. */
  readonly cwd: string
  /** Go ahead on Docker Desktop. */
  readonly force?: boolean | undefined
  /** How long to wait for values; no wait when `wait` is false. */
  readonly timeout: Duration.Input
  readonly wait?: boolean | undefined
  readonly fetchSnapshot?: FetchSnapshot | undefined
}

/** Long enough for Compose to pull a release over a slow uplink. */
const COMPOSE_TIMEOUT: Duration.Input = "15 minutes"

const refuseDockerDesktop = (options: DeployOptions, config: string) =>
  (options.platform === "darwin" || options.platform === "win32") && options.force !== true
    ? Effect.fail(
        new DeployFailed({
          code: "docker-desktop",
          message: dockerDesktopNote,
          hint: "--force starts it anyway: for simulated devices or a broker on this machine",
          // macOS runs the gateway in the background with start; Windows has no detached process for it (Background.ts).
          next: `${options.cli} ${options.platform === "darwin" ? "start" : "run"} ${shellArgument(config)}`
        })
      )
    : Effect.void

/** The user the image runs the gateway as (Dockerfile), which reads the env file itself. */
const CONTAINER_USER = 1000

/** Whether the gateway's user in the container (and its group of the same number) may read a file, by its mode. */
export const readableInContainer = (file: {
  readonly uid: number | undefined
  readonly gid: number | undefined
  readonly mode: number
}) => {
  if (file.uid === undefined) return true
  const bit = file.uid === CONTAINER_USER ? 0o400 : file.gid === CONTAINER_USER ? 0o040 : 0o004
  return (file.mode & bit) !== 0
}

/**
 * The env file beside the config, before Compose starts what reads it: a file of its own, and one the gateway's user can read when compose.yaml leaves the
 * reading to the gateway.
 */
const checkedEnvFile = Effect.fn("checkedEnvFile")(function* (paths: DeployPaths) {
  const fs = yield* FileSystem.FileSystem
  const file = join(paths.configFolder, envFileName)
  const info = yield* fs.stat(file).pipe(Effect.option)
  const link = yield* isLink(file)
  if (link || (Option.isSome(info) && info.value.type !== "File")) {
    return yield* new DeployFailed({
      code: "env-file-unusable",
      message: `${file} is ${link ? "a link" : "not a regular file"}, which Docker Compose would read as you: nothing was started`,
      hint: `If you made it, put the file itself there; if you did not, look at who did before you start the gateway again`,
      next: `ls -la ${shellArgument(paths.configFolder)}`
    })
  }
  if (Option.isNone(info)) return
  const compose = yield* fs.readFileString(paths.compose).pipe(Effect.orElseSucceed(() => ""))
  if (/^\s*env_file:/m.test(compose)) return
  const owner = {
    uid: Option.getOrUndefined(info.value.uid),
    gid: Option.getOrUndefined(info.value.gid),
    mode: info.value.mode
  }
  if (readableInContainer(owner)) return
  return yield* new DeployFailed({
    code: "env-file-unusable",
    message: `the gateway runs as user ${CONTAINER_USER} and may not read ${file}, which belongs to user ${owner.uid}: its broker password would be missing`,
    hint: `Let group ${CONTAINER_USER} read it, so you keep it too; for a page that saves the config, give that group ${paths.configFolder} as well`,
    next: `sudo chgrp ${CONTAINER_USER} ${shellArgument(file)} && sudo chmod 640 ${shellArgument(file)}`
  })
})

/**
 * The config, checked: compose.yaml runs `./config/ot-gateway.json`, so the config must be there. A config that is not
 * there or not valid is said first, before Docker Desktop is refused: the next command that refusal names (`start`,
 * `run`) needs the same config.
 */
const checkedConfig = Effect.fn("checkedConfig")(function* (paths: DeployPaths, options: DeployOptions) {
  const config = yield* loadConfig(paths.config)
  yield* refuseDockerDesktop(options, paths.config)
  if (!isComposeConfig(resolve(paths.config))) {
    // A folder from before config/: its files move down one folder, and compose.yaml comes again from this release.
    const older = basename(paths.config) === folderConfigName
    const top = dirname(paths.config)
    return yield* new DeployFailed({
      code: "compose-config-name",
      message: older
        ? `${paths.config} is not in ${configFolderName}/, which compose.yaml from this release runs ./${configFolderName}/${folderConfigName} from`
        : `compose.yaml runs ./${configFolderName}/${folderConfigName}; this config is ${paths.config}`,
      hint: older
        ? `Compose now mounts ${configFolderName}/ alone, so the gateway cannot change compose.yaml: move the config, its env file and any file mqtt.tls or status.tls names there, then in compose.yaml mount ./${configFolderName} instead of . and set OT_GATEWAY_ENV_FILE under environment (its tag stays; docs/operations.md), and check that no compose.override.yaml or .env lies beside it`
        : `Put it in a folder named ${configFolderName}, as ${folderConfigName}, with compose.yaml in the folder above`,
      next: older
        ? `cd ${shellArgument(top)} && ${moveIntoConfigFolder}`
        : `mkdir -p ${shellArgument(join(top, configFolderName))} && mv ${shellArgument(paths.config)} ${shellArgument(join(top, configFolderName, folderConfigName))}`
    })
  }
  yield* checkedEnvFile(paths)
  const points = config.devices.reduce((sum, device) => sum + device.points.length, 0)
  yield* Console.log(
    `✓ ${paths.config} is valid: ${gatewayName(config)}, ${plural(config.devices.length, "device")}, ${plural(points, "point")}`
  )
  return config
})

/** A container on this machine, as `docker ps` lists it. */
interface Container {
  readonly id: string
  readonly name: string
  readonly running: boolean
  /** Its Compose project; empty for one that `docker run` made. */
  readonly project: string
  /** Made by `docker compose run` (the setup guide's test run): `up` does not replace it, but it has the volume. */
  readonly oneOff: boolean
  readonly service: string
  /** The folder its compose.yaml was in when `up` made it. */
  readonly folder: string
}

/** A label Compose puts on its containers, for `docker ps --format`. */
const composeLabel = (name: string) => `{{.Label "com.docker.compose.${name}"}}`

/** Every container on this machine, stopped ones too. */
const allContainers = Effect.fn("allContainers")(function* () {
  const docker = yield* Docker
  const fields = ["{{.ID}}", "{{.Names}}", "{{.State}}", ...["project", "service", "oneoff"].map(composeLabel)]
  // The folder last: a path is the only one of these that may hold a tab.
  const format = [...fields, composeLabel("project.working_dir")].join("\t")
  const result = yield* docker.run(["ps", "-a", "--no-trunc", "--format", format], { timeout: "20 seconds" })
  if (result.exitCode !== 0) return yield* dockerFailure(result, "compose-failed", "docker ps failed", "docker ps")
  return result.stdout.split("\n").flatMap((line): ReadonlyArray<Container> => {
    const [id = "", name = "", state = "", project = "", service = "", oneOff = "", ...folder] = line.split("\t")
    if (id === "") return []
    const running = state !== "exited" && state !== "created" && state !== "dead"
    return [{ id, name, running, project, oneOff: oneOff === "True", service, folder: folder.join("\t") }]
  })
})

/**
 * Whether two paths are one folder, through links too. In the Docker wrapper's container only the current folder is
 * there to look at, so the wrapper says which other paths lead to it (`OT_GATEWAY_SAME_FOLDER`, one a line).
 */
const sameFolder = Effect.fnUntraced(function* (one: string, folder: string) {
  if (one === folder) return true
  if (resolve(process.cwd()) === folder && (process.env["OT_GATEWAY_SAME_FOLDER"] ?? "").split("\n").includes(one)) {
    return true
  }
  const fs = yield* FileSystem.FileSystem
  const real = (path: string) => fs.realPath(path).pipe(Effect.orElseSucceed(() => path))
  return (yield* real(one)) === (yield* real(folder))
})

/** The `container_name` of the `gateway` service in compose.yaml, as it is written there. */
const containerNameIn = (text: string) =>
  /^ +container_name:[ \t]*(\S+)/m.exec(
    // The service's own lines: the deeper ones, blank ones and comments, up to the next service.
    /^( +)gateway:[^\n]*\n((?:\1 +[^\n]*\n|[ \t]*(?:#[^\n]*)?\r?\n)*)/m.exec(`${text}\n`)?.[2] ?? ""
  )?.[1]

/** The `sed` that gives compose.yaml (`text`) the project name `to`, and the gateway's container too. */
export const renameCompose = (compose: string, text: string, to: string) => {
  const container = containerNameIn(text)
  return [
    "sed -i",
    /^name:/m.test(text) ? `-e 's/^name:.*/name: ${to}/'` : `-e '1i name: ${to}'`,
    ...(container !== undefined && /^[\w."-]+$/.test(container)
      ? [`-e 's/^\\( *container_name: *\\)${container.replaceAll(".", "\\.")}\\([[:space:]].*\\)*$/\\1${to}/'`]
      : []),
    shellArgument(compose)
  ].join(" ")
}

/** Container names of the wrapper (packaging/ot-gateway), the setup guide's test run and the Pi test bench. */
const reservedNames = ["demo", "run", "watch", "simulate", "simulate-modbus", "simulate-sc", "test", "bench"].map(
  (name) => `ot-gateway-${name}`
)

/** A name from the folder's own that nothing in `taken` has, for a folder that shares its name with another. */
export const freeName = (folder: string, taken: Iterable<string>) => {
  const used = new Set([...reservedNames, ...taken])
  const slug = basename(folder)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
  const name = slug === "" ? "ot-gateway" : slug.startsWith("ot-gateway") ? slug : `ot-gateway-${slug}`
  let free = name
  for (let n = 2; used.has(free); n += 1) free = `${name}-${n}`
  return free
}

/** The name every folder's gateway had in Docker until v0.43.0, and the template still has. */
const oldName = "ot-gateway"

/**
 * The name for a compose.yaml written where a config was already: the one the folder's container has, else the one
 * in a compose file moved aside in the folder (the newest), so the gateway keeps its outbox and history. Else a new
 * name, with a warning when a volume under the old name may be this folder's.
 */
const composeNameOf = Effect.fn("composeNameOf")(function* (paths: DeployPaths, config: GatewayConfig) {
  const fs = yield* FileSystem.FileSystem
  const docker = yield* Docker
  const containers = yield* allContainers()
  const before = yield* Effect.filter(containers, (container) =>
    container.project !== "" && !container.oneOff && container.service === "gateway" && container.folder !== ""
      ? sameFolder(container.folder, paths.folder)
      : Effect.succeed(false)
  )
  const made = before.find((container) => container.running) ?? before[0]
  if (made !== undefined) return made.project
  const files = (yield* fs.readDirectory(paths.folder)).filter((file) => /\.ya?ml/i.test(file) || /compose/i.test(file))
  const aside = yield* Effect.forEach(files, (file) =>
    Effect.gen(function* () {
      const path = join(paths.folder, file)
      const info = yield* fs.stat(path)
      if (info.type !== "File" || info.size > 1_000_000) return []
      const text = yield* fs.readFileString(path)
      const name = /^name:[ \t]*["']?([a-z0-9][a-z0-9_-]*)["']?[ \t]*(?:#.*)?$/m.exec(text)?.[1]
      if (name === undefined || !/^ *image:.*ot-gateway/m.test(text)) return []
      return [{ file, name, at: Option.match(info.mtime, { onNone: () => 0, onSome: (time) => time.getTime() }) }]
    }).pipe(Effect.orElseSucceed(() => []))
  )
  const newest = aside.flat().toSorted((one, other) => other.at - one.at)[0]
  if (newest !== undefined) {
    yield* Console.log(`✓ kept the Docker name ${newest.name} from ${newest.file}, and with it the outbox and history`)
    return newest.name
  }
  const name = composeNameFor(config)
  if (!containers.some((container) => container.project === oldName)) {
    const volume = yield* docker.run(["volume", "ls", "-q", "--filter", `name=^${oldName}_data$`], {
      timeout: "20 seconds"
    })
    if (volume.exitCode === 0 && volume.stdout.trim() !== "") {
      yield* Console.log(
        `! this gateway starts with an empty outbox and history, as ${name}. The volume ${oldName}_data of an earlier gateway is on this machine: if that was this folder's, run down, write ${oldName} at name: and container_name: in ${paths.compose}, then up`
      )
    }
  }
  return name
})

/**
 * Stops a command before Compose touches a gateway that is not this folder's. Compose knows a gateway by the name in
 * compose.yaml alone, so in a folder whose name another folder's gateway has (a copied folder, or two made by
 * v0.43.0 or earlier, which all have the name `ot-gateway`), `up` would replace that gateway and `down` remove it.
 * And a folder whose name was changed while its gateway runs would get a second one with the same config beside it.
 */
const ownGateway = Effect.fn("ownGateway")(function* (
  paths: DeployPaths,
  options: Pick<DeployOptions, "cli" | "cwd">,
  command: "start" | "down"
) {
  const docker = yield* Docker
  // Compose says which project this is: the name in the file, or COMPOSE_PROJECT_NAME.
  const inProject = yield* docker.run(composeArgs(paths, "ps", "-aq", "--no-trunc"), { timeout: "20 seconds" })
  if (inProject.exitCode !== 0) {
    return yield* dockerFailure(inProject, "compose-failed", "docker compose ps failed", "docker ps")
  }
  const ours = new Set(inProject.stdout.split(/\s+/).filter((id) => id !== ""))
  const containers = yield* allContainers()
  const foreignRuns: Array<Container> = []
  let hasOwn = false
  for (const container of containers) {
    if (container.project === "" || container.folder === "") continue
    if (container.oneOff) {
      foreignRuns.push(container)
      continue
    }
    const here = yield* sameFolder(container.folder, paths.folder)
    if (ours.has(container.id) && here) hasOwn = true
    if (ours.has(container.id) && !here) {
      const text = yield* (yield* FileSystem.FileSystem).readFileString(paths.compose)
      const name = freeName(
        paths.folder,
        containers.flatMap((each) => [each.name, each.project])
      )
      return yield* new DeployFailed({
        code: "compose-name-taken",
        message: `the gateway of ${container.folder} has the Docker name ${container.project}, which ${paths.compose} names too: nothing was changed, as this would replace or stop that gateway`,
        hint: `Give this folder a name of its own: ${renameCompose(paths.compose, text, name)} (it then starts with an empty outbox and history). If this folder was moved here from ${container.folder}, remove the old container instead, which keeps both: docker rm -f ${container.name}. If both paths are one folder, run the command from ${container.folder}`,
        next: `ls -la ${shellArgument(container.folder)}`
      })
    }
    if (!ours.has(container.id) && here && container.service === "gateway" && container.running) {
      return yield* new DeployFailed({
        code: "compose-renamed",
        message: `the gateway of ${paths.folder} runs as ${container.project}, and ${paths.compose} has another name now: nothing was changed, as two gateways would run with one config`,
        hint: `Put the name back to keep its outbox and history. To change the name, stop the old one first (docker rm -f ${container.name}), then ${options.cli} up${resolve(options.cwd) === paths.folder ? "" : ` ${shellArgument(paths.config)}`}: the new one starts with an empty outbox and history`,
        next: `docker ps --filter name=${container.name}`
      })
    }
  }
  // A test run in another folder with this name has the volume open: the owner goes on beside it, a newcomer does not.
  if (command === "down" || hasOwn) return
  for (const run of foreignRuns) {
    if (!run.running || !ours.has(run.id) || (yield* sameFolder(run.folder, paths.folder))) continue
    const text = yield* (yield* FileSystem.FileSystem).readFileString(paths.compose)
    const name = freeName(
      paths.folder,
      containers.flatMap((each) => [each.name, each.project])
    )
    return yield* new DeployFailed({
      code: "compose-name-taken",
      message: `a test run of ${run.folder} (${run.name}) has the Docker name ${run.project}, which ${paths.compose} names too: nothing was changed, as both would use one outbox`,
      hint: `If the name is this folder's, stop the test run first: docker stop ${run.name}. Else give this folder a name of its own: ${renameCompose(paths.compose, text, name)} (it then starts with an empty outbox and history)`,
      next: `ls -la ${shellArgument(run.folder)}`
    })
  }
})

/**
 * compose.yaml from the release's template when the folder has none (never replaced: it may be edited), under the
 * name the folder's gateway had before (`composeNameOf`).
 */
const ensureCompose = Effect.fn("ensureCompose")(function* (paths: DeployPaths, config: GatewayConfig) {
  const fs = yield* FileSystem.FileSystem
  if (yield* fs.exists(paths.compose)) return false
  const name = yield* composeNameOf(paths, config)
  const text = withComposeName(yield* fs.readFileString(composeTemplatePath), name)
  yield* fs.writeFileString(paths.compose, text, { flag: "wx", mode: 0o644 })
  yield* Console.log(`✓ wrote ${paths.compose}`)
  return true
})

const readCompose = Effect.fn("readCompose")(function* (paths: DeployPaths, options: DeployOptions) {
  const fs = yield* FileSystem.FileSystem
  if (!(yield* fs.exists(paths.compose))) {
    return yield* new DeployFailed({
      code: "no-compose",
      message: `no compose.yaml in ${paths.folder}`,
      hint: "up writes it, as init does",
      next: `${options.cli} up ${shellArgument(paths.config)}`
    })
  }
  return yield* fs.readFileString(paths.compose)
})

/**
 * compose.yaml, in or out of debug mode as `options.debugHours` says, written back when that changed it. A file
 * whose command is not on one line is left as it is, unless debug mode was asked for: then up stops and says why.
 */
const composeDebug = Effect.fn("composeDebug")(function* (target: string, paths: DeployPaths, options: UpOptions) {
  const text = yield* readCompose(paths, options)
  if (options.debugHours === undefined && options.recreate) return text
  const changed = withComposeDebug(text, options.debugHours)
  if (changed === undefined) {
    if (options.debugHours === undefined) return text
    return yield* new DeployFailed({
      code: "compose-no-command",
      message: `${paths.compose} has no command: [...] on one line, so up cannot add --debug to it`,
      hint: `Add --debug, --debug-hours and "${options.debugHours}" to the gateway's command by hand, or start from the release's compose.yaml (move yours aside, then up writes one)`,
      next: `${options.cli} explain compose-no-command`
    })
  }
  if (changed === text) return text
  yield* replaceFile(paths.compose, changed)
  yield* Console.log(
    options.debugHours === undefined
      ? `✓ debug mode off: took --debug out of ${paths.compose}`
      : `✓ debug mode for ${plural(options.debugHours, "hour")} after each start in ${paths.compose}: every BACnet request traced and recorded to ${join(dirname(paths.config), "debug")}, commands refused; a reboot or a restart starts it again, and ${options.cli} up${target === defaultConfigPath ? "" : ` ${shellArgument(target)}`} without --debug ends it`
  )
  return changed
})

/**
 * Whether `restart` restarts the gateway that `start` runs in the background, rather than the container. With a
 * compose.yaml Docker says it: a container of the folder, running or stopped, is what `up` made, and then a record
 * of a background gateway beside it is not acted on.
 */
export const restartsInBackground = Effect.fn("restartsInBackground")(function* (
  target: string,
  options: DeployOptions & { readonly recorded: boolean }
) {
  const fs = yield* FileSystem.FileSystem
  const docker = yield* Docker
  const paths = yield* deployPaths(target)
  if (!(yield* fs.exists(paths.compose))) return options.recorded || options.platform === "darwin"
  if (!options.recorded) return false
  const containers = yield* docker.run(composeArgs(paths, "ps", "-aq"), { timeout: "20 seconds" }).pipe(
    Effect.flatMap((result) =>
      result.exitCode === 0
        ? Effect.succeed(result.stdout.trim() !== "")
        : Effect.fail(dockerFailure(result, "compose-failed", "docker compose ps failed", "docker ps"))
    ),
    // No Docker running, no container running; a Docker that does not answer this user says nothing.
    Effect.catchTag("DeployFailed", (error) =>
      Effect.succeed(
        ["docker-missing", "docker-not-running", "compose-missing"].includes(error.code) ? false : undefined
      )
    )
  )
  if (containers === false) return true
  const at = shellArgument(paths.config)
  return yield* new DeployFailed({
    code: "already-running",
    message:
      containers === true
        ? `${paths.folder} has a container, and a record of a gateway started with ${options.cli} start: restart does not choose between them`
        : `Docker does not say whether ${paths.folder} has a container, and there is a record of a gateway started with ${options.cli} start: nothing was restarted`,
    hint: `Stop the background one (${options.cli} stop ${at}), then ${options.cli} up ${at} for the container or ${options.cli} start ${at} for the background. If start was never run here, look at the .pid file next to the config first`,
    next: `${options.cli} stop ${at}`
  })
})

const logsCommand = (paths: DeployPaths, options: DeployOptions) =>
  composeCommand(paths, options.cwd, "logs --tail 50 gateway")

// tla:upgrade begin (Up, RbUp, IntUp: compose up starts what compose.yaml names)
/** `docker compose up -d`, the container recreated when `recreate`. */
const composeUp = Effect.fn("composeUp")(function* (paths: DeployPaths, options: DeployOptions, recreate: boolean) {
  const docker = yield* Docker
  const result = yield* docker.run(composeArgs(paths, "up", "-d", ...(recreate ? ["--force-recreate"] : [])), {
    timeout: COMPOSE_TIMEOUT
  })
  if (result.exitCode !== 0) {
    return yield* dockerFailure(result, "compose-failed", "docker compose up failed", logsCommand(paths, options))
  }
})
// tla:upgrade end

/** The wait for values, when the config has a status page; `null` (and a warning) when it has none. */
const valuesFor = Effect.fn("valuesFor")(function* (
  paths: DeployPaths,
  config: GatewayConfig,
  options: DeployOptions,
  extra: { readonly version?: string | undefined; readonly required?: ReadonlySet<string> | undefined } = {}
) {
  if (config.status === undefined) return null
  const seconds = Math.round(Duration.toSeconds(Duration.fromInputUnsafe(options.timeout)))
  yield* Console.log(
    extra.required === undefined
      ? `… waiting for every point to have a value (up to ${seconds} s)`
      : extra.required.size === 0
        ? `… waiting for ${versionName(extra.version ?? "the gateway")} to answer (up to ${seconds} s)`
        : `… waiting for the ${plural(extra.required.size, "point")} that had one to have a value (up to ${seconds} s)`
  )
  const values = yield* waitForValues({
    url: statusUrlOf(config.status),
    expected: { path: paths.config, site: config.site, building: config.building, id: config.id },
    timeout: options.timeout,
    version: extra.version,
    required: extra.required,
    fetchSnapshot: options.fetchSnapshot ?? liveSnapshot,
    cli: options.cli,
    logs: logsCommand(paths, options)
  })
  yield* Console.log(valuesFlowLine(values))
  return values
})

export interface UpReport {
  readonly ok: true
  readonly action: "up" | "restart"
  readonly config: string
  readonly compose: string
  /** Whether up wrote compose.yaml (the folder had none). */
  readonly composeWritten: boolean
  /** The image and tag compose.yaml runs. */
  readonly image: string | null
  readonly gateway: string
  /** The status page, as this machine reaches it; null without one. */
  readonly url: string | null
  /** What the wait found; null when it did not wait (`--no-wait`, or no status page). */
  readonly values: ValuesFlowing | null
  /** The release an upgrade stopped halfway had moved away from, put back first; null when none was stopped. */
  readonly recovered: string | null
  /** Debug mode's hours, as compose.yaml now runs the gateway; null without debug mode. */
  readonly debugHours: number | null
  readonly warnings: ReadonlyArray<string>
  readonly next: string
}

/** `up` (or `restart`, which recreates the container): the folder's gateway under Compose, until values flow. */
export interface UpOptions extends DeployOptions {
  /** restart: the container recreated. */
  readonly recreate: boolean
  /**
   * Debug mode for a field test (`run --debug`, commands refused) for this many hours, written into compose.yaml's
   * command so a reboot keeps it. Undefined: up takes it out again, and restart keeps compose.yaml as it is, so a
   * restart after a config change on site does not end the test.
   */
  readonly debugHours?: number | undefined
}

export const up = Effect.fn("up")(function* (target: string, options: UpOptions) {
  const paths = yield* deployPaths(target)
  const config = yield* checkedConfig(paths, options)
  const composeWritten = yield* ensureCompose(paths, config)
  yield* ownGateway(paths, options, "start")
  return yield* Effect.scoped(
    Effect.gen(function* () {
      // An upgrade changing this folder makes up wait; one stopped halfway is put right first.
      const lock = yield* acquireUpgradeLock(paths.folder, {
        command: options.recreate ? "restart" : "up",
        cli: options.cli
      })
      const recovered = yield* recoverUpgrade(paths, options, lock)
      return yield* startUp(target, paths, config, options, composeWritten, recovered)
    })
  )
})

const startUp = Effect.fn("startUp")(function* (
  target: string,
  paths: DeployPaths,
  config: GatewayConfig,
  options: UpOptions,
  composeWritten: boolean,
  recovered: string | null
) {
  const text = yield* composeDebug(target, paths, options)
  const tag = composeTag(text)
  const image = composeImage(text)
  const imageName = image === undefined || tag === undefined ? null : `${image}:${tag}`
  yield* composeUp(paths, options, options.recreate)
  yield* Console.log(
    `✓ ${options.recreate ? "recreated" : "started"} ${imageName ?? "the gateway"} with Docker Compose (restarts after a crash or a reboot)`
  )
  const values = options.wait === false ? null : yield* valuesFor(paths, config, options)
  const warnings =
    config.status === undefined
      ? [`${paths.config} has no status block, so whether values flow is not checked: add "status": {} to it`]
      : []
  return {
    ok: true,
    action: options.recreate ? "restart" : "up",
    config: paths.config,
    compose: paths.compose,
    composeWritten,
    image: imageName,
    gateway: gatewayName(config),
    url: config.status === undefined ? null : statusUrlOf(config.status),
    values,
    recovered,
    debugHours: composeDebugHours(text, DEFAULT_DEBUG_HOURS) ?? null,
    warnings,
    next: `${options.cli} status`
  } satisfies UpReport
})

export interface DownReport {
  readonly ok: true
  readonly action: "down"
  readonly compose: string
  readonly next: string
}

/** `down`: the container stops and is removed; the volume with the outbox and history stays. */
export const down = Effect.fn("down")(function* (target: string, options: Pick<DeployOptions, "cli" | "cwd">) {
  const paths = yield* deployPaths(target)
  const fs = yield* FileSystem.FileSystem
  if (!(yield* fs.exists(paths.compose))) {
    return yield* new DeployFailed({
      code: "no-compose",
      message: `no compose.yaml in ${paths.folder}, so no gateway runs from there under Compose`,
      hint: "Name the folder the gateway runs from; docker ps lists what runs",
      next: "docker ps"
    })
  }
  yield* ownGateway(paths, options, "down")
  const docker = yield* Docker
  const result = yield* docker.run(composeArgs(paths, "down"), { timeout: "2 minutes" })
  if (result.exitCode !== 0)
    return yield* dockerFailure(result, "compose-failed", "docker compose down failed", "docker ps")
  yield* Console.log(`✓ stopped the gateway of ${paths.compose} (its outbox and history stay in the volume)`)
  return {
    ok: true,
    action: "down",
    compose: paths.compose,
    next: `${options.cli} up${resolve(options.cwd) === paths.folder ? "" : ` ${shellArgument(paths.config)}`}`
  } satisfies DownReport
})

// ---------------------------------------------------------------------------------------------------------------
// The upgrade lock

/*
 * The upgrade lock of a folder (`.ot-gateway-upgrade.json`): one `upgrade`, `up` or `restart` changes compose.yaml
 * and the container at a time, and an upgrade stopped halfway (the CLI killed, the power cut) is recorded, so the
 * next one puts it right (test/tla/upgrade/Upgrade.tla, the Lock and Recover actions).
 *
 * The lock appears whole or not at all: the record is written to a file of its own, then hard-linked to the lock's
 * name, which fails when a lock is there (a folder that takes no hard links gets an exclusive create instead). Its
 * holder rewrites it every few seconds (`beat`); when the rewrite cannot be written (a full disk), it sets the lock
 * file's modification time instead, which takes no space. A lock is stale, its CLI gone, only when neither its
 * record nor its file has changed for `STALE_AFTER`, also one that ran in another container (the Docker wrapper),
 * where its pid says nothing. Two clocks say how long ago the record beat: the kernel's monotonic clock, which every
 * process and container on one Linux kernel shares and NTP does not step, when the lock was written under the same
 * boot (`/proc/sys/kernel/random/boot_id`); otherwise (a lock from before a reboot, another kernel such as a Docker
 * Desktop VM next to its host, or macOS without a boot id) the wall clock, either way round, as for the file's
 * time. A stale lock is taken over by renaming it aside and checking that what was moved is the stale lock read
 * before, and still unchanged since `STALE_AFTER`; anything else goes back and this CLI stops. The holder records `from` (the tag compose.yaml named before it
 * changed anything) and `to` before it changes anything, and stops when that record cannot be written. The lock goes
 * away when the scope that holds it closes; a killed CLI leaves it, and so does one that could not put the old release
 * back (a full disk), for the next one to do. One killed in the middle of a takeover leaves the stale lock aside, where
 * the next one finds it.
 */
// tla:upgrade begin (Lock: created when absent, a live one refused, a stale one taken over with its tags; Beat, FillDisk: a sign of life that needs no space)
export const upgradeLockName = ".ot-gateway-upgrade.json"

/** How often the holder rewrites the lock. */
const BEAT = Duration.seconds(5)
/** A lock not rewritten for this long is stale: its CLI is gone. */
export const STALE_AFTER = Duration.seconds(30)

export const LockRecord = Schema.Struct({
  pid: Schema.Number,
  host: Schema.String,
  /** What holds it: upgrade, up or restart. */
  command: Schema.String,
  /** The kernel's boot id, empty where there is none (macOS). */
  boot: Schema.String,
  /** The last beat on the monotonic clock (ms), comparable under the same boot id. */
  beat: Schema.Number,
  /** The last beat on the wall clock (Unix ms). */
  beatAt: Schema.Number,
  startedAt: Schema.Number,
  /** The tag compose.yaml named before the holder changed anything: what to put back. */
  from: Schema.optionalKey(Schema.String),
  /** The tag it upgrades to. */
  to: Schema.optionalKey(Schema.String)
})
export type LockRecord = typeof LockRecord.Type

/**
 * A stale lock set aside while another command makes its own. The name is random, so two takeovers never share one.
 * Not `.stale-`: releases before this one left such files behind for good, and what those say is long over.
 */
const asidePrefix = `${upgradeLockName}.aside-`

const decodeLock = Schema.decodeUnknownOption(Schema.fromJsonString(LockRecord))
const encodeLock = (record: LockRecord) => `${JSON.stringify(record)}\n`

export interface UpgradeLock {
  /** The lock that was taken over from a CLI that is gone, with the release it recorded; none when the lock was free. */
  readonly stale: Option.Option<LockRecord>
  /** Records what compose.yaml names before this CLI changes it, and the tag it moves to; fails when it cannot. */
  readonly record: (tags: { readonly from: string; readonly to: string }) => Effect.Effect<void, DeployFailed>
  /**
   * Whether the recorded release is still to be put back when this command ends. Then the lock stays, as a killed
   * command leaves it, so the next one puts it back: a compose.yaml that a full disk kept from being written back
   * names a release that nobody saw working.
   */
  readonly owesPutBack: (owes: boolean) => Effect.Effect<void>
}

/** How long ago `record` last beat, by the best clock both sides share. */
export const lockAge = (
  record: LockRecord,
  now: { readonly boot: string; readonly monotonic: number; readonly wall: number }
): number => {
  if (record.boot !== "" && record.boot === now.boot) return now.monotonic - record.beat
  // Another boot, another kernel (a Docker Desktop VM next to its host), or no boot id: the wall clock.
  return Math.abs(now.wall - record.beatAt)
}

const bootId = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const text = yield* fs.readFileString("/proc/sys/kernel/random/boot_id").pipe(Effect.option)
  return Option.match(text, { onNone: () => "", onSome: (id) => id.trim() })
})

const ago = (ms: number) => `${Math.max(0, Math.round(ms / 1000))} s ago`

/**
 * How long ago the lock last showed a sign of life: the younger of its record's beat and its file's modification
 * time (wall clock, either way round), which a holder that cannot write its record on a full disk still sets.
 */
export const lockSignOfLife = (
  record: LockRecord,
  modified: Option.Option<Date>,
  now: { readonly boot: string; readonly monotonic: number; readonly wall: number }
): number => {
  const age = lockAge(record, now)
  return Option.match(modified, {
    onNone: () => age,
    onSome: (date) => Math.min(age, Math.abs(now.wall - date.getTime()))
  })
}

/**
 * Takes the folder's lock for the life of the scope: a fresh one, or a stale one taken over (`stale`). A lock whose
 * holder still beats fails with `upgrade-running`.
 */
export const acquireUpgradeLock = Effect.fn("acquireUpgradeLock")(function* (
  folder: string,
  options: { readonly command: string; readonly cli: string }
): Effect.fn.Return<UpgradeLock, DeployFailed, FileSystem.FileSystem | Scope.Scope> {
  const fs = yield* FileSystem.FileSystem
  const path = join(folder, upgradeLockName)
  const boot = yield* bootId
  const clocks = Effect.all({ boot: Effect.succeed(boot), monotonic: monotonicMillis, wall: Clock.currentTimeMillis })
  const started = yield* clocks
  const mine = yield* Ref.make<LockRecord>({
    pid: process.pid,
    host: hostname(),
    command: options.command,
    boot,
    beat: started.monotonic,
    beatAt: started.wall,
    startedAt: started.wall
  })
  const failed = (what: string, error: { readonly message: string }) =>
    new DeployFailed({
      code: "upgrade-lock-failed",
      message: `the upgrade lock ${path} could not be ${what}: ${error.message}`,
      hint: "The folder must be writable for the user that runs ot-gateway, with space left on its disk",
      next: `ls -la ${shellArgument(folder)}`
    })
  const running = (message: string) =>
    new DeployFailed({
      code: "upgrade-running",
      message,
      hint: `Run ${options.command} again once it has ended. A lock whose CLI is gone goes stale ${Duration.format(STALE_AFTER)} after its last sign of life, and the next command puts back what it had changed`,
      next: `${options.cli} status`
    })
  // Random and opened with wx (temporaryBeside): a name guessed ahead and planted as a link is never written through.
  const temporaryName = () => temporaryBeside(path)

  // The record whole under a name of its own, then linked to the lock's name: false when a lock is there.
  const tryCreate = Effect.gen(function* () {
    const text = encodeLock(yield* Ref.get(mine))
    const temporary = temporaryName()
    const create = Effect.gen(function* () {
      // Synced, as every write of the lock: after a power cut an empty one names nothing to put back.
      yield* writeNewFile(temporary, text, { mode: 0o644 }).pipe(Effect.mapError((error) => failed("written", error)))
      return yield* fs.link(temporary, path).pipe(
        Effect.as(true),
        Effect.catchTag("PlatformError", (error) =>
          error.reason._tag === "AlreadyExists"
            ? Effect.succeed(false)
            : // No hard links here (a FAT stick, some shares): an exclusive create, written right after.
              writeNewFile(path, text, { mode: 0o644 }).pipe(
                Effect.as(true),
                Effect.catchTag("PlatformError", (inner) =>
                  inner.reason._tag === "AlreadyExists"
                    ? Effect.succeed(false)
                    : // Created and then cut off (a full disk): the part this CLI wrote goes, so it does not sit
                      // where a stale lock is put back.
                      Effect.andThen(
                        fs.readFileString(path).pipe(
                          Effect.flatMap((found) =>
                            found.length < text.length && text.startsWith(found) ? fs.remove(path) : Effect.void
                          ),
                          Effect.ignore
                        ),
                        Effect.fail(failed("written", inner))
                      )
                )
              )
        )
      )
    })
    return yield* create.pipe(Effect.ensuring(fs.remove(temporary).pipe(Effect.ignore)))
  }).pipe(Effect.uninterruptible)

  /** Whether the lock read as `text` (its file changed at `modified`) belongs to a CLI that is gone. */
  const isStale = (text: string, modified: Option.Option<Date>) =>
    Effect.gen(function* () {
      const now = yield* clocks
      const found = decodeLock(text)
      if (Option.isNone(found)) {
        // Unreadable (cut off on a folder without hard links): stale only once its file is old.
        return Option.match(modified, {
          onNone: () => true,
          onSome: (date) => Math.abs(now.wall - date.getTime()) > Duration.toMillis(STALE_AFTER)
        })
      }
      const age = lockSignOfLife(found.value, modified, now)
      if (age <= Duration.toMillis(STALE_AFTER)) {
        const holder = found.value
        return yield* running(
          `${options.cli} ${holder.command} (pid ${holder.pid} on ${holder.host}, started ${ago(now.wall - holder.startedAt)}, last sign of life ${ago(age)}) is changing this folder's gateway, so ${options.command} stopped`
        )
      }
      return true
    })

  /**
   * A lock moved aside back to its name, without replacing a lock made meanwhile: a link, or a rename where the name
   * is still free. When neither works the moved copy stays, so the other command's lock is not lost with it.
   */
  const putBack = (aside: string) =>
    fs.link(aside, path).pipe(
      Effect.as(true),
      Effect.catchTag("PlatformError", (error) =>
        error.reason._tag === "AlreadyExists"
          ? Effect.succeed(false)
          : Effect.flatMap(fs.exists(path), (taken) =>
              taken ? Effect.succeed(false) : Effect.as(fs.rename(aside, path), true)
            ).pipe(Effect.orElseSucceed(() => false))
      )
    )

  /** The lock names a release that is still to be put back: it stays when this command ends. */
  const owes = yield* Ref.make(false)
  let dropped = false
  let stale = Option.none<LockRecord>()
  for (let attempt = 0; ; attempt += 1) {
    if (attempt > 3) return yield* running(`other commands keep taking this folder's upgrade lock (${path})`)
    if (yield* tryCreate) break
    const text = yield* fs.readFileString(path).pipe(Effect.option)
    // Gone between the two calls: its holder just ended.
    if (Option.isNone(text)) continue
    const info = yield* fs.stat(path).pipe(Effect.option)
    if (
      !(yield* isStale(
        text.value,
        Option.flatMap(info, (each) => each.mtime)
      ))
    ) {
      return yield* running(`another command is creating this folder's upgrade lock (${path}) right now`)
    }
    // Stale: rename it aside, then make sure what moved is what was read; anything else goes back.
    const aside = join(folder, `${asidePrefix}${randomBytes(6).toString("hex")}`)
    const moved = yield* fs.rename(path, aside).pipe(
      Effect.as(true),
      Effect.catchTag("PlatformError", (error) =>
        error.reason._tag === "NotFound" ? Effect.succeed(false) : Effect.fail(failed("taken over", error))
      )
    )
    if (!moved) continue
    const movedText = yield* fs.readFileString(aside).pipe(Effect.option)
    // Its holder may have shown a sign of life between the read and the rename (the file's time, on a full disk).
    const movedInfo = yield* fs.stat(aside).pipe(Effect.option)
    const movedAt = (yield* clocks).wall
    const stillStale = Option.match(
      Option.flatMap(movedInfo, (each) => each.mtime),
      {
        onNone: () => true,
        onSome: (date) => Math.abs(movedAt - date.getTime()) > Duration.toMillis(STALE_AFTER)
      }
    )
    if (Option.getOrUndefined(movedText) !== text.value || !stillStale) {
      const back = yield* putBack(aside)
      if (back) yield* fs.remove(aside).pipe(Effect.ignore)
      return yield* running(
        stillStale
          ? `another command took this folder's upgrade lock (${path}) at the same moment`
          : `the command holding this folder's upgrade lock (${path}) showed a sign of life as it was taken over`
      )
    }
    const found = decodeLock(text.value)
    // The stale record's tags carry over: until this CLI records its own, a kill still leaves them to put back.
    if (Option.isSome(found)) {
      const { from, to } = found.value
      yield* Ref.update(mine, (record) => ({
        ...record,
        ...(from === undefined ? {} : { from }),
        ...(to === undefined ? {} : { to })
      }))
    }
    // A lock of its own that cannot be written (a full disk): the stale one goes back, with what it recorded to put
    // back, so the next command still recovers.
    const created = yield* tryCreate.pipe(
      Effect.tapError(() =>
        Effect.flatMap(putBack(aside), (back) => (back ? fs.remove(aside).pipe(Effect.ignore) : Effect.void))
      )
    )
    if (created) {
      // Gone: another command found it while the name was free, and has put back what it recorded.
      const adopted = yield* fs.remove(aside).pipe(
        Effect.as(false),
        Effect.catch((error) => Effect.succeed(error.reason._tag === "NotFound"))
      )
      if (adopted) {
        yield* Ref.update(mine, ({ from: _from, to: _to, ...record }) => record)
        dropped = true
      } else {
        stale = found
        yield* Ref.set(owes, Option.isSome(found) && found.value.from !== undefined)
      }
      break
    }
    // Another command made a fresh lock while the name was free: the stale one goes back where it can, so what it
    // recorded is not lost, and the loop reads the lock again.
    if (yield* putBack(aside)) yield* fs.remove(aside).pipe(Effect.ignore)
  }

  // One write at a time, each whole (its own file renamed over the lock), and only while the lock is still this
  // CLI's: a lock another command took over is left alone, and said once.
  const writes = yield* Semaphore.make(1)
  const lost = yield* Ref.make(false)
  // The beat is shown by the file's time only (its record could not be written): logged once per stretch.
  const touching = yield* Ref.make(false)
  const rewrite = (strict: boolean) =>
    writes.withPermits(1)(
      Effect.gen(function* () {
        const now = yield* clocks
        const record = yield* Ref.updateAndGet(mine, (current) => ({
          ...current,
          beat: now.monotonic,
          beatAt: now.wall
        }))
        const current = Option.flatMap(yield* fs.readFileString(path).pipe(Effect.option), decodeLock)
        if (
          Option.isNone(current) ||
          current.value.pid !== record.pid ||
          current.value.startedAt !== record.startedAt
        ) {
          // Recording what to put back must land, or nothing may change; a beat only says so.
          if (strict) return yield* failed("written", { message: "another command took it over" })
          if (!(yield* Ref.getAndSet(lost, true))) {
            yield* Effect.logWarning(`the upgrade lock ${path} is no longer this command's: another one took it over`)
          }
          return
        }
        const temporary = temporaryName()
        const written = writeNewFile(temporary, encodeLock(record), { mode: 0o644 }).pipe(
          Effect.andThen(fs.rename(temporary, path)),
          Effect.tapError(() => fs.remove(temporary).pipe(Effect.ignore)),
          Effect.mapError((error) => failed("rewritten", error))
        )
        if (strict) return yield* written
        // A beat that cannot be written (a full disk) still shows a sign of life: the file's time, which takes no
        // space, so others do not take a live lock for a stale one.
        const outcome = yield* Effect.result(written)
        if (Result.isSuccess(outcome)) return yield* Ref.set(touching, false)
        yield* fs.utimes(path, new Date(now.wall), new Date(now.wall)).pipe(Effect.mapError(() => outcome.failure))
        if (!(yield* Ref.getAndSet(touching, true))) {
          yield* Effect.logWarning(
            `${outcome.failure.message}; the lock file's time shows this command is alive until the record can be written again`
          )
        }
      }).pipe(Effect.uninterruptible)
    )

  /** The lock as that of a command long gone, so the next one need not wait. On a full disk it waits: STALE_AFTER. */
  const leaveStale = Effect.fnUntraced(function* (record: LockRecord) {
    const now = yield* clocks
    const gone = Duration.toMillis(STALE_AFTER) + 1_000
    const temporary = temporaryName()
    const last = { ...record, beat: now.monotonic - gone, beatAt: now.wall - gone }
    yield* writeNewFile(temporary, encodeLock(last), { mode: 0o644 }).pipe(
      Effect.andThen(fs.utimes(temporary, new Date(last.beatAt), new Date(last.beatAt))),
      Effect.andThen(fs.rename(temporary, path)),
      Effect.catch(() => fs.remove(temporary).pipe(Effect.ignore))
    )
  })

  // Closed in reverse: the beat stops, then the lock goes, unless another command took it over meanwhile, or it names
  // a release that is still to be put back.
  yield* Effect.addFinalizer(() =>
    writes.withPermits(1)(
      Effect.gen(function* () {
        const record = yield* Ref.get(mine)
        const current = Option.flatMap(yield* fs.readFileString(path).pipe(Effect.option), decodeLock)
        if (
          Option.isSome(current) &&
          current.value.pid === record.pid &&
          current.value.startedAt === record.startedAt
        ) {
          yield* (yield* Ref.get(owes)) ? leaveStale(record) : fs.remove(path).pipe(Effect.ignore)
        }
      })
    )
  )

  // A command killed while it took a stale lock over left it aside, with what it recorded, and the name free. This one
  // holds the lock now: it takes the record into its own before the file goes.
  if (dropped) yield* Effect.ignore(rewrite(false))
  const names = yield* fs.readDirectory(folder).pipe(Effect.orElseSucceed(() => []))
  for (const name of names.filter((each) => each.startsWith(asidePrefix))) {
    const aside = join(folder, name)
    const left = Option.flatMap(yield* fs.readFileString(aside).pipe(Effect.option), decodeLock)
    if (Option.isSome(left)) {
      const { from, to, startedAt } = left.value
      const newer = Option.match(stale, {
        onNone: () => true,
        onSome: (each) => each.from === undefined || each.startedAt < startedAt
      })
      if (from !== undefined && newer) {
        yield* Ref.update(mine, ({ to: _to, ...record }) => ({ ...record, from, ...(to === undefined ? {} : { to }) }))
        yield* Effect.uninterruptible(Effect.andThen(rewrite(true), Ref.set(owes, true)))
        stale = left
      }
    }
    // One that stays would be put back again and again.
    yield* fs.remove(aside).pipe(
      Effect.catchReason("PlatformError", "NotFound", () => Effect.void),
      Effect.mapError((error) => failed("cleaned up", error))
    )
  }

  yield* Effect.forkScoped(
    rewrite(false).pipe(
      // A beat that can be neither written nor shown by the file's time (a read-only folder) is logged; 30 s of
      // them make the lock look stale to others.
      Effect.catchTag("DeployFailed", (error) => Effect.logError(error.message)),
      Effect.repeat(Schedule.spaced(BEAT)),
      Effect.delay(BEAT)
    )
  )

  return {
    stale,
    record: (tags) =>
      Effect.andThen(
        Ref.update(mine, (record) => ({ ...record, from: tags.from, to: tags.to })),
        rewrite(true)
      ),
    owesPutBack: (still) => Ref.set(owes, still)
  } satisfies UpgradeLock
})
// tla:upgrade end

// tla:upgrade begin (RecoverWrite, RecoverUp: the recorded release back into compose.yaml, then compose up)
/**
 * Puts right an upgrade that was stopped halfway (its lock, taken over as `stale`): the release it recorded back
 * into compose.yaml, then `compose up`, uninterruptible. Only when compose.yaml still names one of the two releases
 * that upgrade moved between: a tag set by hand since is left as it is. The tag put back, or null.
 */
const recoverUpgrade = Effect.fn("recoverUpgrade")(function* (
  paths: DeployPaths,
  options: DeployOptions,
  lock: UpgradeLock
) {
  if (Option.isNone(lock.stale)) return null
  const { command, from, to } = lock.stale.value
  if (from === undefined) {
    yield* Console.log(`! a stopped ${options.cli} ${command} had changed nothing yet; its lock is gone`)
    return null
  }
  const text = yield* readCompose(paths, options)
  const tag = composeTag(text)
  // By release: upgrade pins compose.yaml's tag to a digest after it recorded where it went.
  const composed = tag === undefined ? undefined : releaseOf(tag)
  if (composed !== releaseOf(from) && (to === undefined || composed !== releaseOf(to))) {
    yield* Console.log(
      `! ${options.cli} ${command} to ${versionName(to ?? "a new release")} was stopped halfway, but compose.yaml names ${versionName(tag ?? "no release")} since, so it is left as it is`
    )
    yield* lock.owesPutBack(false)
    return null
  }
  yield* Console.log(
    `! ${options.cli} ${command}${to === undefined ? "" : ` to ${versionName(to)}`} was stopped halfway; putting ${versionName(releaseOf(from))} back`
  )
  yield* Effect.uninterruptible(
    Effect.gen(function* () {
      if (composed !== releaseOf(from)) {
        yield* replaceFile(paths.compose, withComposeTag(text, from))
        // The record names releases, as the gateway reports its own: the digest stays in compose.yaml.
        yield* recordDeploy(paths, {
          by: "recovery",
          from: releaseOf(to ?? tag ?? from),
          to: releaseOf(from)
        })
      }
      yield* composeUp(paths, options, false)
      yield* lock.owesPutBack(false)
    })
  )
  yield* Console.log(`✓ ${versionName(releaseOf(from))} is back in compose.yaml and started`)
  return releaseOf(from)
})
// tla:upgrade end

// ---------------------------------------------------------------------------------------------------------------
// upgrade

/** A release on GitHub. */
export interface ReleaseInfo {
  readonly tag: string
  readonly url: string
}

export const RELEASES_URL = "https://api.github.com/repos/phocal-ai/ot-gateway/releases/latest"

const ReleaseAnswer = Schema.Struct({ tag_name: Schema.String, html_url: Schema.String })

/** The newest release (not a pre-release), from GitHub. */
export const latestRelease: Effect.Effect<ReleaseInfo, DeployFailed> = Effect.gen(function* () {
  const response = yield* HttpClient.get(RELEASES_URL, { headers: { accept: "application/vnd.github+json" } })
  const ok = yield* HttpClientResponse.filterStatusOk(response)
  const answer = yield* Effect.flatMap(ok.json, Schema.decodeUnknownEffect(ReleaseAnswer))
  return { tag: answer.tag_name, url: answer.html_url }
}).pipe(
  Effect.provide(FetchHttpClient.layer),
  Effect.timeout("10 seconds"),
  // Every failure here means one thing: the newest release is not known.
  Effect.mapError(
    (error) =>
      new DeployFailed({
        code: "release-lookup-failed",
        message: `could not ask GitHub for the newest release: ${error.message}`,
        hint: "No internet from this machine, or GitHub's rate limit: name the release with --to",
        next: "ot-gateway upgrade --to <tag>"
      })
  )
)

export interface UpgradeOptions extends DeployOptions {
  /** Only report whether a newer release exists. */
  readonly check: boolean
  /** The release to move to; the newest when absent. */
  readonly to?: string | undefined
  /** `OT_GATEWAY_TAG` in this environment: Compose would run it instead of compose.yaml's tag. */
  readonly envTag?: string | undefined
  readonly latest?: Effect.Effect<ReleaseInfo, DeployFailed> | undefined
  /**
   * For `--check` in a folder without a compose.yaml (macOS, an npm install): this CLI's release (`readVersion`)
   * and the command that updates it (null when it runs from a cache, as npx runs it: nothing is installed). Without them, or from a checkout (`dev`), the check needs a compose.yaml.
   */
  readonly installed?: { readonly version: string; readonly update: string | null } | undefined
}

export interface UpgradeCheckReport {
  readonly ok: true
  readonly action: "upgrade-check"
  /** The compose.yaml whose release was compared; null when it was this CLI's own (no compose.yaml in the folder). */
  readonly compose: string | null
  readonly current: string
  readonly latest: string
  readonly available: boolean
  readonly notes: string | null
  readonly next: string | null
}

export interface UpgradeReport {
  readonly ok: true
  readonly action: "upgrade"
  readonly compose: string
  readonly from: string
  readonly to: string
  /** False when it runs `to` already. */
  readonly upgraded: boolean
  readonly values: ValuesFlowing | null
  /** The release an upgrade stopped halfway had moved away from, put back first; null when none was stopped. */
  readonly recovered: string | null
  readonly next: string | null
}

const compareTags = (pinnedLeft: string, pinnedRight: string) => {
  const left = releaseOf(pinnedLeft)
  const right = releaseOf(pinnedRight)
  const a = parseRelease(left)
  const b = parseRelease(right)
  if (a === undefined || b === undefined) return left === right ? 0 : undefined
  const numbers = a[0] - b[0] || a[1] - b[1] || a[2] - b[2]
  if (numbers !== 0 || left === right) return numbers
  // The same numbers: a pre-release (`v0.16.0-rc.1`) comes before the release (`v0.16.0`).
  const preLeft = /^v?\d+\.\d+\.\d+-/.test(left)
  const preRight = /^v?\d+\.\d+\.\d+-/.test(right)
  if (preLeft !== preRight) return preLeft ? -1 : 1
  return left < right ? -1 : 1
}

// tla:upgrade begin (Write, RbWrite, IntWrite: a write of compose.yaml is whole or absent)
/** Writes `text` to `path` through a new file renamed over it, so a cut-off write leaves the old file whole. */
const replaceFile = Effect.fn("replaceFile")(function* (path: string, text: string) {
  const fs = yield* FileSystem.FileSystem
  // A symlinked compose.yaml stays a link: the file it names changes. Its mode stays as it was.
  const target = yield* fs.realPath(path)
  const mode = (yield* fs.stat(target)).mode & 0o777
  yield* writeAtomically(target, text, mode)
})
// tla:upgrade end

/** The tag Compose would run instead of compose.yaml's: `OT_GATEWAY_TAG` in the environment or the folder's .env. */
const overridingTag = Effect.fn("overridingTag")(function* (paths: DeployPaths, envTag: string | undefined) {
  if (envTag !== undefined && envTag !== "") return `OT_GATEWAY_TAG=${envTag} in this shell`
  const fs = yield* FileSystem.FileSystem
  const dotEnv = join(paths.folder, ".env")
  const text = yield* fs.readFileString(dotEnv).pipe(Effect.orElseSucceed(() => ""))
  return /^\s*OT_GATEWAY_TAG\s*=/m.test(text) ? `OT_GATEWAY_TAG in ${dotEnv}` : undefined
})

/**
 * `upgrade`: to the newest release (or `--to`), checked before and after; on a failure after the switch, the old
 * release is put back. `--check` only compares.
 */
export const upgrade = Effect.fn("upgrade")(function* (target: string, options: UpgradeOptions) {
  const paths = yield* deployPaths(target)
  const installed = options.installed
  if (
    options.check &&
    options.to === undefined &&
    installed !== undefined &&
    installed.version !== "dev" &&
    !(yield* (yield* FileSystem.FileSystem).exists(paths.compose))
  ) {
    // No Compose here: the gateway of this folder is this CLI (start, run), so its own release is what to compare.
    const release = yield* (options.latest ?? latestRelease).pipe(
      Effect.mapError(
        (error) =>
          new DeployFailed({
            code: error.code,
            message: error.message,
            ...(error.hint === undefined ? {} : { hint: error.hint })
          })
      )
    )
    const current = tagName(installed.version)
    const order = compareTags(release.tag, current)
    const newer = order === undefined ? release.tag !== current : order > 0
    yield* Console.log(
      newer
        ? `${versionName(release.tag)} is out; this CLI is ${versionName(current)} (no compose.yaml here, so the gateway of this folder runs with it)${installed.update === null ? ": run it as ot-gateway@latest" : ""}. Notes: ${release.url}`
        : `✓ ${versionName(current)} is the newest release`
    )
    return {
      ok: true,
      action: "upgrade-check",
      compose: null,
      current,
      latest: release.tag,
      available: newer,
      notes: newer ? release.url : null,
      next: newer ? installed.update : null
    } satisfies UpgradeCheckReport
  }
  if (options.check) return yield* upgradeLocked(paths, options, Option.none())
  // Without a compose.yaml the upgrade says so itself.
  if (yield* (yield* FileSystem.FileSystem).exists(paths.compose)) yield* ownGateway(paths, options, "start")
  // tla:upgrade begin (Lock, RecoverWrite, RecoverUp: the lock for the whole upgrade, a stopped one put right first)
  const report = yield* Effect.scoped(
    Effect.gen(function* () {
      const lock = yield* acquireUpgradeLock(paths.folder, { command: "upgrade", cli: options.cli })
      const recovered = yield* recoverUpgrade(paths, options, lock)
      const done = yield* upgradeLocked(paths, options, Option.some(lock))
      return { ...done, recovered }
    })
  )
  // The lock is gone before the report: a kill from here on leaves nothing to put back.
  if (report.action === "upgrade" && report.upgraded) {
    yield* Console.log(`✓ upgraded ${versionName(report.from)} → ${versionName(report.to)}`)
  }
  return report
  // tla:upgrade end
})

/** The upgrade itself, under the lock (`lock`), or `--check` without one. */
const upgradeLocked = Effect.fn("upgradeLocked")(function* (
  paths: DeployPaths,
  options: UpgradeOptions,
  lock: Option.Option<UpgradeLock>
) {
  // tla:upgrade begin (Read, Pull, Check, Write, Up, Values, RbLogs, RbWrite, RbUp, RbValues, CtrlC, IntWrite, IntUp)
  const text = yield* readCompose(paths, options)
  const pinnedCurrent = composeTag(text)
  const image = composeImage(text)
  if (pinnedCurrent === undefined || image === undefined) {
    return yield* new DeployFailed({
      code: "compose-no-tag",
      message: `${paths.compose} names no image:\${OT_GATEWAY_TAG:-<tag>}, so upgrade does not know where the release is set`,
      hint: "Edit its image line by hand, or start from the release's compose.yaml (move yours aside, then up writes one)"
    })
  }
  const release: ReleaseInfo =
    options.to === undefined
      ? yield* (options.latest ?? latestRelease).pipe(
          Effect.mapError(
            (error) =>
              new DeployFailed({
                code: error.code,
                message: error.message,
                ...(error.hint === undefined ? {} : { hint: error.hint }),
                next: `${options.cli} upgrade${resolve(options.cwd) === paths.folder ? "" : ` ${shellArgument(paths.config)}`} --to <tag>`
              })
          )
        )
      : { tag: tagName(options.to), url: `https://github.com/phocal-ai/ot-gateway/releases/tag/${tagName(options.to)}` }
  // The release, without the digest a former upgrade pinned it to: what the person reads and what is compared.
  const current = releaseOf(pinnedCurrent)
  const order = compareTags(release.tag, current)
  const newer = order === undefined ? release.tag !== current : order > 0
  const next = options.to === undefined ? newer : release.tag !== current

  if (options.check) {
    yield* Console.log(
      newer
        ? `${versionName(release.tag)} is out; this folder runs ${versionName(current)}. Notes: ${release.url}`
        : `✓ ${versionName(current)} is the newest release`
    )
    return {
      ok: true,
      action: "upgrade-check",
      compose: paths.compose,
      current,
      latest: release.tag,
      available: newer,
      notes: newer ? release.url : null,
      next: newer
        ? `${options.cli} upgrade${resolve(options.cwd) === paths.folder ? "" : ` ${shellArgument(paths.config)}`}`
        : null
    } satisfies UpgradeCheckReport
  }
  if (!next) {
    yield* Console.log(
      `✓ ${versionName(current)} is the ${options.to === undefined ? "newest release" : "release named"}; nothing to do`
    )
    return {
      ok: true,
      action: "upgrade",
      compose: paths.compose,
      from: current,
      to: current,
      upgraded: false,
      values: null,
      recovered: null,
      next: null
    } satisfies UpgradeReport
  }

  const overridden = yield* overridingTag(paths, options.envTag)
  if (overridden !== undefined) {
    return yield* new DeployFailed({
      code: "tag-overridden",
      message: `${overridden} sets the release instead of compose.yaml, so writing a tag there changes nothing`,
      hint: "Remove OT_GATEWAY_TAG, then upgrade again",
      next: "unset OT_GATEWAY_TAG"
    })
  }

  const config = yield* checkedConfig(paths, options)
  if (config.status === undefined) {
    return yield* new DeployFailed({
      code: "no-status-page",
      message: `${paths.config} has no status block, so upgrade cannot see whether values flow on the new release, and would not know to go back`,
      hint: 'Add "status": {} to it and restart the gateway, then upgrade',
      next: `${options.cli} restart${resolve(options.cwd) === paths.folder ? "" : ` ${shellArgument(paths.config)}`}`
    })
  }
  const docker = yield* Docker
  const fetchSnapshot = options.fetchSnapshot ?? liveSnapshot

  // What flows now: the new release has to bring back at least these, and only these when devices are down today.
  const before = yield* Effect.result(fetchSnapshot(statusUrlOf(config.status)))
  const required =
    before._tag === "Success" &&
    before.success.id === config.id &&
    before.success.site === config.site &&
    before.success.building === config.building
      ? pointsWithValue(before.success)
      : undefined

  // What to put back if this CLI is stopped from here on (killed, a power cut): the next upgrade or up reads it.
  if (Option.isSome(lock)) yield* lock.value.record({ from: pinnedCurrent, to: release.tag })
  const taggedImage = `${image}:${release.tag}`
  yield* Console.log(`… pulling ${taggedImage}`)
  const pulled = yield* docker.run(["pull", "-q", taggedImage], { timeout: COMPOSE_TIMEOUT })
  // The digest the registry gave for the tag: compose.yaml names it beside the tag, so a tag moved on the registry
  // later (or a registry that answers with another image) never changes what this folder runs, and the release's
  // check below runs the very image that will start. A copy loaded by hand (docker load) has none, and keeps the
  // tag alone; so do a moving tag (dev, latest), which is meant to move, and a release older than PINNED_SINCE,
  // whose CLI would read the digest as part of its release.
  if (pulled.exitCode !== 0) {
    // A site without internet may have loaded the image by hand (docker load): the copy here does.
    const local = yield* docker.run(["image", "inspect", "--format", "{{.Id}}", taggedImage], { timeout: "1 minute" })
    if (local.exitCode !== 0) {
      return yield* dockerFailure(pulled, "pull-failed", `could not pull ${taggedImage}`, `docker pull ${taggedImage}`)
    }
    yield* Console.log(`! could not pull ${taggedImage} (${lastLine(pulled)}); using the copy on this machine`)
  }
  const pinnable = isPinnedRelease(release.tag)
  const inspected = pinnable
    ? yield* docker.run(["image", "inspect", "--format", "{{json .RepoDigests}}", taggedImage], {
        timeout: "1 minute"
      })
    : undefined
  const digests =
    inspected !== undefined && inspected.exitCode === 0
      ? Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.String)))(inspected.stdout.trim())
      : Option.none()
  const digest = Option.isSome(digests) ? digestOf(digests.value, image) : undefined
  const pinned = digest === undefined ? release.tag : `${release.tag}@${digest}`
  yield* Console.log(
    digest !== undefined
      ? `✓ ${pulled.exitCode === 0 ? "pulled" : "found"} ${taggedImage}, pinned to ${digest}`
      : pulled.exitCode !== 0
        ? `! the copy on this machine names no digest from ${image}, so compose.yaml keeps the tag alone`
        : pinnable
          ? `✓ pulled ${taggedImage} (Docker named no digest for ${image}, so compose.yaml keeps the tag alone)`
          : `✓ pulled ${taggedImage}`
  )
  const newImage = `${image}:${pinned}`

  // The new release's own check, on this folder, read-only and without a network: a key it no longer takes, or one
  // it needs, shows here, before anything changes.
  const checked = yield* docker.run(
    [
      "run",
      "--rm",
      "--network",
      "none",
      "-v",
      `${paths.configFolder}:/etc/ot-gateway:ro`,
      newImage,
      "check",
      `/etc/ot-gateway/${folderConfigName}`
    ],
    { timeout: "2 minutes" }
  )
  if (checked.exitCode !== 0) {
    return yield* new DeployFailed({
      code: "config-rejected",
      message: `${versionName(release.tag)} does not take ${paths.config}: ${withoutControls(lastLine(checked).replace(/^error:\s*/, ""))}`,
      hint: `Nothing changed; ${versionName(current)} still runs. The release notes say what changed in the config: ${release.url}`,
      next: `docker run --rm -v ${shellArgument(`${paths.configFolder}:/etc/ot-gateway:ro`)} ${newImage} check /etc/ot-gateway/${folderConfigName}`
    })
  }
  yield* Console.log(`✓ ${versionName(release.tag)} takes ${paths.config}`)

  // From the write of compose.yaml until the new release has proven itself or the old one is started again.
  const owesPutBack = (owes: boolean) => (Option.isSome(lock) ? lock.value.owesPutBack(owes) : Effect.void)

  const rollback = (why: DeployFailed) =>
    Effect.gen(function* () {
      yield* Console.log(`✗ ${why.message}`)
      // The failed release's last words, before its container is replaced and its log with it.
      // Best effort: a Docker that hangs here only loses them, it never keeps the rollback from starting.
      const logs = yield* Effect.result(
        docker.run(composeArgs(paths, "logs", "--no-log-prefix", "--tail", "20", "gateway"), {
          timeout: "30 seconds"
        })
      )
      const lastWords =
        logs._tag === "Success" && logs.success.exitCode === 0
          ? lastLogEntry(`${logs.success.stdout}\n${logs.success.stderr}`)
          : undefined
      yield* Console.log(`… going back to ${versionName(current)}`)
      // compose.yaml back first: without it, the next boot starts the failed release again.
      yield* replaceFile(paths.compose, text).pipe(
        Effect.mapError(
          (error) =>
            new DeployFailed({
              code: "rollback-failed",
              message: `${versionName(release.tag)} failed (${why.message}), and compose.yaml could not be written back: ${error.message}`,
              hint: `Once the disk takes writes again, ${options.cli} up${resolve(options.cwd) === paths.folder ? "" : ` ${shellArgument(paths.config)}`} puts ${versionName(current)} back (half a minute from now at the latest). Or write ${pinnedCurrent} into compose.yaml's image line by hand, then start it`,
              next: `sed -i '/^ *image:/s/OT_GATEWAY_TAG:-[^}]*/OT_GATEWAY_TAG:-${pinnedCurrent}/' ${shellArgument(paths.compose)} && ${composeCommand(paths, options.cwd, "up -d")}`
            })
        )
      )
      yield* recordDeploy(paths, { by: "rollback", from: release.tag, to: current, reason: why.message })
      // With no values to compare to (the gateway did not answer before), the old release answering is enough.
      const back = yield* Effect.result(
        composeUp(paths, options, false).pipe(
          Effect.andThen(owesPutBack(false)),
          Effect.andThen(valuesFor(paths, config, options, { version: current, required: required ?? new Set() }))
        )
      )
      if (back._tag === "Failure") {
        return yield* new DeployFailed({
          code: "rollback-failed",
          message: `${versionName(release.tag)} failed (${why.message}), and ${versionName(current)} did not come back either: ${back.failure.message}`,
          hint: back.failure.hint ?? "Its log says why",
          next: back.failure.next ?? logsCommand(paths, options)
        })
      }
      return yield* new DeployFailed({
        code: "upgrade-rolled-back",
        message: `${versionName(release.tag)} failed, so ${versionName(current)} runs again: ${why.message}${lastWords === undefined ? "" : `. Its log ended with: ${lastWords}`}`,
        hint: `Nothing else changed. The release notes may say what changed: ${release.url}`,
        next: `${options.cli} status`
      })
    })

  const values = yield* Effect.gen(function* () {
    // Inside onInterrupt's scope and uninterruptible: a Ctrl-C during the write lands after it, and puts it back.
    yield* Effect.uninterruptible(
      owesPutBack(true).pipe(
        Effect.andThen(replaceFile(paths.compose, withComposeTag(text, pinned))),
        // compose.yaml is as it was.
        Effect.tapError(() => owesPutBack(false))
      )
    )
    yield* recordDeploy(paths, { by: "upgrade", from: current, to: release.tag })
    yield* composeUp(paths, options, false)
    yield* Console.log(`✓ started ${newImage}`)
    const flowing = yield* valuesFor(paths, config, options, { version: release.tag, required })
    yield* owesPutBack(false)
    return flowing
  }).pipe(
    Effect.catchTag("DeployFailed", rollback),
    // Stopped halfway (Ctrl-C): compose.yaml and the running gateway go back to the release they had.
    Effect.onInterrupt(() =>
      Effect.gen(function* () {
        yield* replaceFile(paths.compose, text)
        yield* recordDeploy(paths, { by: "recovery", from: release.tag, to: current })
        yield* composeUp(paths, options, false)
        yield* owesPutBack(false)
      }).pipe(Effect.catch((error) => Console.error(`could not go back to ${versionName(current)}: ${error.message}`)))
    )
  )
  return {
    ok: true,
    action: "upgrade",
    compose: paths.compose,
    from: current,
    to: release.tag,
    upgraded: true,
    values,
    recovered: null,
    next: `${options.cli} status`
  } satisfies UpgradeReport
  // tla:upgrade end
})

/** The last lines of a report for a person: the command to run next. */
export const nextLine = (next: string | null) => (next === null ? [] : [`next: ${next}`])
