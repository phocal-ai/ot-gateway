"use client"
/**
 * A docs heading that links to itself, with a button to copy that link on hover. Fumadocs' own heading puts the
 * button in the Tab order while it is invisible, and its name ("Copy Anchor Link") into the heading's. Here the
 * heading's own link is the way in for a keyboard (and its URL the one to copy), so the button is a
 * shortcut for the mouse and the finger, hidden from the accessibility tree and out of the Tab order.
 */
import { Check, Link as LinkIcon } from "lucide-react"
import type * as React from "react"
import { useCopy } from "@/components/home/copy-command.tsx"

export type Level = "h1" | "h2" | "h3" | "h4" | "h5" | "h6"

export const AnchorHeading = ({
  as: As,
  id,
  className,
  children,
  ...props
}: React.ComponentProps<"h2"> & { readonly as: Level }) => {
  const { copied, copy } = useCopy(
    id === undefined || typeof window === "undefined"
      ? ""
      : `${window.location.origin}${window.location.pathname}#${id}`
  )
  if (id === undefined)
    return (
      <As className={className} {...props}>
        {children}
      </As>
    )
  return (
    <As className={`group/heading flex scroll-m-28 flex-row items-center gap-1 ${className ?? ""}`} id={id} {...props}>
      <a data-card="" href={`#${id}`}>
        {children}
      </a>
      {/* Shown on hover, and always on a touch screen, where there is no hover. Out of the tab order: the heading
          itself is the link a keyboard reaches. */}
      <button
        aria-hidden="true"
        className="not-prose text-fd-muted-foreground hover:bg-fd-accent inline-flex size-6 shrink-0 items-center justify-center rounded opacity-0 transition-opacity group-hover/heading:opacity-100 pointer-coarse:size-9 pointer-coarse:opacity-100 [&_svg]:size-3.5"
        onClick={copy}
        tabIndex={-1}
        title="Copy the link to this heading"
        type="button"
      >
        {copied ? <Check /> : <LinkIcon />}
      </button>
    </As>
  )
}
