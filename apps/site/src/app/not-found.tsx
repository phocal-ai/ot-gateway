/**
 * The page for a link that leads nowhere: the site's header (with search) stays, and the way on is the docs or the
 * home page. Next's default was a bare "404" with neither.
 */
import { HomeLayout } from "fumadocs-ui/layouts/home"
import type { Metadata } from "next"
import Link from "next/link"
import { baseOptions } from "@/lib/layout.shared.tsx"

export const metadata: Metadata = { title: "Page not found" }

const NotFound = () => (
  <HomeLayout {...baseOptions()}>
    <div className="mx-auto flex w-full max-w-2xl flex-1 flex-col justify-center px-6 py-24">
      <p className="text-fd-muted-foreground text-sm font-medium">404</p>
      <h1 className="mt-2 text-3xl font-semibold tracking-tight">This page does not exist</h1>
      <p className="text-fd-muted-foreground mt-4">
        The link may be old or mistyped. Search the docs from the bar above, or start from one of these.
      </p>
      <div className="mt-8 flex flex-wrap gap-3">
        <Link
          className="bg-fd-primary text-fd-primary-foreground rounded-md px-4 py-2 text-sm font-medium"
          href="/docs"
        >
          Docs
        </Link>
        {/* The landing page is ot-gateway.com's own app, so a plain link (src/components/provider.tsx). */}
        <a className="hover:bg-fd-accent rounded-md border px-4 py-2 text-sm font-medium" href="/">
          Home page
        </a>
      </div>
    </div>
  </HomeLayout>
)

export default NotFound
