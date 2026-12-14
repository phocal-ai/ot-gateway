#!/usr/bin/env node
// The phocal-ai engineering standard: resolve it, compare a repository against it, render config from it.
//
//   node standard.mjs check   [--repo DIR] [--standard DIR] [--json] [--strict]
//   node standard.mjs resolve  --standard DIR --profiles base,effect,node
//   node standard.mjs render  [--repo DIR] [--standard DIR]
//   node standard.mjs lock     --standard DIR [--repo DIR]
//   node standard.mjs recommended [--repo DIR] [--standard DIR]
//
// check compares the repository against its own lock (.claude/standard.lock.json), offline, unless --standard
// names a plugin's standard/ directory: then it resolves that standard with the repository's profiles. A
// difference that `.claude/standard.json` lists under `overrides` is reported as overridden, not as drift.
//
// The recommended setup (standard/recommended.json) maps what a repository is (its files, profiles and dependencies)
// to the Claude Code plugins, settings env and MCP servers it should turn on; check reports what a matching
// repository lacks, render includes it, and `recommended` lists which entries apply and why. Its advisories are
// information for a repository's owners (a library the standard moves away from): check lists them as INFO and
// never fails on them.
//
// lock writes .claude/standard.lock.json from --standard, copies this file to .claude/standard.mjs and sets the
// `standard` version in .claude/standard.json. The copy in a repository is generated: change the plugin's.
//
// Node built-ins only, so the copy runs in any repository, CI or fresh clone without an install.

import { execFileSync } from "node:child_process"
import { copyFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { argv, exit, stdout } from "node:process"
import { fileURLToPath } from "node:url"

const DECLARATION = ".claude/standard.json"
const MCP = ".mcp.json"
const LOCK = ".claude/standard.lock.json"
const COPY = ".claude/standard.mjs"
const EFFECT_PLUGIN = "@effect/language-service"

// ---------------------------------------------------------------------------------------------- parsing

/** JSON with comments and trailing commas, as tsconfig and oxlint allow. */
export const parseJsonc = (text) => {
  let out = ""
  let inString = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    const next = text[i + 1]
    if (inString) {
      out += c
      if (c === "\\") {
        out += next ?? ""
        i++
      } else if (c === '"') {
        inString = false
      }
    } else if (c === '"') {
      inString = true
      out += c
    } else if (c === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i++
      out += "\n"
    } else if (c === "/" && next === "*") {
      i += 2
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++
      i++
    } else {
      out += c
    }
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"))
}

const readJson = (path) => parseJsonc(readFileSync(path, "utf8"))
const readJsonIfExists = (path) => (existsSync(path) ? readJson(path) : undefined)

const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value)

/** Objects merge key by key, arrays of strings take the union, anything else: the later value wins. */
export const merge = (a, b) => {
  if (isObject(a) && isObject(b)) {
    const out = { ...a }
    for (const [key, value] of Object.entries(b)) {
      out[key] = key in a ? merge(a[key], value) : value
    }
    return out
  }
  if (Array.isArray(a) && Array.isArray(b) && [...a, ...b].every((x) => typeof x === "string")) {
    return [...new Set([...a, ...b])]
  }
  return b
}

// ------------------------------------------------------------------------------------------ resolution

/** The standard at `dir` (a plugin's standard/ directory) with the named profiles merged into its base. */
export const resolveStandard = (dir, profiles) => {
  const base = readJson(join(dir, "standard.json"))
  const available = readdirSync(join(dir, "profiles"))
    .filter((f) => f.endsWith(".json"))
    .map((f) => f.slice(0, -5))
  let resolved = { check: base.check, render: base.render }
  for (const profile of profiles) {
    if (profile === "base") continue
    if (!available.includes(profile)) {
      throw new Error(`Unknown profile "${profile}"; the standard has base, ${available.join(", ")}`)
    }
    const fragment = readJson(join(dir, "profiles", `${profile}.json`))
    resolved = merge(resolved, { check: fragment.check ?? {}, render: fragment.render ?? {} })
  }
  const recommended = readJsonIfExists(join(dir, "recommended.json"))
  return {
    version: base.version,
    profiles: ["base", ...profiles.filter((p) => p !== "base")],
    ...resolved,
    ...(recommended === undefined ? {} : { recommended })
  }
}

// ------------------------------------------------------------------------------------------- versions

const parseVersion = (text) => {
  const match = /(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(String(text))
  return match ? [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)] : undefined
}

/** Compares the lowest version two ranges allow: negative when a is older. */
export const compareVersions = (a, b) => {
  const va = parseVersion(a)
  const vb = parseVersion(b)
  if (!va || !vb) return Number.NaN
  for (let i = 0; i < 3; i++) {
    if (va[i] !== vb[i]) return va[i] - vb[i]
  }
  return 0
}

