/**
 * The addresses of the docs pages, for `/docs/sitemap.xml`: every page of `pages`, so a page added there is in the
 * sitemap without a second list. The home page is ot-gateway.com's, in its own sitemap. Pure, so a test can hold it to `pages`.
 */
import { pages } from "./docs.ts"

/** Every docs page's absolute URL on the site at `origin` (no trailing slash), the docs index first. */
export const sitemapUrls = (origin: string): ReadonlyArray<string> =>
  pages.map((page) => (page.slug === "" ? `${origin}/docs` : `${origin}/docs/${page.slug}`))
