/**
 * What Vercel does for the docs by rule (vercel.json), as files for Cloudflare. Pure, so the tests can check it;
 * scripts/cloudflare.ts writes the files.
 */
type Redirect = { readonly source: string; readonly destination: string; readonly permanent: boolean }

/**
 * The address of a page's Markdown twin, from the file the build writes it to: `llms.mdx/docs/operations/content.md`
 * is `docs/operations.md`. Undefined for any other file.
 */
export const markdownAddress = (file: string): string | undefined => {
  const page = /^llms\.mdx\/(docs(?:\/.+)?)\/content\.md$/.exec(file)?.[1]
  return page === undefined ? undefined : `${page}.md`
}

/** vercel.json's redirects as Cloudflare's `_redirects`, with the status codes Vercel answers with. */
export const redirectsFile = (redirects: ReadonlyArray<Redirect>): string =>
  redirects.map(({ source, destination, permanent }) => `${source} ${destination} ${permanent ? 308 : 307}\n`).join("")

/**
 * HSTS, which Vercel adds by itself, and Next's hashed files kept for a day; the rest is checked on every request. Not
 * for good: Cloudflare puts the header on a 404 too, and a browser would keep one from the moment of a deployment.
 * The text files name their character set, which Cloudflare leaves out: a browser would guess it and garble a "°".
 * A missing one is still a 404, with the error page under that type. JSON is always UTF-8 and needs no rule.
 */
export const headersFile = `/*
  Strict-Transport-Security: max-age=63072000
/docs-assets/_next/static/*
  Cache-Control: public, max-age=86400
/*.md
  Content-Type: text/markdown; charset=utf-8
/*.txt
  Content-Type: text/plain; charset=utf-8
`
