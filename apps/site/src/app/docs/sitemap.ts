import type { MetadataRoute } from "next"
import { sitemapUrls } from "@/content/sitemap.ts"
import { site } from "@/lib/site.ts"

// A static export prerenders a metadata route only when it says it is static.
export const dynamic = "force-static"

/** `/docs/sitemap.xml`, at the public address also in a local or preview build, as the docs' Markdown links are. */
const sitemap = (): MetadataRoute.Sitemap => sitemapUrls(site.publicUrl).map((url) => ({ url }))

export default sitemap
