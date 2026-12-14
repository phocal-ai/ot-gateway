import type { replaceSource } from "fumadocs-core/mdx-plugins/stringifier"
import { describe, expect, it } from "vitest"
import { remarkStackTables, STACK_COLUMNS, STACK_ROWS } from "../src/content/tables.ts"

type Node = Parameters<typeof replaceSource>[1]
type Table = Extract<Node, { type: "table" }>
type Row = Extract<Node, { type: "tableRow" }>

const row = (texts: ReadonlyArray<string>): Row => ({
  type: "tableRow",
  children: texts.map((text) => ({ type: "tableCell", children: [{ type: "text", value: text }] }))
})
const table = (columns: number, rows: number): Table => ({
  type: "table",
  children: [
    row(Array.from({ length: columns }, (_, index) => `Column ${index + 1}`)),
    ...Array.from({ length: rows }, (_, index) => row(Array.from({ length: columns }, () => `cell ${index}`)))
  ]
})
const run = (node: Table) => {
  remarkStackTables()({ type: "root", children: [node] })
  return node
}

describe("remarkStackTables", () => {
  it("marks a long, wide table to stack on a phone, each cell with its column's name", () => {
    const stacked = run(table(STACK_COLUMNS, STACK_ROWS))
    expect(stacked.data?.hProperties).toEqual({ className: "stacked" })
    expect(stacked.children[1]?.children.map((cell) => cell.data?.hProperties)).toEqual([
      { "data-label": "Column 1" },
      { "data-label": "Column 2" },
      { "data-label": "Column 3" }
    ])
  })

  it("leaves short or narrow tables as tables", () => {
    expect(run(table(STACK_COLUMNS, STACK_ROWS - 1)).data).toBeUndefined()
    expect(run(table(STACK_COLUMNS - 1, STACK_ROWS)).data).toBeUndefined()
  })
})
