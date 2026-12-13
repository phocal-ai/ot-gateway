/**
 * R9.7 and R9.8: every TLA+ model in `test/tla` is tied to the code it describes, so the two cannot drift apart
 * unnoticed.
 *
 * The code a model describes sits between anchor comments, `// tla:<model> begin` and `// tla:<model> end` (a note
 * may follow on the same line; anchor lines themselves are not hashed, and regions of two models may overlap). `test/tla/models.json` maps each model to its folder, its spec, the files with its
 * anchors and a SHA-256 of their anchored lines (trimmed, blank ones dropped), and its rules: each invariant in one
 * plain sentence, with the tests or simulation checks that hold the real code to the same rule.
 *
 * The check fails when:
 * - a folder under `test/tla/` has no map entry, no README row or no planted bug (`*-mutation-*.cfg`); a config
 *   has no verdict in `check.sh`, or a verdict names a config that is gone; a mapped rule is broken by no planted
 *   bug (a known gap, `*-gap-*.cfg`, does not count), is not defined in the spec, or the passing config checks a rule the map does not name (R9.7);
 * - an anchor is unpaired, malformed or names no mapped model; a mapped file lost its anchors, or a file has anchors
 *   its model does not list; the anchored lines changed since their hash was written; a `checkedInCode` path is gone;
 *   `.claude/rules/tla.md` does not list exactly the mapped files (R9.8);
 * - the tables in `docs/verification.md` are not the ones the map makes (R10.3).
 *
 * `pnpm rules --write` writes the hashes and the tables (`writeTlaModels`), once the model has been read again.
 */
import { createHash } from "node:crypto"
import { Schema } from "effect"
import { isExcluded, lines, type Repo, type Violation } from "../Repo.ts"

export const modelsFile = "test/tla/models.json"
export const checkScript = "test/tla/check.sh"
export const modelsReadme = "test/tla/README.md"
export const docsPage = "docs/verification.md"
export const claudeRule = ".claude/rules/tla.md"

/** The model's rule that `CHECK_DEADLOCK` checks, and that a planted bug with the verdict `deadlock` breaks. */
export const deadlockRule = "NoDeadlock"
/** The type invariant every model has: a check on the model itself, not a rule of the design. */
const typeInvariant = "TypeOK"

const Invariant = Schema.Struct({
  name: Schema.String,
  rule: Schema.String,
  checkedInCode: Schema.Array(Schema.String),
  /** Why nothing checks the rule on the real code, when `checkedInCode` is empty. */
  notCheckedInCode: Schema.optionalKey(Schema.String)
})

const Source = Schema.Struct({ file: Schema.String, sourcesHash: Schema.String })

const Model = Schema.Struct({
  name: Schema.String,
  folder: Schema.String,
  spec: Schema.String,
  /** What holds, in one sentence: the docs page's row. */
  guarantee: Schema.String,
  sources: Schema.Array(Source),
  invariants: Schema.Array(Invariant)
})
export type Model = typeof Model.Type

const decodeModels = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ models: Schema.Array(Model) })))

export const readModels = (repo: Repo): ReadonlyArray<Model> => {
  const text = repo.read(modelsFile)
  return text === undefined ? [] : decodeModels(text).models
}

// ---------------------------------------------------------------------------
// Anchors

const anchorLike = /^\s*\/\/\s*tla:/
const anchorLine = /^\s*\/\/\s*tla:([a-z0-9][a-z0-9-]*)\s+(begin|end)(?:\s.*)?$/

/** Files that may hold anchors: source code, never Markdown, where an example in a code block is not an anchor. */
const isCode = (path: string): boolean => /\.(ts|tsx|mts|cts|js|mjs)$/.test(path) && !isExcluded(path)

export interface Region {
  readonly model: string
  /** 1-based lines of the `begin` and `end` comments. */
  readonly begin: number
  readonly end: number
  /** The lines between them, trimmed, blank ones dropped. */
  readonly body: ReadonlyArray<string>
}

