/**
 * Long, wide tables in the docs, such as troubleshooting's Codes (some 125 rows, three columns), are cut into one
 * block per row on a phone: as a table they were 800 px wide on a 358 px screen, the last column off-screen for every
 * row. The plugin marks such a table `stacked` and gives each cell its column's name as `data-label`, which
 * `globals.css` shows before the cell below 768 px. A table of four columns or more stacks however short it is: the
 * configuration reference's key tables put Meaning, the column people read, off-screen on a phone. Short three-column
 * tables stay tables and fit. A table of more than eight columns is a sample of a file (a points list) whose shape is
 * the point, so it stays a table and scrolls.
 */
import type { replaceSource } from "fumadocs-core/mdx-plugins/stringifier"

type Node = Parameters<typeof replaceSource>[1]
type Parent = Extract<Node, { children: ReadonlyArray<unknown> }>

/**
 * Stacked from this many body rows with three columns or more, and from four columns at two rows or more up to eight
 * columns. A one-row table, or a short one wider than eight columns, is a sample of a file and keeps its shape.
 */
export const STACK_ROWS = 20
export const STACK_COLUMNS = 3
export const STACK_WIDE_COLUMNS = 4
export const STACK_MAX_COLUMNS = 8

/** Whether a table of this many columns and body rows becomes one block per row on a phone. */
export const stacks = (columns: number, rows: number): boolean =>
  columns >= STACK_COLUMNS &&
  (rows >= STACK_ROWS || (columns >= STACK_WIDE_COLUMNS && columns <= STACK_MAX_COLUMNS && rows >= 2))

const isParent = (node: Node): node is Parent => "children" in node

/** A node's text, as a column's name reads. */
const textOf = (node: Node): string =>
  "value" in node && typeof node.value === "string"
    ? node.value
    : isParent(node)
      ? node.children.map((child) => textOf(child)).join("")
      : ""

/** HTML attributes for the element the node becomes (mdast-util-to-hast's `data.hProperties`). */
const withProperties = (node: Node, properties: Readonly<Record<string, string>>) => {
  node.data = { ...node.data, hProperties: { ...node.data?.hProperties, ...properties } }
}

export const remarkStackTables = () => (tree: Node) => {
  const visit = (node: Node) => {
    if (node.type === "table") {
      const [header, ...rows] = node.children
      const names = header === undefined ? [] : header.children.map((cell) => textOf(cell).trim())
      if (!stacks(names.length, rows.length)) return
      withProperties(node, { className: "stacked" })
      for (const row of rows)
        row.children.forEach((cell, index) => withProperties(cell, { "data-label": names[index] ?? "" }))
    } else if (isParent(node)) for (const child of node.children) visit(child)
  }
  visit(tree)
}
