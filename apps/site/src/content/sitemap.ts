/**
 * The addresses of the site's pages, for `/sitemap.xml`: the home page and every docs page of `pages`, so a page
 * added there is in the sitemap without a second list. Pure, so a test can hold it to `pages`.
 */
import { pages } from "./docs.ts"

/** Every page's absolute URL on the site at `origin` (no trailing slash), the home page first. */
export const sitemapUrls = (origin: string): ReadonlyArray<string> => [
  `${origin}/`,
  ...pages.map((page) => (page.slug === "" ? `${origin}/docs` : `${origin}/docs/${page.slug}`))
]