/** The anchored regions of a file, and the anchor comments that are malformed or unpaired. */
export const regionsOf = (
  text: string
): { readonly regions: ReadonlyArray<Region>; readonly problems: ReadonlyArray<readonly [number, string]> } => {
  const regions: Array<Region> = []
  const problems: Array<readonly [number, string]> = []
  const open = new Map<string, { begin: number; body: Array<string> }>()
  for (const [number, line] of lines(text)) {
    const match = anchorLine.exec(line)
    if (match === null) {
      if (anchorLike.test(line)) problems.push([number, "a malformed anchor: write // tla:<model> begin or end"])
      const trimmed = line.trim()
      if (trimmed !== "") for (const region of open.values()) region.body.push(trimmed)
      continue
    }
    const [, model = "", kind] = match
    const started = open.get(model)
    if (kind === "begin") {
      if (started !== undefined) problems.push([number, `tla:${model} begins again before it ended`])
      else open.set(model, { begin: number, body: [] })
    } else if (started === undefined) {
      problems.push([number, `tla:${model} ends without a begin`])
    } else {
      open.delete(model)
      regions.push({ model, begin: started.begin, end: number, body: started.body })
    }
  }
  for (const [model, region] of open) problems.push([region.begin, `tla:${model} begins and never ends`])
  return { regions: regions.toSorted((a, b) => a.begin - b.begin), problems }
}

/** SHA-256 over a model's regions in one file, in order. */
export const hashRegions = (regions: ReadonlyArray<Region>): string =>
  createHash("sha256")
    .update(regions.map((region) => region.body.join("\n")).join("\n\u0000\n"))
    .digest("hex")

const anchoredFiles = (repo: Repo): Map<string, ReturnType<typeof regionsOf>> => {
  const found = new Map<string, ReturnType<typeof regionsOf>>()
  for (const file of repo.files) {
    if (!isCode(file)) continue
    const text = repo.read(file)
    if (text === undefined || !text.includes("tla:")) continue
    const parsed = regionsOf(text)
    if (parsed.regions.length > 0 || parsed.problems.length > 0) found.set(file, parsed)
  }
  return found
}

// ---------------------------------------------------------------------------
// check.sh and the configs

export interface Verdict {
  readonly folder: string
  readonly spec: string
  readonly config: string
  /** `-` for a config that passes, `deadlock`, or the invariant a planted bug breaks. */
  readonly expect: string
}

/** The verdict lines of `check.sh`: the block between `verdicts='` and the closing quote. */
export const verdictsOf = (script: string): ReadonlyArray<Verdict> => {
  const block = /^verdicts='\n([^']*)'/m.exec(script)?.[1] ?? ""
  return block.split("\n").flatMap((line) => {
    const [folder, spec, config, expect] = line.trim().split(/\s+/)
    return folder === undefined || folder === "" || spec === undefined || config === undefined || expect === undefined
      ? []
      : [{ folder, spec, config, expect }]
  })
}

const cfgKeywords = new Set([
  "SPECIFICATION",
  "INIT",
  "NEXT",
  "CONSTANT",
  "CONSTANTS",
  "INVARIANT",
  "INVARIANTS",
  "PROPERTY",
  "PROPERTIES",
  "CHECK_DEADLOCK",
  "SYMMETRY",
  "VIEW",
  "CONSTRAINT",
  "CONSTRAINTS",
  "ACTION_CONSTRAINT",
  "ACTION_CONSTRAINTS",
  "ALIAS",
  "POSTCONDITION"
])

/** What a TLC config checks: its invariants, and whether it checks for deadlock (TLC's default). */
export const configChecks = (
  cfg: string
): { readonly invariants: ReadonlyArray<string>; readonly deadlock: boolean } => {
  const tokens = cfg
    .replace(/\(\*[\s\S]*?\*\)/g, " ")
    .split("\n")
    .map((line) => line.replace(/\\\*.*$/, ""))
    .join(" ")
    .split(/\s+/)
    .filter((token) => token !== "")
  const invariants: Array<string> = []
  let section = ""
  let deadlock = true
  for (const token of tokens) {
    if (cfgKeywords.has(token)) {
      section = token
      continue
    }
    if (section === "INVARIANT" || section === "INVARIANTS") invariants.push(token)
    if (section === "CHECK_DEADLOCK") deadlock = token !== "FALSE"
  }
  return { invariants, deadlock }
}

/** The names a TLA+ module defines at the start of a line (`Name ==`, `Name(x) ==`). */
const definitionsOf = (spec: string): Set<string> =>
  new Set([...spec.matchAll(/^([A-Za-z_][A-Za-z0-9_]*)\s*(?:\([^)]*\))?\s*==/gm)].flatMap((match) => match[1] ?? []))

// ---------------------------------------------------------------------------
// The docs page's tables

const code = (text: string): string => `\`${text}\``

const escapeCell = (text: string): string => text.replaceAll("|", "\\|")

