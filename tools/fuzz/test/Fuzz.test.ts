import { describe, expect, it } from "@effect/vitest"
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import {
  fuzzFor,
  maxFindings,
  parseHex,
  parseSeconds,
  readCorpus,
  replayCorpus,
  rng,
  type Target
} from "../src/index.ts"

/** A decoder with a planted bug: it breaks on any input that starts with 0xff. */
const planted: Target = {
  check: (input) => (input[0] === 0xff ? ["threw RangeError"] : []),
  seeds: [Uint8Array.of(0x00, 0x01)],
  mutate: (random, input) => Uint8Array.from(input, (byte) => (random() < 0.5 ? Math.floor(random() * 256) : byte)),
  maxRandomLength: 4
}

describe("fuzz", () => {
  it("reads hex with comments and whitespace, and refuses odd digits", () => {
    expect(parseHex("# a comment\n00 0a\nFF # trailing\n")).toEqual(Uint8Array.of(0x00, 0x0a, 0xff))
    expect(parseHex("abc")).toBe("not an even number of hex digits")
  })

  it("replays a corpus folder and names the file that breaks", () => {
    const folder = mkdtempSync(join(tmpdir(), "corpus-"))
    writeFileSync(join(folder, "a.hex"), "# fine\n00 01\n")
    writeFileSync(join(folder, "b.hex"), "# breaks\nff 00\n")
    writeFileSync(join(folder, "notes.md"), "not a corpus file")
    const corpus = readCorpus(pathToFileURL(`${folder}/`))
    expect(corpus.map(({ name }) => name)).toEqual(["a.hex", "b.hex"])
    expect(replayCorpus(planted, corpus)).toEqual(["b.hex: threw RangeError"])
  })

  it("finds the planted bug, writes it as a corpus file, and replays it the same from its seed", () => {
    const findings = mkdtempSync(join(tmpdir(), "findings-"))
    const report = fuzzFor(planted, [], { seconds: 0.2, seed: 7, findings, label: "planted" })
    expect(report.problems.length).toBeGreaterThan(0)
    expect(report.problems.length).toBeLessThanOrEqual(maxFindings)
    const files = readdirSync(findings)
    expect(files.length).toBe(report.written.length)
    const [first] = files
    const bytes = parseHex(readFileSync(join(findings, first ?? ""), "utf8"))
    expect(bytes instanceof Uint8Array && bytes[0]).toBe(0xff)
    // The generator is the replay: the same seed gives the same numbers.
    const a = rng(7)
    const b = rng(7)
    expect([a(), a(), a()]).toEqual([b(), b(), b()])
  })
})

describe("settings", () => {
  it("reads FUZZ_SECONDS strictly", () => {
    expect(parseSeconds(undefined)).toBe(0)
    expect(parseSeconds("1200")).toBe(1200)
    expect(() => parseSeconds("20m")).toThrow("FUZZ_SECONDS")
  })
})
