import { DocsLayout } from "fumadocs-ui/layouts/docs"
import type * as React from "react"
import { baseOptions } from "@/lib/layout.shared.tsx"
import { source } from "@/lib/source.ts"

/**
 * Fumadocs sizes the "on this page" column (and, on narrow screens, the bar above the page) from the table of
 * contents element itself, which comes after the article in the HTML. On a slow connection the article was laid
 * out wide first and narrowed when the rest of the page arrived. Every docs page has a table of contents, so the
 * layout reserves both from the first byte, with the sizes Fumadocs sets.
 */
const reserveToc = "xl:[--fd-toc-width:268px] max-xl:[--fd-toc-popover-height:--spacing(10)]"

const Layout = ({ children }: { readonly children: React.ReactNode }) => (
  <DocsLayout containerProps={{ className: reserveToc }} tree={source.getPageTree()} {...baseOptions()}>
    {children}
  </DocsLayout>
)

export default Layout