/** A Markdown table padded as oxfmt pads it, so a written table passes `pnpm format:check`. */
const table = (header: ReadonlyArray<string>, rows: ReadonlyArray<ReadonlyArray<string>>): string => {
  const all = [header, ...rows].map((row) => row.map(escapeCell))
  const widths = header.map((_, column) => Math.max(3, ...all.map((row) => (row[column] ?? "").length)))
  const line = (row: ReadonlyArray<string>) =>
    `| ${row.map((cell, column) => cell.padEnd(widths[column] ?? 0)).join(" | ")} |`
  const [head = [], ...body] = all
  return [line(head), `| ${widths.map((width) => "-".repeat(width)).join(" | ")} |`, ...body.map(line)].join("\n")
}

const specLink = (model: Model): string => `[${code(model.name)}](../${model.folder}/${model.spec})`

/** The tables of `docs/verification.md`, by the heading of the section each opens. */
export const docsTables = (models: ReadonlyArray<Model>): ReadonlyArray<readonly [string, string]> => [
  [
    "## The models",
    table(
      ["Model", "What holds", "The code it describes"],
      models.map((model) => [
        specLink(model),
        model.guarantee,
        model.sources.map((source) => code(source.file)).join(", ")
      ])
    )
  ],
  [
    "## The rules",
    table(
      ["Model", "Rule", "In plain words", "Also checked on the code"],
      models.flatMap((model) =>
        model.invariants.map((invariant) => [
          code(model.name),
          code(invariant.name),
          invariant.rule,
          invariant.checkedInCode.length > 0
            ? invariant.checkedInCode.map(code).join(", ")
            : (invariant.notCheckedInCode ?? "")
        ])
      )
    )
  ]
]

/** The first table after `heading`, as the range of lines it covers (0-based, end exclusive). */
const tableAfter = (pageLines: ReadonlyArray<string>, heading: string): readonly [number, number] | undefined => {
  const at = pageLines.indexOf(heading)
  if (at < 0) return undefined
  let start = at + 1
  while (start < pageLines.length && !(pageLines[start] ?? "").startsWith("|")) {
    if ((pageLines[start] ?? "").startsWith("## ")) return undefined
    start += 1
  }
  if (start >= pageLines.length) return undefined
  let end = start
  while (end < pageLines.length && (pageLines[end] ?? "").startsWith("|")) end += 1
  return [start, end]
}

/** Cells without padding, so a table oxfmt re-padded still matches. */
const cells = (tableLines: ReadonlyArray<string>): string =>
  tableLines
    .map((line) =>
      line
        .split(/(?<!\\)\|/)
        .map((cell) => (/^\s*-+\s*$/.test(cell) ? "-" : cell.trim()))
        .join("|")
    )
    .join("\n")

// ---------------------------------------------------------------------------
// The check

const R97 = "R9.7"
const R98 = "R9.8"
const docsRule = "R10.3"

const writeHint = (model: Model) =>
  `read ${model.folder}/${model.spec}; if the behaviour it describes changed, change the model and run test/tla/check.sh, then pnpm rules --write`

/** The paths in `.claude/rules/tla.md`'s frontmatter. */
const rulePaths = (text: string): ReadonlyArray<string> => {
  const frontmatter = /^---\n([\s\S]*?)\n---/.exec(text)?.[1] ?? ""
  return [...frontmatter.matchAll(/^\s+-\s+"?([^"\n]+?)"?\s*$/gm)].flatMap((match) => match[1] ?? [])
}

