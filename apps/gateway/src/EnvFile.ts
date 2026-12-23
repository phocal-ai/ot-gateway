/**
 * `./ot-gateway.env`, read into the environment when the CLI starts, so `ot-gateway run`, `watch` and `discover`
 * in the gateway's folder find the broker password where Docker Compose does (LoadConfig.ts reads the one next to a
 * config in another folder too). Variables already set win: the
 * shell, systemd's EnvironmentFile and the container's env_file all come first. A missing file is not an error.
 * Values are never logged.
 */
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { parseEnv } from "node:util"
import { readOwnFileSync } from "./SafeFile.ts"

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
 * image's tag would let a compromised gateway run what it likes as the person at the next `up` or `upgrade`.
 * The gateway in the container reads the file itself (packaging/compose.yaml names it in OT_GATEWAY_ENV_FILE), so the
 * same holds there. A compose.yaml from before that passes the whole file with `env_file`, and pins what loads code.
 */
export const isRefusedFromFile = (name: string) =>
  /^(DOCKER_|COMPOSE_|BUILDKIT_|BUILDX_|LD_|DYLD_|OPENSSL_|XDG_)/.test(name) ||
  // What decides whom the CLI trusts and through which proxy it talks: never the gateway's own file's to say.
  /^(https?|all|no)_proxy$/i.test(name) ||
  [
    "PATH",
    "HOME",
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
    // report send runs gh with the CLI's environment: which host and account it files as is the person's.
    "GH_HOST",
    "GH_TOKEN",
    "GH_CONFIG_DIR",
    // Which other env file is read (main.ts) is not one env file's to say.
    "OT_GATEWAY_ENV_FILE",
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
 * Adds the variables of `./ot-gateway.env` that are not set already to `process.env`. Read again (the MCP server
 * does before each tool call, since `secret set` changes the file while it runs), a variable this file set
 * earlier takes the file's value now; one the shell or another file set stays.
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
    text = options.followLinks === true ? readFileSync(file, "utf8") : readOwnFileSync(file).toString("utf8")
  } catch (error) {
    // No file is the usual case outside a gateway folder. Anything else (permissions) is said, without the values.
    const missing = error instanceof Error && "code" in error && error.code === "ENOENT"
    if (!missing) process.stderr.write(`ot-gateway: could not read ${file}: ${String(error)}\n`)
    return
  }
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
  for (const [name, value] of Object.entries(parseEnv(text))) {
    if (value !== undefined && value !== "" && own[name] === value && !set.has(name)) {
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
