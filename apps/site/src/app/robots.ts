import type { MetadataRoute } from "next"
import { site } from "@/lib/site.ts"

export const dynamic = "force-static"

/** `/robots.txt` of the docs project's own address: everything may be read, and the sitemap names every docs page. */
const robots = (): MetadataRoute.Robots => ({
  rules: { userAgent: "*", allow: "/" },
  sitemap: `${site.publicUrl}/docs/sitemap.xml`
})

export default robots