export const tlaModels = (repo: Repo): ReadonlyArray<Violation> => {
  const violations: Array<Violation> = []
  const fail = (rule: string, file: string, message: string, line?: number) =>
    violations.push(line === undefined ? { rule, file, message } : { rule, file, line, message })

  const models = readModels(repo)
  const byName = new Map(models.map((model) => [model.name, model]))
  const byFolder = new Map(models.map((model) => [model.folder, model]))
  const verdicts = verdictsOf(repo.read(checkScript) ?? "")
  const readme = repo.read(modelsReadme) ?? ""

  // Folders and configs (R9.7).
  const folders = new Set(repo.files.flatMap((file) => /^(test\/tla\/[^/]+)\/[^/]+$/.exec(file)?.[1] ?? []))
  for (const folder of folders) {
    const name = folder.slice("test/tla/".length)
    const configs = repo.files.filter((file) => file.startsWith(`${folder}/`) && file.endsWith(".cfg"))
    if (!byFolder.has(folder)) fail(R97, folder, `a model with no entry in ${modelsFile}`)
    if (!readme.split("\n").some((line) => line.startsWith(`| ${code(`${name}/`)}`))) {
      fail(R97, folder, `a model with no row in ${modelsReadme}'s table`)
    }
    if (!configs.some((file) => /-mutation-[^/]*\.cfg$/.test(file))) {
      fail(R97, folder, "a model with no planted bug: add a *-mutation-*.cfg that the checker must catch")
    }
    for (const file of configs) {
      const config = file.slice(folder.length + 1, -".cfg".length)
      if (!verdicts.some((verdict) => verdict.folder === name && verdict.config === config)) {
        fail(R97, file, `a config with no verdict line in ${checkScript}`)
      }
    }
  }
  for (const verdict of verdicts) {
    const folder = `test/tla/${verdict.folder}`
    if (repo.read(`${folder}/${verdict.config}.cfg`) === undefined) {
      fail(R97, checkScript, `a verdict for ${folder}/${verdict.config}.cfg, which does not exist`)
    }
    if (repo.read(`${folder}/${verdict.spec}.tla`) === undefined) {
      fail(R97, checkScript, `a verdict for ${folder}/${verdict.spec}.tla, which does not exist`)
    }
  }

  // Each model's map entry: spec, rules, planted bugs (R9.7), and what checks the rules on the code (R9.8).
  for (const model of models) {
    const spec = repo.read(`${model.folder}/${model.spec}`)
    if (spec === undefined) {
      fail(R97, modelsFile, `${model.name}: ${model.folder}/${model.spec} does not exist`)
      continue
    }
    const defined = definitionsOf(spec)
    const name = model.folder.slice("test/tla/".length)
    const mine = verdicts.filter((verdict) => verdict.folder === name)
    // Only a planted bug shows the model can see a rule break; a known gap (*-gap-*.cfg) does not count.
    const broken = new Set(
      mine
        .filter((verdict) => /-mutation-/.test(verdict.config))
        .map((verdict) => (verdict.expect === "deadlock" ? deadlockRule : verdict.expect))
    )
    const mapped = new Set(model.invariants.map((invariant) => invariant.name))
    for (const invariant of model.invariants) {
      if (invariant.name !== deadlockRule && !defined.has(invariant.name)) {
        fail(R97, modelsFile, `${model.name}: ${invariant.name} is not defined in ${model.spec}`)
      }
      if (!broken.has(invariant.name)) {
        fail(R97, modelsFile, `${model.name}: no planted bug breaks ${invariant.name}; add a *-mutation-*.cfg for it`)
      }
      for (const path of invariant.checkedInCode) {
        if (repo.read(path) === undefined) {
          fail(R98, modelsFile, `${model.name}: ${invariant.name} names ${path}, which does not exist`)
        }
      }
      if (invariant.checkedInCode.length === 0 && (invariant.notCheckedInCode ?? "").trim() === "") {
        fail(R98, modelsFile, `${model.name}: ${invariant.name} names no check on the code and no reason why`)
      }
    }
    for (const verdict of mine) {
      if (verdict.expect !== "-") {
        const rule = verdict.expect === "deadlock" ? deadlockRule : verdict.expect
        if (!mapped.has(rule))
          fail(R97, checkScript, `${verdict.config} breaks ${rule}, which ${modelsFile} does not name`)
        continue
      }
      const checks = configChecks(repo.read(`${model.folder}/${verdict.config}.cfg`) ?? "")
      for (const invariant of checks.invariants) {
        if (invariant !== typeInvariant && !mapped.has(invariant)) {
          fail(R97, `${model.folder}/${verdict.config}.cfg`, `checks ${invariant}, which ${modelsFile} does not name`)
        }
      }
      for (const rule of mapped) {
        const checked = rule === deadlockRule ? checks.deadlock : checks.invariants.includes(rule)
        if (!checked) fail(R97, `${model.folder}/${verdict.config}.cfg`, `passes without checking ${rule}`)
      }
    }
  }

  // Anchors and hashes (R9.8).
  const anchored = anchoredFiles(repo)
  for (const [file, { problems, regions }] of anchored) {
    for (const [line, message] of problems) fail(R98, file, message, line)
    for (const region of regions) {
      const model = byName.get(region.model)
      if (model === undefined) fail(R98, file, `tla:${region.model} names no model in ${modelsFile}`, region.begin)
      else if (!model.sources.some((source) => source.file === file)) {
        fail(R98, file, `tla:${region.model} anchors code that ${modelsFile} does not list for it`, region.begin)
      }
    }
  }
  for (const model of models) {
    for (const source of model.sources) {
      const regions = anchored.get(source.file)?.regions.filter((region) => region.model === model.name) ?? []
      if (repo.read(source.file) === undefined) {
        fail(R98, modelsFile, `${model.name}: ${source.file} does not exist`)
      } else if (regions.length === 0) {
        fail(
          R98,
          source.file,
          `${modelsFile} lists this file for ${model.name}, but it has no tla:${model.name} anchors`
        )
      } else if (hashRegions(regions) !== source.sourcesHash) {
        const where = regions.map((region) => `${region.begin}-${region.end}`).join(", ")
        fail(R98, source.file, `code the ${model.name} model describes changed (lines ${where}): ${writeHint(model)}`)
      }
    }
  }

  // The rule file Claude Code loads beside the mapped files (R9.8).
  const ruleText = repo.read(claudeRule)
  const mappedFiles = new Set(models.flatMap((model) => model.sources.map((source) => source.file)))
  if (ruleText === undefined) {
    if (mappedFiles.size > 0) fail(R98, claudeRule, "missing: it lists the files the TLA+ models describe")
  } else {
    const listed = new Set(rulePaths(ruleText))
    for (const file of mappedFiles) if (!listed.has(file)) fail(R98, claudeRule, `paths: lacks ${file}`)
    for (const file of listed) if (!mappedFiles.has(file)) fail(R98, claudeRule, `paths: lists ${file}, no model's`)
  }

  // The docs page (R10.3).
  const page = repo.read(docsPage)
  if (page === undefined) {
    if (models.length > 0) fail(docsRule, docsPage, `missing: it describes the models in ${modelsFile}`)
  } else {
    const pageLines = page.split("\n")
    for (const [heading, expected] of docsTables(models)) {
      const range = tableAfter(pageLines, heading)
      if (range === undefined) fail(docsRule, docsPage, `no table under "${heading}"`)
      else if (cells(pageLines.slice(...range)) !== cells(expected.split("\n"))) {
        fail(
          docsRule,
          docsPage,
          `the table under "${heading}" is not the one ${modelsFile} makes: pnpm rules --write`,
          range[0] + 1
        )
      }
    }
  }
  return violations
}

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/**
 * The map's text with one source's hash replaced: the first `"file": "<file>", "sourcesHash": "…"` after the model's
 * `"name"`, so two sources with the same old hash (an empty one, say) never trade places. Undefined when the text
 * is not laid out that way.
 */