/** The version a pnpm catalog entry names, read from pnpm-workspace.yaml without a YAML parser. */
const catalogVersion = (repo, name, spec) => {
  const file = join(repo, "pnpm-workspace.yaml")
  if (!existsSync(file)) return undefined
  const catalog = spec === "catalog:" ? "catalog" : undefined
  if (!catalog) return undefined
  const lines = readFileSync(file, "utf8").split("\n")
  let inside = false
  for (const line of lines) {
    if (/^catalog:\s*$/.test(line)) {
      inside = true
      continue
    }
    if (inside && /^\S/.test(line)) inside = false
    if (!inside) continue
    const match = /^\s+['"]?([^'":]+)['"]?:\s*['"]?([^'"#\s]+)/.exec(line)
    if (match && match[1] === name) return match[2]
  }
  return undefined
}

// ------------------------------------------------------------------------------------------ the repository

const SEVERITY = { off: 0, allow: 0, warn: 1, error: 2, deny: 2, 0: 0, 1: 1, 2: 2 }
const severityOf = (value) => SEVERITY[Array.isArray(value) ? value[0] : value]

/** Reads a tsconfig and the relative files it extends; later files win. */
const readTsconfig = (path) => {
  const config = readJson(path)
  const parents = config.extends === undefined ? [] : [config.extends].flat()
  let merged = {}
  for (const parent of parents) {
    if (typeof parent === "string" && parent.startsWith(".")) {
      const target = resolve(dirname(path), parent.endsWith(".json") ? parent : `${parent}.json`)
      if (existsSync(target)) merged = merge(merged, readTsconfig(target))
    }
  }
  return merge(merged, config)
}

/** Directories of the workspace packages pnpm-workspace.yaml lists (`dir/*` and `dir` entries). */
const workspaceDirs = (repo) => workspaceManifests(repo).map(dirname)

const PINNED = /^[=v]?(\d+\.\d+\.\d+(?:-[\w.]+)?)$/

/** Orders two exact versions, pre-release identifiers included (`4.0.0-beta.5` < `4.0.0-beta.12` < `4.0.0`). */
const compareExact = (a, b) => {
  const core = compareVersions(a, b)
  if (core !== 0) return core
  const pa = a.split("-").slice(1).join("-")
  const pb = b.split("-").slice(1).join("-")
  if (pa === "" || pb === "") return pa === pb ? 0 : pa === "" ? 1 : -1
  const ia = pa.split(".")
  const ib = pb.split(".")
  for (let i = 0; i < Math.min(ia.length, ib.length); i++) {
    if (ia[i] === ib[i]) continue
    const numeric = [/^\d+$/.test(ia[i]), /^\d+$/.test(ib[i])]
    if (numeric[0] && numeric[1]) return Number(ia[i]) - Number(ib[i])
    if (numeric[0] !== numeric[1]) return numeric[0] ? -1 : 1
    return ia[i] < ib[i] ? -1 : 1
  }
  return ia.length - ib.length
}

const newest = (versions) => versions.toSorted((a, b) => compareExact(b, a))[0]

/** The versions pnpm-lock.yaml resolves `name` to across its importers, read without a YAML parser. */
const lockedVersions = (repo, name) => {
  const file = join(repo, "pnpm-lock.yaml")
  if (!existsSync(file)) return []
  const out = []
  let inside = false
  let entry = false
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (/^\S/.test(line)) {
      inside = /^importers:\s*$/.test(line)
      continue
    }
    if (!inside) continue
    const key = /^ {6}['"]?([^'":\s]+)['"]?:\s*$/.exec(line)
    if (key) {
      entry = key[1] === name
      continue
    }
    if (!/^ {8}\S/.test(line)) entry = false
    const version = entry ? /^ {8}version:\s*['"]?(\d+\.\d+\.\d+(?:-[\w.]+)?)/.exec(line) : null
    if (version) out.push(version[1])
  }
  return out
}

/**
 * The version of `name` the repository runs. With a lockfile it is the same for a commit with or without an
 * install: the newest pnpm-lock.yaml resolves across its importers, else the newest that an installed copy (`node_modules/<name>`) next to a manifest
 * declaring it reports, else the newest version those manifests pin exactly. `declared` says whether a manifest
 * or the lockfile names the package; `version` is undefined when one does and nothing says which version (a
 * range or a tag, with no lockfile and no install).
 */
const installedVersion = (repo, entries, name) => {
  const named = []
  const installed = []
  let declared = false
  for (const { manifest, dir } of entries) {
    const spec =
      manifest?.dependencies?.[name] ??
      manifest?.devDependencies?.[name] ??
      manifest?.optionalDependencies?.[name] ??
      manifest?.peerDependencies?.[name]
    if (typeof spec !== "string") continue
    declared = true
    const copy = readJsonIfExists(join(dir, "node_modules", name, "package.json"))
    if (typeof copy?.version === "string") installed.push(copy.version)
    const version = spec.startsWith("catalog:") ? catalogVersion(repo, name, spec) : spec
    // Only an exact pin names the version; a range would name a different one than the install resolves.
    const exact = version === undefined ? null : PINNED.exec(version.trim())
    if (exact) named.push(exact[1])
  }
  const locked = [
    ...lockedVersions(repo, name),
    ...(entries[0].dir === repo ? [] : lockedVersions(entries[0].dir, name))
  ]
  if (!declared && locked.length === 0) return { declared: false, version: undefined }
  return { declared: true, version: newest(locked) ?? newest(installed) ?? newest(named) }
}

/** package.json files of the workspace packages pnpm-workspace.yaml lists (`dir/*` and `dir` entries). */
const workspaceManifests = (repo) => {
  const file = join(repo, "pnpm-workspace.yaml")
  if (!existsSync(file)) return []
  const out = []
  let inside = false
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (/^packages:\s*$/.test(line)) {
      inside = true
      continue
    }
    if (inside && /^\S/.test(line)) inside = false
    const match = inside ? /^\s*-\s*['"]?([^'"#\s]+)/.exec(line) : null
    if (!match || match[1].startsWith("!")) continue
    const pattern = match[1].replace(/^\.\//, "")
    const dirs = pattern.endsWith("/*")
      ? existsSync(join(repo, pattern.slice(0, -2)))
        ? readdirSync(join(repo, pattern.slice(0, -2)), { withFileTypes: true })
            .filter((d) => d.isDirectory())
            .map((d) => join(pattern.slice(0, -2), d.name))
        : []
      : [pattern]
    for (const dir of dirs) {
      const manifest = join(repo, dir, "package.json")
      if (existsSync(manifest)) out.push(manifest)
    }
  }
  return out
}

/**
 * A function from a `when` block to the signals in the repository that match it: `always`, the declaration listing
 * `name` under `recommended`, a file at the root or in a workspace package, a declared profile, or a package any
 * manifest depends on. A dependency ending in `*` matches by prefix (`@radix-ui/*`), and the signal names each
 * package that matched.
 */
const signalsIn = (repo, standard, declaration) => {
  const profiles = declaration.profiles ?? standard.profiles ?? []
  const dirs = [".", ...workspaceDirs(repo).map((dir) => relative(repo, dir))]
  const manifests = [join(repo, files(declaration).packageJson), ...workspaceManifests(repo)]
    .map(readJsonIfExists)
    .filter(Boolean)
  const declared = new Set(
    manifests.flatMap((m) =>
      [m.dependencies, m.devDependencies, m.optionalDependencies, m.peerDependencies].flatMap((d) =>
        Object.keys(d ?? {})
      )
    )
  )
  const matching = (pattern) =>
    pattern.endsWith("*")
      ? [...declared].filter((d) => d.startsWith(pattern.slice(0, -1))).toSorted()
      : declared.has(pattern)
        ? [pattern]
        : []
  const chosen = Array.isArray(declaration.recommended) ? declaration.recommended : []
  return (when = {}, name) => [
    ...(when.always === true ? ["every repository"] : []),
    ...(name !== undefined && chosen.includes(name) ? [`listed in ${DECLARATION}`] : []),
    ...(when.files ?? []).flatMap((file) =>
      dirs.filter((dir) => existsSync(join(repo, dir, file))).map((dir) => `file ${join(dir, file)}`)
    ),
    ...(when.profiles ?? []).filter((p) => profiles.includes(p)).map((p) => `profile ${p}`),
    ...(when.dependencies ?? []).flatMap(matching).map((d) => `dependency ${d}`)
  ]
}

/**
 * The recommended setups that apply to the repository, each with the signals that matched (see signalsIn), or the
 * setup's name listed under `recommended` in the declaration. `optedOut` is set when an override covers
 * `recommended.<name>`.
 */
export const recommendedFor = (repo, standard, declaration) => {
  const setups = standard.recommended?.setups ?? {}
  const signalsOf = signalsIn(repo, standard, declaration)
  const out = []
  for (const [name, setup] of Object.entries(setups)) {
    if (name.startsWith("$")) continue
    const signals = signalsOf(setup.when, name)
    // An override on the setup opts the repository out: render leaves it out, and the check still reports what is
    // missing so the override counts as used.
    const optedOut = (declaration.overrides ?? []).some(
      (o) => typeof o.path === "string" && covers(o, `recommended.${name}`)
    )
    if (signals.length) out.push({ name, setup, signals, optedOut })
  }
  return out
}

/**
 * The advisories that apply to the repository (`advisories` in recommended.json), each with the signals that
 * matched. An advisory is information for the people who own the repository, such as a library the standard
 * would move away from: the check lists it and never fails on it.
 */
export const advisoriesFor = (repo, standard, declaration) => {
  const advisories = standard.recommended?.advisories ?? {}
  const signalsOf = signalsIn(repo, standard, declaration)
  return Object.entries(advisories)
    .filter(([name]) => !name.startsWith("$"))
    .map(([name, advisory]) => ({ name, advisory, signals: signalsOf(advisory.when) }))
    .filter(({ signals }) => signals.length > 0)
}

const files = (declaration) => ({
  packageJson: "package.json",
  tsconfig: "tsconfig.base.json",
  oxlint: ".oxlintrc.json",
  oxfmt: ".oxfmtrc.json",
  claudeSettings: ".claude/settings.json",
  ...declaration.files
})

// ------------------------------------------------------------------------------------------- comparing

/**
 * Every difference between the repository and the standard's `check` section, as findings with a path such
 * as `tsconfig.compilerOptions.exactOptionalPropertyTypes`, then sorted by the repository's overrides.
 */
export const compare = (repo, standard, declaration) => {
  const findings = []
  const add = (path, expected, actual, file) => findings.push({ path, expected, actual, file })
  const want = standard.check
  const paths = files(declaration)

  // runtime
  const pkgFile = join(repo, paths.packageJson)
  const pkg = readJsonIfExists(pkgFile) ?? {}
  if (want.runtime?.node !== undefined) {
    const nvmrc = existsSync(join(repo, ".nvmrc")) ? readFileSync(join(repo, ".nvmrc"), "utf8").trim() : undefined
    const nodeVersion =
      nvmrc ??
      (existsSync(join(repo, ".node-version")) ? readFileSync(join(repo, ".node-version"), "utf8").trim() : undefined)
    if (nodeVersion === undefined || !(compareVersions(nodeVersion, want.runtime.node) >= 0)) {
      add("runtime.node", `>= ${want.runtime.node}`, nodeVersion ?? "missing", ".nvmrc")
    }
  }
  if (want.runtime?.packageManager !== undefined) {
    const manager = String(pkg.packageManager ?? "").split("@")[0]
    if (manager !== want.runtime.packageManager) {
      add("runtime.packageManager", want.runtime.packageManager, pkg.packageManager ?? "missing", paths.packageJson)
    }
  }

  // files that must exist
  for (const file of want.files ?? []) {
    if (!existsSync(join(repo, file))) add(`files.${file}`, "present", "missing", file)
  }

  // devDependencies: the root's range, else the oldest any workspace package declares, must allow nothing older
  // than the standard's
  const deps = { ...pkg.dependencies, ...pkg.devDependencies }
  const workspace = workspaceManifests(repo).map(readJson)
  const versionOf = (manifest, name) => {
    const spec = manifest.devDependencies?.[name] ?? manifest.dependencies?.[name]
    return typeof spec === "string" && spec.startsWith("catalog:") ? (catalogVersion(repo, name, spec) ?? spec) : spec
  }
  for (const [name, range] of Object.entries(want.devDependencies ?? {})) {
    let actual = versionOf({ dependencies: deps }, name)
    if (actual === undefined) {
      const found = workspace.map((m) => versionOf(m, name)).filter((v) => v !== undefined)
      actual = found.toSorted((a, b) => compareVersions(a, b))[0]
    }
    if (actual === undefined) {
      add(`devDependencies.${name}`, range, "missing", paths.packageJson)
    } else if (!(compareVersions(actual, range) >= 0)) {
      add(`devDependencies.${name}`, range, actual, paths.packageJson)
    }
  }

  // scripts: each must exist and name every token the standard lists
  for (const [name, tokens] of Object.entries(want.scripts ?? {})) {
    const script = pkg.scripts?.[name]
    if (script === undefined) {
      add(`scripts.${name}`, tokens.length ? tokens.join(" … ") : "present", "missing", paths.packageJson)
      continue
    }
    const missing = tokens.filter((token) => !script.includes(token))
    if (missing.length) add(`scripts.${name}`, `names ${missing.join(", ")}`, script, paths.packageJson)
  }

  // oxlint: plugins present, categories and rules at least as strict
  if (want.oxlint !== undefined) {
    const oxlint = readJsonIfExists(join(repo, paths.oxlint))
    if (oxlint === undefined) {
      add("oxlint", "config present", "missing", paths.oxlint)
    } else {
      for (const plugin of want.oxlint.plugins ?? []) {
        if (!(oxlint.plugins ?? []).includes(plugin))
          add(`oxlint.plugins.${plugin}`, "enabled", "missing", paths.oxlint)
      }
      for (const [category, level] of Object.entries(want.oxlint.categories ?? {})) {
        const actual = oxlint.categories?.[category]
        if (!((severityOf(actual) ?? 0) >= severityOf(level))) {
          add(`oxlint.categories.${category}`, level, actual ?? "unset", paths.oxlint)
        }
      }
      for (const [rule, value] of Object.entries(want.oxlint.rules ?? {})) {
        if (severityOf(value) === 0) continue
        const actual = oxlint.rules?.[rule]
        if (!((severityOf(actual) ?? 0) >= severityOf(value))) {
          add(
            `oxlint.rules.${rule}`,
            Array.isArray(value) ? value[0] : value,
            actual === undefined ? "unset" : Array.isArray(actual) ? actual[0] : actual,
            paths.oxlint
          )
        }
      }
    }
  }

  // oxfmt: each option equal
  if (want.oxfmt !== undefined) {
    const oxfmt = readJsonIfExists(join(repo, paths.oxfmt))
    if (oxfmt === undefined) {
      add("oxfmt", "config present", "missing", paths.oxfmt)
    } else {
      for (const [key, value] of Object.entries(want.oxfmt)) {
        if (JSON.stringify(oxfmt[key]) !== JSON.stringify(value)) {
          add(`oxfmt.${key}`, value, oxfmt[key] ?? "unset", paths.oxfmt)
        }
      }
    }
  }

  // tsconfig: compiler options equal (case-insensitive for enum-like strings), Effect diagnostics at their level
  if (want.tsconfig !== undefined || want.effectDiagnostics !== undefined) {
    const tsconfigFile = join(repo, paths.tsconfig)
    const tsconfig = existsSync(tsconfigFile) ? readTsconfig(tsconfigFile) : undefined
    if (tsconfig === undefined) {
      add("tsconfig", "config present", "missing", paths.tsconfig)
    } else {
      const options = tsconfig.compilerOptions ?? {}
      for (const [key, value] of Object.entries(want.tsconfig?.compilerOptions ?? {})) {
        const actual = options[key]
        const same =
          typeof value === "string" && typeof actual === "string"
            ? value.toLowerCase() === actual.toLowerCase()
            : actual === value
        if (!same) add(`tsconfig.compilerOptions.${key}`, value, actual ?? "unset", paths.tsconfig)
      }
      const plugin = (options.plugins ?? []).find((p) => p?.name === EFFECT_PLUGIN)
      for (const [diagnostic, level] of Object.entries(want.effectDiagnostics ?? {})) {
        const actual = plugin?.diagnosticSeverity?.[diagnostic]
        if (actual !== level) {
          add(
            `effectDiagnostics.${diagnostic}`,
            level,
            plugin === undefined ? `${EFFECT_PLUGIN} not configured` : (actual ?? "unset"),
            paths.tsconfig
          )
        }
      }
    }
  }

  // vendored sources: the upstream repository at the version of the package the repository installs
  for (const [name, source] of Object.entries(want.source ?? {})) {
    const dirs = workspaceDirs(repo)
    const { declared, version } = installedVersion(
      repo,
      [{ manifest: pkg, dir: dirname(pkgFile) }, ...workspace.map((manifest, i) => ({ manifest, dir: dirs[i] }))],
      name
    )
    if (!declared) continue
    const manifest = readJsonIfExists(join(repo, source.prefix, source.manifest))
    // A range with no lockfile and no install names no version: only a missing source is provable.
    if (version === undefined ? manifest === undefined : manifest?.version !== version) {
      const tag = source.ref.replace("{version}", version ?? "<the version pnpm install resolves>")
      const found = manifest === undefined ? "missing" : `${name}@${manifest.version ?? "<no version>"}`
      add(`source.${name}`, `${tag} at ${source.prefix}`, found, source.prefix)
    }
  }

  // Claude Code permissions
  if (want.claude?.deny !== undefined) {
    const settings = readJsonIfExists(join(repo, paths.claudeSettings)) ?? {}
    const deny = settings.permissions?.deny ?? []
    for (const entry of want.claude.deny) {
      if (!deny.includes(entry)) add(`claude.deny.${entry}`, "denied", "allowed", paths.claudeSettings)
    }
  }

  // Claude Code marketplace: added under its current name, the standard's plugins enabled from it, nothing left
  // under a retired name
  const marketplace = want.claude?.marketplace
  if (marketplace !== undefined) {
    const settings = readJsonIfExists(join(repo, paths.claudeSettings)) ?? {}
    const known = settings.extraKnownMarketplaces ?? {}
    const enabled = settings.enabledPlugins ?? {}
    const { name } = marketplace
    if (repoOf(known[name]) !== marketplace.repo) {
      add(
        `claude.marketplace.${name}`,
        `github ${marketplace.repo}`,
        repoOf(known[name]) ?? "missing",
        paths.claudeSettings
      )
    }
    for (const plugin of marketplace.plugins ?? []) {
      const key = `${plugin}@${name}`
      if (enabled[key] !== true)
        add(`claude.enabledPlugins.${key}`, true, enabled[key] ?? "unset", paths.claudeSettings)
    }
    const retired = new Set(marketplace.retired ?? [])
    for (const [other, entry] of Object.entries(known)) {
      if (other !== name && repoOf(entry) === marketplace.repo) retired.add(other)
    }
    for (const other of retired) {
      if (other in known) add(`claude.marketplace.${other}`, "removed", "present", paths.claudeSettings)
    }
    for (const key of Object.keys(enabled)) {
      const at = key.lastIndexOf("@")
      if (at > 0 && retired.has(key.slice(at + 1))) {
        add(`claude.enabledPlugins.${key}`, "removed", "present", paths.claudeSettings)
      }
    }
  }

  // Recommended setup: for each entry that applies, its plugins enabled, their marketplaces added, its env set and
  // its MCP servers configured
  const recommended = recommendedFor(repo, standard, declaration)
  if (recommended.length) {
    const settings = readJsonIfExists(join(repo, paths.claudeSettings)) ?? {}
    const mcp = readJsonIfExists(join(repo, MCP)) ?? {}
    const marketplaces = standard.recommended?.marketplaces ?? {}
    for (const { name, setup, signals } of recommended) {
      const why = ` (${signals.join(", ")})`
      const added = new Set()
      for (const key of setup.plugins ?? []) {
        if (settings.enabledPlugins?.[key] !== true) {
          add(
            `recommended.${name}.enabledPlugins.${key}`,
            `true${why}`,
            settings.enabledPlugins?.[key] ?? "unset",
            paths.claudeSettings
          )
        }
        const source = key.slice(key.lastIndexOf("@") + 1)
        // The standard's own marketplace is checked above.
        if (source === marketplace?.name || added.has(source)) continue
        added.add(source)
        const repoName = marketplaces[source]
        const actual = repoOf(settings.extraKnownMarketplaces?.[source])
        if (repoName !== undefined && actual !== repoName) {
          add(
            `recommended.${name}.marketplace.${source}`,
            `github ${repoName}${why}`,
            actual ?? "missing",
            paths.claudeSettings
          )
        }
      }
      for (const [key, value] of Object.entries(setup.env ?? {})) {
        if (settings.env?.[key] !== value) {
          add(`recommended.${name}.env.${key}`, `${value}${why}`, settings.env?.[key] ?? "unset", paths.claudeSettings)
        }
      }
      for (const server of Object.keys(setup.mcpServers ?? {})) {
        if (mcp.mcpServers?.[server] === undefined) {
          add(`recommended.${name}.mcp.${server}`, `configured${why}`, "missing", MCP)
        }
      }
    }
  }

  // Advisories: information, never drift
  for (const { name, advisory, signals } of advisoriesFor(repo, standard, declaration)) {
    findings.push({
      path: `advisory.${name}`,
      expected: advisory.message,
      actual: signals.join(", "),
      file: paths.packageJson,
      info: true
    })
  }

  return sortFindings(findings, declaration)
}

/** The GitHub repository a settings `extraKnownMarketplaces` entry points at. */
const repoOf = (entry) => entry?.source?.repo

const covers = (override, path) => path === override.path || path.startsWith(`${override.path}.`)

/**
 * Splits findings into drift, information and overridden, and lists the overrides that no longer match a
 * difference. An override on an advisory silences it.
 */
const sortFindings = (findings, declaration) => {
  const overrides = declaration.overrides ?? []
  const drift = []
  const info = []
  const overridden = []
  for (const finding of findings) {
    const override = overrides.find((o) => covers(o, finding.path))
    if (override) overridden.push({ ...finding, reason: override.reason, review: override.review })
    else if (finding.info) info.push(finding)
    else drift.push(finding)
  }
  const unused = overrides.filter((o) => !findings.some((f) => covers(o, f.path)))
  const invalid = overrides.filter(
    (o) => typeof o.reason !== "string" || o.reason.trim() === "" || typeof o.path !== "string"
  )
  const today = new Date().toISOString().slice(0, 10)
  const due = overrides.filter((o) => typeof o.review === "string" && o.review <= today)
  return { drift, info, overridden, unused, invalid, due }
}

// ------------------------------------------------------------------------------------------- rendering

/**
 * The config files the standard implies, for /standard:apply to merge into a repository's own. `recommended` is
 * what recommendedFor returned for the repository: their plugins, env and MCP servers join the settings.
 */
export const render = (standard, recommended = []) => {
  const { check, render: seed } = standard
  const effectPlugin =
    check.effectDiagnostics === undefined
      ? []
      : [
          {
            ...seed.effectPlugin,
            name: EFFECT_PLUGIN,
            diagnosticSeverity: { ...check.effectDiagnostics, ...seed.effectDiagnostics }
          }
        ]
  const tsconfig = {
    compilerOptions: {
      ...seed.tsconfig?.compilerOptions,
      ...check.tsconfig?.compilerOptions,
      ...(effectPlugin.length ? { plugins: effectPlugin } : {})
    }
  }
  const oxlint = {
    $schema: "./node_modules/oxlint/configuration_schema.json",
    plugins: check.oxlint?.plugins ?? [],
    categories: check.oxlint?.categories ?? {},
    options: { typeAware: true },
    ignorePatterns: seed.oxlint?.ignorePatterns ?? [],
    rules: { ...check.oxlint?.rules, ...seed.oxlint?.rules },
    overrides: seed.oxlint?.overrides ?? []
  }
  const oxfmt = {
    $schema: "./node_modules/oxfmt/configuration_schema.json",
    ...check.oxfmt,
    ...seed.oxfmt,
    ignorePatterns: seed.oxfmt?.ignorePatterns ?? []
  }
  const marketplace = check.claude?.marketplace
  const claudeSettings = {
    ...(marketplace === undefined
      ? {}
      : {
          extraKnownMarketplaces: {
            [marketplace.name]: { source: { source: "github", repo: marketplace.repo }, autoUpdate: true }
          },
          enabledPlugins: Object.fromEntries(
            (marketplace.plugins ?? []).map((plugin) => [`${plugin}@${marketplace.name}`, true])
          )
        }),
    permissions: { deny: check.claude?.deny ?? [] }
  }
  const marketplaces = standard.recommended?.marketplaces ?? {}
  const env = {}
  const mcpServers = {}
  for (const { setup, optedOut } of recommended) {
    if (optedOut) continue
    for (const key of setup.plugins ?? []) {
      const source = key.slice(key.lastIndexOf("@") + 1)
      claudeSettings.extraKnownMarketplaces ??= {}
      if (marketplaces[source] !== undefined && claudeSettings.extraKnownMarketplaces[source] === undefined) {
        claudeSettings.extraKnownMarketplaces[source] = {
          source: { source: "github", repo: marketplaces[source] },
          autoUpdate: true
        }
      }
      claudeSettings.enabledPlugins = { ...claudeSettings.enabledPlugins, [key]: true }
    }
    Object.assign(env, setup.env)
    Object.assign(mcpServers, setup.mcpServers)
  }
  if (Object.keys(env).length) claudeSettings.env = env
  return structuredClone({
    ".oxlintrc.json": oxlint,
    ".oxfmtrc.json": oxfmt,
    "tsconfig.base.json": tsconfig,
    ".editorconfig": seed.editorconfig,
    ".nvmrc": seed.nvmrc,
    ".claude/settings.json": claudeSettings,
    "turbo.json": seed.turbo,
    "package.json": {
      packageManager: check.runtime?.packageManager,
      scripts: seed.scripts,
      devDependencies: { ...check.devDependencies, ...seed.devDependencies }
    },
    ...(Object.keys(mcpServers).length ? { [MCP]: { mcpServers } } : {})
  })
}

// ----------------------------------------------------------------------------------------------- CLI

const options = (args) => {
  const out = { repo: ".", json: false, strict: false }
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === "--json") out.json = true
    else if (arg === "--strict") out.strict = true
    else if (arg.startsWith("--")) out[arg.slice(2)] = args[++i]
    else out.command ??= arg
  }
  return out
}

