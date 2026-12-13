import type { MetadataRoute } from "next"
import { site } from "@/lib/site.ts"

export const dynamic = "force-static"

/** `/robots.txt`: everything may be read, and the sitemap names every page. */
const robots = (): MetadataRoute.Robots => ({
  rules: { userAgent: "*", allow: "/" },
  sitemap: `${site.publicUrl}/sitemap.xml`
})

export default robots