const replaceHash = (text: string, model: string, file: string, hash: string): string | undefined => {
  const start = text.search(new RegExp(`"name":\\s*"${escapeRegExp(model)}"`))
  if (start < 0) return undefined
  const entry = new RegExp(`("file":\\s*"${escapeRegExp(file)}",\\s*"sourcesHash":\\s*)"[^"]*"`)
  const rest = text.slice(start)
  if (!entry.test(rest)) return undefined
  return text.slice(0, start) + rest.replace(entry, `$1"${hash}"`)
}

/**
 * The files `pnpm rules --write` changes: the map with the current hash of each source whose anchors are intact, and
 * the docs page with the tables the map makes. Hashes are replaced in the text, so the map keeps its formatting.
 */
export const writeTlaModels = (repo: Repo): ReadonlyArray<readonly [string, string]> => {
  const written: Array<readonly [string, string]> = []
  const mapText = repo.read(modelsFile)
  if (mapText === undefined) return written
  const anchored = anchoredFiles(repo)
  const models = readModels(repo)
  let next = mapText
  let inPlace = true
  const rehashed = models.map((model) => ({
    ...model,
    sources: model.sources.map((source) => {
      const regions = anchored.get(source.file)?.regions.filter((region) => region.model === model.name) ?? []
      if (regions.length === 0) return source
      const hash = hashRegions(regions)
      if (hash === source.sourcesHash) return source
      next = replaceHash(next, model.name, source.file, hash) ?? ((inPlace = false), next)
      return { ...source, sourcesHash: hash }
    })
  }))
  // A map whose entry is not where the text expects it is written whole; oxfmt formats it again.
  if (!inPlace) next = `${JSON.stringify({ ...JSON.parse(mapText), models: rehashed }, null, 2)}\n`
  if (next !== mapText) written.push([modelsFile, next])

  const page = repo.read(docsPage)
  if (page !== undefined) {
    const pageLines = page.split("\n")
    for (const [heading, expected] of docsTables(models)) {
      const range = tableAfter(pageLines, heading)
      if (range !== undefined) pageLines.splice(range[0], range[1] - range[0], ...expected.split("\n"))
    }
    const nextPage = pageLines.join("\n")
    if (nextPage !== page) written.push([docsPage, nextPage])
  }
  return written
}