const write = (text) => stdout.write(`${text}\n`)
const show = (value) => (typeof value === "string" ? value : JSON.stringify(value))

const readDeclaration = (repo) => {
  const file = join(repo, DECLARATION)
  if (!existsSync(file))
    throw new Error(`${DECLARATION} is missing: this repository has not adopted the standard (/standard:apply)`)
  return readJson(file)
}

const standardFor = (opts, declaration) => {
  if (opts.standard !== undefined) return resolveStandard(opts.standard, declaration.profiles ?? ["base"])
  const lock = join(opts.repo, LOCK)
  if (!existsSync(lock)) throw new Error(`${LOCK} is missing; run /standard:apply, or pass --standard`)
  return readJson(lock)
}

const report = (result, standard, declaration, opts) => {
  if (opts.json) {
    write(JSON.stringify({ standard: standard.version, applied: declaration.standard, ...result }, null, 2))
    return
  }
  write(
    `Standard ${standard.version} (${standard.profiles.join(", ")}); this repository applied ${declaration.standard ?? "none"}.`
  )
  if (result.drift.length === 0) write("No drift.")
  for (const f of result.drift)
    write(`DRIFT     ${f.path}: expected ${show(f.expected)}, found ${show(f.actual)} (${f.file})`)
  for (const f of result.info) write(`INFO      ${f.path}: ${f.expected} (${f.actual})`)
  for (const f of result.overridden)
    write(`override  ${f.path}: ${show(f.actual)}, ${f.reason}${f.review ? ` (review ${f.review})` : ""}`)
  for (const o of result.unused) write(`UNUSED    override ${o.path} matches no difference any more: remove it`)
  for (const o of result.invalid) write(`INVALID   override ${o.path ?? "(no path)"} needs a path and a reason`)
  for (const o of result.due) write(`REVIEW    override ${o.path} was due for review on ${o.review}`)
  if (result.drift.length) {
    write("")
    write(
      "Fix the config, or, when the difference is needed here, record it under `overrides` in .claude/standard.json with a reason (/standard:override)."
    )
  }
}

