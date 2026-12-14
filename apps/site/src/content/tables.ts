/**
 * Long, wide tables in the docs, such as troubleshooting's Codes (some 125 rows, three columns), are cut into one
 * block per row on a phone: as a table they were 800 px wide on a 358 px screen, the last column off-screen for every
 * row. The plugin marks such a table `stacked` and gives each cell its column's name as `data-label`, which
 * `globals.css` shows before the cell below 768 px. Short tables stay tables: they scroll sideways, if at all, briefly.
 */
import type { replaceSource } from "fumadocs-core/mdx-plugins/stringifier"

type Node = Parameters<typeof replaceSource>[1]
type Parent = Extract<Node, { children: ReadonlyArray<unknown> }>

/** Stacked from this many body rows and columns. */
export const STACK_ROWS = 20
export const STACK_COLUMNS = 3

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
      if (rows.length < STACK_ROWS || names.length < STACK_COLUMNS) return
      withProperties(node, { className: "stacked" })
      for (const row of rows)
        row.children.forEach((cell, index) => withProperties(cell, { "data-label": names[index] ?? "" }))
    } else if (isParent(node)) for (const child of node.children) visit(child)
  }
  visit(tree)
}
