import { readFileSync } from "node:fs"
import { expect, it } from "vitest"
import { headersFile, markdownAddress, redirectsFile } from "../src/content/cloudflare.ts"

it("puts a page's Markdown at the page's address plus .md", () => {
  expect(markdownAddress("llms.mdx/docs/content.md")).toBe("docs.md")
  expect(markdownAddress("llms.mdx/docs/operations/content.md")).toBe("docs/operations.md")
  expect(markdownAddress("llms.mdx/docs/operations")).toBeUndefined()
})

it("keeps vercel.json's redirects, each of a kind that _redirects can say", () => {
  const { redirects } = JSON.parse(readFileSync(new URL("../vercel.json", import.meta.url), "utf8"))
  const lines = redirectsFile(redirects).trimEnd().split("\n")
  expect(lines).toContain("/ https://ot-gateway.com/ 307")
  expect(lines).toContain("/docs/inputs /docs/first-building 308")
  // A pattern (`:path*`, a group) is written differently there: translate it in redirectsFile first.
  for (const line of lines) expect(line).toMatch(/^\/[\w/.-]* [\w/.:-]+ 30[78]$/)
})

it("knows every rewrite of vercel.json, so that a new one is not forgotten on Cloudflare", () => {
  const { rewrites } = JSON.parse(readFileSync(new URL("../vercel.json", import.meta.url), "utf8"))
  expect(rewrites.map(({ source }: { readonly source: string }) => source)).toEqual([
    "/docs-assets/_next/:path*",
    "/docs.md",
    "/docs/:slug*.md",
    // Only at ot-gateway.vercel.app: ot-gateway.com never had it.
    "/api/search"
  ])
})

it("names the character set of every kind of text file the docs serve", () => {
  for (const [ending, type] of [
    ["md", "text/markdown"],
    ["txt", "text/plain"],
    ["json", "application/json"]
  ])
    expect(headersFile).toContain(`/*.${ending}\n  Content-Type: ${type}; charset=utf-8\n`)
})
