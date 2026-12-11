/**
 * The codec fuzzers' shared parts (RULES.md R4.2). Each protocol package keeps its own decoders, seeds and
 * mutations in `test/chaos/Fuzz*.test.ts`; this module adds three things around them:
 *
 * - **The corpus.** `test/corpus/*.hex` in each package: spec examples, captured traffic and every input that once
 *   broke a decoder. `replayCorpus` runs each through the decoders on every test run, so CI replays them on every
 *   pull request.
 * - **The nightly run.** With `FUZZ_SECONDS` set, `fuzzFor` mutates the seeds and the corpus with a fresh seed until
 *   the time is up (`.github/workflows/fuzz.yml`). Without it the test is skipped, so `pnpm test` stays fast.
 * - **Findings.** An input that breaks a decoder is written to `FUZZ_FINDINGS` (a folder), named by its hash, as a
 *   corpus file to check in once the decoder is fixed.
 *
 * A corpus file is hex: whitespace is ignored and `#` starts a comment, which says where the bytes came from.
 */
import { createHash } from "node:crypto"
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

/** A deterministic generator in [0, 1) (mulberry32), so a seed replays the same inputs. */
export const rng = (seed: number): (() => number) => {
  let state = seed | 0
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export const toHex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex")

/** The bytes of a corpus file's text, or an error naming what is wrong with it. */
export const parseHex = (text: string): Uint8Array | string => {
  const digits = text
    .split("\n")
    .map((line) => line.replace(/#.*$/, ""))
    .join("")
    .replace(/\s+/g, "")
  if (!/^([0-9a-fA-F]{2})*$/.test(digits)) return "not an even number of hex digits"
  return Uint8Array.from(Buffer.from(digits, "hex"))
}

export interface CorpusEntry {
  readonly name: string
  readonly bytes: Uint8Array
}

/** Every `*.hex` file in `directory`, in name order. A file that does not parse fails the run by name. */
export const readCorpus = (directory: URL): ReadonlyArray<CorpusEntry> => {
  const path = fileURLToPath(directory)
  const names = readdirSync(path)
    .filter((name) => name.endsWith(".hex"))
    .toSorted()
  return names.map((name) => {
    const bytes = parseHex(readFileSync(join(path, name), "utf8"))
    if (typeof bytes === "string") throw new Error(`corpus file ${name}: ${bytes}`)
    return { name, bytes }
  })
}

/** What a package's fuzz test hands in: how to check one input, and how to make new ones from old ones. */
export interface Target {
  /** The problems one input causes (a throw, a value that is not a Result, a defect), or none. */
  readonly check: (input: Uint8Array) => ReadonlyArray<string>
  /** The test's own seeds; the corpus is added to them. */
  readonly seeds: ReadonlyArray<Uint8Array>
  readonly mutate: (random: () => number, input: Uint8Array) => Uint8Array
  /** The longest random input to try, in bytes. */
  readonly maxRandomLength: number
}

/** The problems of every corpus input, each prefixed with its file name. */
export const replayCorpus = (target: Pick<Target, "check">, corpus: ReadonlyArray<CorpusEntry>) =>
  corpus.flatMap(({ bytes, name }) => target.check(bytes).map((problem) => `${name}: ${problem}`))

/** A whole number of seconds or none, so `FUZZ_SECONDS=20m` fails loudly instead of fuzzing for no time. */
export const parseSeconds = (text: string | undefined): number => {
  if (text === undefined || text === "") return 0
  if (!/^\d+(\.\d+)?$/.test(text)) throw new Error(`FUZZ_SECONDS is a number of seconds, not ${JSON.stringify(text)}`)
  return Number(text)
}

/** The nightly settings, from the environment: zero seconds means no nightly run. */
export const nightly = {
  seconds: parseSeconds(process.env["FUZZ_SECONDS"]),
  seed: process.env["FUZZ_SEED"] === undefined ? Date.now() & 0x7fffffff : Number(process.env["FUZZ_SEED"]),
  findings: process.env["FUZZ_FINDINGS"]
}

/** Enough to fix a bug: one decoder bug can break thousands of distinct inputs in a night. */
export const maxFindings = 20

export interface FuzzReport {
  readonly seed: number
  readonly inputs: number
  /** One line per broken input: its hex and what broke, at most `maxFindings`. */
  readonly problems: ReadonlyArray<string>
  /** The finding files written, if `FUZZ_FINDINGS` is set: at most `maxFindings`. */
  readonly written: ReadonlyArray<string>
}

/**
 * Mutates the seeds and the corpus (and, one time in ten, tries random bytes) until `seconds` pass. Every broken
 * input is kept, deduplicated by its hash, and written to `findings` when that is set.
 */
export const fuzzFor = (
  target: Target,
  corpus: ReadonlyArray<CorpusEntry>,
  options: {
    readonly seconds: number
    readonly seed: number
    readonly findings?: string | undefined
    readonly label: string
  }
): FuzzReport => {
  const random = rng(options.seed)
  const bases = [...target.seeds, ...corpus.map(({ bytes }) => bytes)]
  const deadline = performance.now() + options.seconds * 1000
  const problems: Array<string> = []
  const written: Array<string> = []
  const seen = new Set<string>()
  let inputs = 0
  while (performance.now() < deadline) {
    // A batch between clock reads: one read per input would cost more than most decodes.
    for (let i = 0; i < 256; i++) {
      inputs++
      const base = bases[Math.floor(random() * bases.length)] ?? new Uint8Array()
      const input =
        random() < 0.1
          ? Uint8Array.from({ length: Math.floor(random() * (target.maxRandomLength + 1)) }, () =>
              Math.floor(random() * 256)
            )
          : target.mutate(random, base)
      const found = target.check(input)
      if (found.length === 0) continue
      const hash = createHash("sha256").update(input).digest("hex").slice(0, 16)
      if (seen.has(hash)) continue
      seen.add(hash)
      if (problems.length >= maxFindings) continue
      problems.push(`${toHex(input)}: ${found.join("; ")}`)
      if (options.findings !== undefined) {
        mkdirSync(options.findings, { recursive: true })
        const file = join(options.findings, `${options.label}-${hash}.hex`)
        const header = [
          `# Found by the nightly fuzz run of ${options.label}, seed ${options.seed}.`,
          ...found.slice(0, 3).map((problem) => `# ${problem.replace(/\s+/g, " ").slice(0, 200)}`)
        ]
        writeFileSync(file, `${header.join("\n")}\n${toHex(input)}\n`)
        written.push(file)
      }
    }
  }
  return { seed: options.seed, inputs, problems, written }
}
