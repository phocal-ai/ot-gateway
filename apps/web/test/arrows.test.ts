/**
 * DESIGN.md, Interaction: no arrow typed into link text. A link to another page is its words alone, and a row or card
 * that opens a panel ends in the Chevron. The one "→" left is the history's switch list, where it reads as "became".
 */
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"

const src = join(import.meta.dirname, "..", "src")
/** The one arrow that stays, by file: the history's switch list ("14:02 → on"). */
const allowed = new Set(['components/history-chart.tsx <span aria-hidden="true">→</span>'])
/** A line's code without its comments: `//` to the end, and `/* … *\/` or `{/* … *\/}` on the line. */
const code = (line: string) =>
  line
    .replace(/\{?\/\*.*?\*\/\}?/g, "")
    .replace(/(^|\s)\/\/.*$/, "")
    .trim()

const sources = (dir: string): ReadonlyArray<string> =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? sources(join(dir, entry.name))
      : entry.name.endsWith(".tsx") || entry.name.endsWith(".ts")
        ? [join(dir, entry.name)]
        : []
  )

describe("link arrows", () => {
  it("leaves no typed arrow in the status page's markup", () => {
    const found = sources(src).flatMap((file) =>
      readFileSync(file, "utf8")
        .split("\n")
        .map((line, index) => ({ file, line: index + 1, text: code(line) }))
        .filter(({ text }) => text.includes("→") && !text.startsWith("*"))
        .filter((hit) => !allowed.has(`${hit.file.slice(src.length + 1)} ${hit.text}`))
        .map((hit) => `${hit.file.slice(src.length + 1)}:${hit.line} ${hit.text}`)
    )
    expect(found).toEqual([])
  })
})
