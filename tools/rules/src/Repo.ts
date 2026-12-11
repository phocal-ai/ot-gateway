/**
 * What a check sees of the repository: the files git knows (tracked, and new ones not ignored) and their text.
 * The checks are pure functions over a `Repo`, so the tests hand them a few files in memory.
 */
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { Schema } from "effect"

export interface Repo {
  /** Paths relative to the repository root, with `/`. */
  readonly files: ReadonlyArray<string>
  /** The file's text, or undefined when it is not in `files` or is gone from disk. */
  readonly read: (path: string) => string | undefined
}

/** One rule broken in one place. */
export interface Violation {
  /** The rule's ID in RULES.md, such as `R3.1`. */
  readonly rule: string
  readonly file: string
  /** 1-based, when the violation is on one line. */
  readonly line?: number
  readonly message: string
}

export const memoryRepo = (files: Readonly<Record<string, string>>): Repo => ({
  files: Object.keys(files).toSorted(),
  read: (path) => files[path]
})

export const diskRepo = (root: string): Repo => {
  const listed = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024
  })
  const files = [...new Set(listed.split("\0").filter((path) => path.length > 0))].toSorted()
  const known = new Set(files)
  return {
    files,
    read: (path) => {
      if (!known.has(path)) return undefined
      try {
        return readFileSync(join(root, path), "utf8")
      } catch (error) {
        // Listed by git but deleted in the working tree: nothing to check. Anything else stops the run.
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined
        throw error
      }
    }
  }
}

/** Each line of a file with its 1-based number. */
export const lines = (text: string): ReadonlyArray<readonly [number, string]> =>
  text.split("\n").map((line, index) => [index + 1, line] as const)

/** True for a line that is only a comment (`//`, ` *`, `/*`): code that is not code. */
export const isCommentLine = (line: string): boolean => /^\s*(\/\/|\/\*|\*)/.test(line)

/** The module specifiers a TypeScript file imports or re-exports, with their lines. */
export const importsOf = (text: string): ReadonlyArray<{ readonly line: number; readonly specifier: string }> => {
  const found: Array<{ line: number; specifier: string }> = []
  const pattern = /(?:(?:^|[\s}*])from\s*|\bimport\s*\(\s*|^\s*import\s+)"([^"]+)"/g
  let inBlockComment = false
  for (const [number, line] of lines(text)) {
    if (inBlockComment) {
      if (line.includes("*/")) inBlockComment = false
      continue
    }
    if (/^\s*\/\*/.test(line) && !line.includes("*/")) {
      inBlockComment = true
      continue
    }
    if (isCommentLine(line)) continue
    for (const match of line.matchAll(pattern)) {
      const specifier = match[1]
      if (specifier !== undefined) found.push({ line: number, specifier })
    }
  }
  return found
}

export const isTypeScript = (path: string): boolean => /\.(ts|tsx|mts|cts)$/.test(path) && !path.endsWith(".d.ts")

/** A test file or a test helper: anything under a `test/` folder, or named `*.test.ts`. */
export const isTestPath = (path: string): boolean => /(^|\/)test\//.test(path) || /\.test\.tsx?$/.test(path)

/** Never checked: reference subtrees, generated pages, the bundle, the lockfile, and the checks' own fixtures. */
export const isExcluded = (path: string): boolean =>
  path.startsWith("repos/") ||
  path.startsWith("tools/rules/test/") ||
  path.startsWith("apps/site/content/") ||
  path === "apps/gateway/src/main.mjs" ||
  path === "pnpm-lock.yaml"

const StringRecord = Schema.Record(Schema.String, Schema.String)

/** The parts of a workspace package.json the checks read. */
export const decodeManifest = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      name: Schema.optionalKey(Schema.String),
      // `{ ".": "./src/index.ts" }`, or conditions per entry: only the entries' names are read.
      exports: Schema.optionalKey(Schema.Union([Schema.String, Schema.Record(Schema.String, Schema.Unknown)])),
      dependencies: Schema.optionalKey(StringRecord),
      devDependencies: Schema.optionalKey(StringRecord)
    })
  )
)

export type Manifest = ReturnType<typeof decodeManifest>