const main = () => {
  const opts = options(argv.slice(2))
  opts.repo = resolve(opts.repo)
  switch (opts.command) {
    case "check": {
      const declaration = readDeclaration(opts.repo)
      const standard = standardFor(opts, declaration)
      const result = compare(opts.repo, standard, declaration)
      report(result, standard, declaration, opts)
      const failed =
        result.drift.length > 0 ||
        result.invalid.length > 0 ||
        (opts.strict && (result.unused.length > 0 || result.due.length > 0))
      exit(failed ? 1 : 0)
      break
    }
    case "resolve": {
      write(JSON.stringify(resolveStandard(opts.standard, (opts.profiles ?? "base").split(",")), null, 2))
      break
    }
    case "render": {
      const declaration = readDeclaration(opts.repo)
      const standard = standardFor(opts, declaration)
      write(JSON.stringify(render(standard, recommendedFor(opts.repo, standard, declaration)), null, 2))
      break
    }
    case "recommended": {
      const declaration = readDeclaration(opts.repo)
      const standard = standardFor(opts, declaration)
      const applies = recommendedFor(opts.repo, standard, declaration)
      if (applies.length === 0) write("No recommended setup applies to this repository.")
      for (const { name, setup, signals, optedOut } of applies) {
        const parts = [
          ...(setup.plugins ?? []).map((p) => `plugin ${p}`),
          ...Object.entries(setup.env ?? {}).map(([k, v]) => `env ${k}=${v}`),
          ...Object.keys(setup.mcpServers ?? {}).map((s) => `MCP ${s}`)
        ]
        write(`${name}: ${parts.join(", ")} (${signals.join(", ")})${optedOut ? "; opted out by an override" : ""}`)
      }
      break
    }
    case "lock": {
      if (opts.standard === undefined) throw new Error("lock needs --standard <plugin standard/ directory>")
      const declaration = readDeclaration(opts.repo)
      const standard = resolveStandard(opts.standard, declaration.profiles ?? ["base"])
      writeFileSync(join(opts.repo, LOCK), `${JSON.stringify(standard, null, 2)}\n`)
      copyFileSync(fileURLToPath(import.meta.url), join(opts.repo, COPY))
      writeFileSync(
        join(opts.repo, DECLARATION),
        `${JSON.stringify({ ...declaration, standard: standard.version }, null, 2)}\n`
      )
      // Leave the written files as the repository's formatter would, so its format check passes.
      const oxfmt = join(opts.repo, "node_modules/.bin/oxfmt")
      if (existsSync(oxfmt)) {
        execFileSync(oxfmt, ["--write", "--no-error-on-unmatched-pattern", LOCK, COPY, DECLARATION], {
          cwd: opts.repo,
          stdio: "ignore"
        })
      }
      write(
        `Locked standard ${standard.version} (${standard.profiles.join(", ")}) in ${LOCK}; copied the checker to ${COPY}.`
      )
      break
    }
    default:
      write(
        "Usage: standard.mjs check|resolve|render|lock|recommended [--repo DIR] [--standard DIR] [--profiles a,b] [--json] [--strict]"
      )
      exit(2)
  }
}

if (argv[1] !== undefined && resolve(argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main()
  } catch (error) {
    write(`standard: ${error instanceof Error ? error.message : String(error)}`)
    exit(2)
  }
}
