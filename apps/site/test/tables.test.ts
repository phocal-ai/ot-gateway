import type { replaceSource } from "fumadocs-core/mdx-plugins/stringifier"
import { describe, expect, it } from "vitest"
import {
  remarkStackTables,
  STACK_COLUMNS,
  STACK_MAX_COLUMNS,
  STACK_ROWS,
  STACK_WIDE_COLUMNS
} from "../src/content/tables.ts"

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

  it("leaves short three-column tables and narrow tables as tables", () => {
    expect(run(table(STACK_COLUMNS, STACK_ROWS - 1)).data).toBeUndefined()
    expect(run(table(STACK_COLUMNS - 1, STACK_ROWS)).data).toBeUndefined()
  })

  it("stacks a table of four columns or more however short it is", () => {
    expect(run(table(STACK_WIDE_COLUMNS, 2)).data?.hProperties).toEqual({ className: "stacked" })
  })

  it("leaves a sample of a file as a table: one row, or many columns and few rows", () => {
    expect(run(table(STACK_MAX_COLUMNS + 1, 3)).data).toBeUndefined()
    expect(run(table(6, 1)).data).toBeUndefined()
  })

  it("stacks a long table however many columns it has", () => {
    expect(run(table(STACK_MAX_COLUMNS + 1, STACK_ROWS)).data?.hProperties).toEqual({ className: "stacked" })
  })
})
