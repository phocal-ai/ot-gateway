import type { BaseLayoutProps } from "fumadocs-ui/layouts/shared"
import { site } from "./site.ts"

/** The header of the home page and the 404 page: the docs link sits next to GitHub. */
export const baseOptions = (): BaseLayoutProps => ({
  nav: {
    title: <span className="font-semibold tracking-tight">OT Gateway</span>,
    url: "/"
  },
  githubUrl: site.repository,
  links: [{ text: "Docs", url: "/docs", active: "nested-url" }]
})

/** The docs' sidebar: no "Docs" link above the pages, so it starts with the Quickstart, as other docs sites do. */
export const docsOptions = (): BaseLayoutProps => ({ ...baseOptions(), links: [] })
