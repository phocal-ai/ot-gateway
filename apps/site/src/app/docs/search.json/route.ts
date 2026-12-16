import { createFromSource } from "fumadocs-core/search/server"
import { source } from "@/lib/source.ts"

// Written once at build time; the search dialog downloads it and searches in the browser. Under /docs, so
// ot-gateway.com's rewrite of /docs/** brings it along, and its own landing page searches the same index.
export const dynamic = "force-static"

export const { staticGET: GET } = createFromSource(source)
