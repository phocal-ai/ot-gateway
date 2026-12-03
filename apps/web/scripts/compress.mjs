/**
 * After `next build`: a Brotli (`.br`) and a gzip (`.gz`) copy beside every script and stylesheet in
 * `out/_next/static`, which the gateway sends to a browser that takes them (apps/gateway/src/WebAssets.ts), so it
 * compresses nothing on a Pi while it runs. Files under 1 KB stay as they are: compressed, they barely shrink.
 */
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { brotliCompressSync, constants, gzipSync } from "node:zlib"

const root = fileURLToPath(new URL("../out/_next/static", import.meta.url))
const MIN_BYTES = 1024
const compressible = /\.(js|css|svg|json|map)$/

const files = (dir) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? files(join(dir, entry.name)) : [join(dir, entry.name)]
  )

let before = 0
let after = 0
for (const file of files(root)) {
  if (!compressible.test(file) || statSync(file).size < MIN_BYTES) continue
  const bytes = readFileSync(file)
  const br = brotliCompressSync(bytes, {
    params: { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_SIZE_HINT]: bytes.length }
  })
  writeFileSync(`${file}.br`, br)
  writeFileSync(`${file}.gz`, gzipSync(bytes, { level: 9 }))
  before += bytes.length
  after += br.length
}
console.log(
  `compressed out/_next/static: ${Math.round(before / 1024)} KB to ${Math.round(after / 1024)} KB with Brotli`
)
