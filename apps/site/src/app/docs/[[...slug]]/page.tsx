import { DocsBody, DocsDescription, DocsPage, DocsTitle } from "fumadocs-ui/layouts/docs/page"
import defaultMdxComponents from "fumadocs-ui/mdx"
import type { Metadata } from "next"
import type * as React from "react"
import { notFound } from "next/navigation"
import { Diagram } from "@/components/docs/diagrams.tsx"
import { ExplorePrompt } from "@/components/docs/explore-prompt.tsx"
import { AnchorHeading, type Level } from "@/components/docs/heading.tsx"
import { explorePrompts, markdownTwin } from "@/content/explore.ts"
import { site } from "@/lib/site.ts"
import { pageMarkdownUrl, source } from "@/lib/source.ts"

/** The MDX components for h1 to h6: each links to itself, without Fumadocs' invisible copy button in the Tab order. */
const headings = Object.fromEntries(
  (["h1", "h2", "h3", "h4", "h5", "h6"] as const).map((level: Level) => [
    level,
    (props: React.ComponentProps<"h2">) => <AnchorHeading as={level} {...props} />
  ])
)

interface Props {
  readonly params: Promise<{ readonly slug?: Array<string> }>
}

const Page = async ({ params }: Props) => {
  const { slug } = await params
  const page = source.getPage(slug)
  if (page === undefined) notFound()
  const Body = page.data.body
  const prompts = explorePrompts(page.data.title, markdownTwin(site.publicUrl, page.url))
  return (
    <DocsPage toc={page.data.toc}>
      <DocsTitle>{page.data.title}</DocsTitle>
      <DocsDescription className="mb-0">{page.data.description}</DocsDescription>
      <div className="text-fd-muted-foreground flex gap-4 border-b pb-6 text-sm">
        <a className="hover:text-fd-foreground" href={page.data.source}>
          Source on GitHub
        </a>
        <a className="hover:text-fd-foreground" href={pageMarkdownUrl(page)}>
          Markdown
        </a>
      </div>
      {/* Running text at about 70 characters a line; tables, code and figures keep the column's full width. */}
      <DocsBody className="[&>blockquote]:max-w-[70ch] [&>ol]:max-w-[70ch] [&>p]:max-w-[70ch] [&>ul]:max-w-[70ch]">
        <Body components={{ ...defaultMdxComponents, ...headings, Diagram }} />
        {/* After the page, not above it: the reader meets the content first, as on other docs sites. */}
        <ExplorePrompt prompts={prompts} />
      </DocsBody>
    </DocsPage>
  )
}

export default Page

export const generateStaticParams = () => source.generateParams()

export const generateMetadata = async ({ params }: Props): Promise<Metadata> => {
  const { slug } = await params
  const page = source.getPage(slug)
  if (page === undefined) notFound()
  return {
    title: page.data.title,
    description: page.data.description,
    alternates: { canonical: page.url, types: { "text/markdown": pageMarkdownUrl(page) } }
  }
}
