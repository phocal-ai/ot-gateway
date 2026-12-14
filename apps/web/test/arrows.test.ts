/**
 * DESIGN.md, Interaction: no arrow typed into link text. A link to another page is its words alone, and a row or card
 * that opens a panel ends in the Chevron. The one "→" left is the history's switch list, where it reads as "became".
 */
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"

const src = join(import.meta.dirname, "..", "src")
const allowed = new Set(['<span aria-hidden="true">→</span>'])

const sources = (dir: string): ReadonlyArray<string> =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? sources(join(dir, entry.name)) : entry.name.endsWith(".tsx") ? [join(dir, entry.name)] : []
  )

describe("link arrows", () => {
  it("leaves no typed arrow in the status page's markup", () => {
    const found = sources(src).flatMap((file) =>
      readFileSync(file, "utf8")
        .split("\n")
        .map((line, index) => ({ file, line: index + 1, text: line.trim() }))
        .filter(({ text }) => text.includes("→") && !text.startsWith("//") && !text.startsWith("*"))
        .filter(({ text }) => !allowed.has(text))
        .map((hit) => `${hit.file.slice(src.length + 1)}:${hit.line} ${hit.text}`)
    )
    expect(found).toEqual([])
  })
})
