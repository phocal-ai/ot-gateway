/**
 * Lays the static export (`out/`) out for Cloudflare in `dist/` (README.md, "Cloudflare"): the last step of
 * `pnpm build:cloudflare`. Every address of the docs is a file there, so no code runs for a request.
 */
import { cpSync, readdirSync, readFileSync, renameSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { headersFile, markdownAddress, redirectsFile } from "../src/content/cloudflare.ts"

const site = join(dirname(fileURLToPath(import.meta.url)), "..")
const dist = join(site, "dist")

rmSync(dist, { recursive: true, force: true })
cpSync(join(site, "out"), dist, { recursive: true })

// The pages ask for their scripts and styles here (next.config.ts, `assetPrefix`).
mkdirSync(join(dist, "docs-assets"))
renameSync(join(dist, "_next"), join(dist, "docs-assets", "_next"))

const twins = readdirSync(join(dist, "llms.mdx"), { recursive: true, encoding: "utf8" }).flatMap((path) => {
  const file = join("llms.mdx", path)
  const address = markdownAddress(file.split(sep).join("/"))
  return address === undefined ? [] : [{ file, address }]
})
for (const { file, address } of twins) cpSync(join(dist, file), join(dist, address))

const { redirects } = JSON.parse(readFileSync(join(site, "vercel.json"), "utf8"))
writeFileSync(join(dist, "_redirects"), redirectsFile(redirects))
writeFileSync(join(dist, "_headers"), headersFile)
console.log(`cloudflare: dist/ written, ${twins.length} pages as Markdown`)
