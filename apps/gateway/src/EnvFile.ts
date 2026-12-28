/**
 * `./ot-gateway.env`, read into the environment when the CLI starts, so `ot-gateway run`, `watch` and `discover`
 * in the gateway's folder find the broker password where Docker Compose does (LoadConfig.ts reads the one next to a
 * config in another folder too). Variables already set win: the
 * shell, systemd's EnvironmentFile and the container's env_file all come first. A missing file is not an error.
 * Values are never logged.
 */
import { resolve } from "node:path"
import { parseEnv } from "node:util"
import { MAX_ENV_BYTES, readOwnFileSync, readRegularFileSync } from "./SafeFile.ts"

export const envFileName = "ot-gateway.env"

/**
 * The variables of `text` that `env` does not set yet. Empty ones are left out: `init` writes the password line
 * empty, and an unset variable gets the gateway's clear "not set" error where an empty one would fail at the broker.
 */
export const missingFromEnv = (text: string, env: Readonly<Record<string, string | undefined>>) =>
  Object.entries(parseEnv(text)).filter(([name, value]) => value !== "" && env[name] === undefined)

/**
 * Variables an env file may not set for the CLI. The file is in config/, which the gateway's container may write,
 * and the CLI starts `docker` and `docker compose` with its own environment: a variable that points Docker at
 * another daemon, plugin folder or compose file, loads a library into a program, runs code in Node or picks the
 * image's tag would let a compromised gateway run what it likes as the person at the next `up` or `upgrade`. The
 * same goes for which host and account `gh` files a report as, and for who the person is and how they are logged in,
 * which the CLI's hints name.
 * The gateway in the container reads the file itself (packaging/compose.yaml names it in OT_GATEWAY_ENV_FILE), so the
 * same holds there. A compose.yaml from before that passes the whole file with `env_file`, and pins what loads code.
 */
export const isRefusedFromFile = (name: string) =>
  /^(DOCKER_|COMPOSE_|BUILDKIT_|BUILDX_|LD_|DYLD_|OPENSSL_|XDG_|SSH_|GITHUB_|GH_|GIT_)/.test(name) ||
  /^npm_/i.test(name) ||
  // What decides whom the CLI trusts and through which proxy it talks: never the gateway's own file's to say.
  /^(https?|all|no)_proxy$/i.test(name) ||
  [
    // Which folders the wrapper found to be this one (Deploy.ts, sameFolder).
    "OT_GATEWAY_SAME_FOLDER",
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "SHELL",
    "ENV",
    "BASH_ENV",
    "NODE_OPTIONS",
    "NODE_PATH",
    "NODE_COMPILE_CACHE",
    "NODE_TLS_REJECT_UNAUTHORIZED",
    "NODE_EXTRA_CA_CERTS",
    "NODE_USE_ENV_PROXY",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    // Which other env file is read (main.ts), and where the databases may go, is not one env file's to say.
    "OT_GATEWAY_ENV_FILE",
    "OT_GATEWAY_DATA_DIR",
    "OT_GATEWAY_TAG",
    "OT_GATEWAY_IMAGE"
  ].includes(name)

/** What each env file put into an environment: the variable and the value it had there. */
const fromFiles = new WeakMap<object, Map<string, { readonly file: string; readonly value: string }>>()

/**
 * The env file `name` came from in `env`, when a file set it and it still has that file's value; undefined when the
 * shell (or whoever started the process) set it, or it is not set. A secret kept in a file goes only where the same
 * file says, since the gateway's own container can write that file.
 */
export const envSource = (name: string, env: Readonly<Record<string, string | undefined>> = process.env) => {
  const from = fromFiles.get(env)?.get(name)
  return from !== undefined && env[name] === from.value ? from.file : undefined
}

/**
 * Takes the variables out of `env` that a file `drop` names put there and that still have its value: the CLI then
 * reads another gateway's folder, or the file does not say them any more. The shell's own stay.
 */
const dropFromFiles = (env: Record<string, string | undefined>, drop: (file: string, name: string) => boolean) => {
  const set = fromFiles.get(env)
  for (const [name, from] of set ?? []) {
    if (!drop(from.file, name)) continue
    if (env[name] === from.value) delete env[name]
    set?.delete(name)
  }
}

/**
 * Takes every variable out of `env` that an env file outside `folder` put there, except the file named by
 * `OT_GATEWAY_ENV_FILE`: one gateway's secrets are not another's. `folder` is a gateway's (`composeFolderOf`), whose
 * env file is at its top or in `config/`.
 */
export const dropOtherFolders = (
  folder: string,
  folderOf: (file: string) => string,
  env: Record<string, string | undefined> = process.env
) => {
  const named = env["OT_GATEWAY_ENV_FILE"]
  const shared = named === undefined || named === "" ? undefined : resolve(named)
  dropFromFiles(env, (file) => file !== shared && folderOf(file) !== folder)
}

/**
 * Adds the variables of `./ot-gateway.env` that are not set already to `process.env`. Read again (the MCP server
 * does before each tool call, since `secret set` changes the file while it runs), a variable this file set
 * earlier takes the file's value now, and goes when the file does not say it any more; one the shell or another file
 * set stays.
 */
export const loadEnvFile = (
  file = envFileName,
  env: Record<string, string | undefined> = process.env,
  /** `followLinks`: for a file the person names themselves, which may be a link; one in the gateway's folder may not. */
  options: {
    readonly followLinks?: boolean
    /** This file's values win over those another env file set, except the one named here (`OT_GATEWAY_ENV_FILE`). */
    readonly overOthersBut?: string | undefined
  } = {}
) => {
  let text: string
  try {
    text =
      options.followLinks === true
        ? readRegularFileSync(file, MAX_ENV_BYTES)
        : readOwnFileSync(file, MAX_ENV_BYTES).toString("utf8")
  } catch (error) {
    // No file is the usual case outside a gateway folder. Anything else (permissions) is said, without the values.
    const missing = error instanceof Error && "code" in error && error.code === "ENOENT"
    if (!missing) process.stderr.write(`ot-gateway: could not read ${file}: ${String(error)}\n`)
    dropFromFiles(env, (from) => from === resolve(file))
    return
  }
  const says = parseEnv(text)
  dropFromFiles(env, (from, name) => from === resolve(file) && (says[name] ?? "") === "")
  const set = fromFiles.get(env) ?? new Map<string, { readonly file: string; readonly value: string }>()
  fromFiles.set(env, set)
  const own = Object.fromEntries(
    Object.entries(env).filter(([name, value]) => {
      const before = set.get(name)
      if (before === undefined || before.value !== value) return true
      if (before.file === resolve(file)) return false
      return !("overOthersBut" in options) || before.file === resolve(options.overOthersBut ?? "")
    })
  )
  // Already set to what the file says, as a process the CLI started has it from its parent: it is the file's value.
  for (const [name, value] of Object.entries(says)) {
    if (value !== undefined && value !== "" && own[name] === value && !set.has(name) && !isRefusedFromFile(name)) {
      set.set(name, { file: resolve(file), value })
    }
  }
  for (const [name, value] of missingFromEnv(text, own)) {
    if (value === undefined) continue
    if (isRefusedFromFile(name)) {
      // Said without the value: the file is the gateway's, and the variable stays as the shell has it.
      process.stderr.write(`ot-gateway: ${file} sets ${name}, which the CLI does not take from an env file\n`)
      continue
    }
    env[name] = value
    set.set(name, { file: resolve(file), value })
  }
}
