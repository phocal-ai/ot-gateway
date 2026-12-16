"use client"
/**
 * Fumadocs' root provider with the site's search: the static dialog, and Ctrl/⌘ K drawn so it keeps its width.
 * Fumadocs' own hot key renders ⌘ on the server and swaps it for Ctrl after hydration on Windows and Linux, which
 * widens the search box in the header as the page loads.
 */
import { RootProvider } from "fumadocs-ui/provider/next"
import NextLink from "next/link"
import type * as React from "react"
import { useSyncExternalStore } from "react"
import StaticSearchDialog from "@/components/search.tsx"

const subscribe = () => () => {}

/**
 * Ctrl on Windows and Linux, ⌘ elsewhere. Both are laid out in the same cell from the first paint and only which
 * one is visible changes, so the key keeps its size and place when the platform is known after hydration.
 */
const ModifierKey = () => {
  const ctrl = useSyncExternalStore(
    subscribe,
    () => /Windows|Linux/i.test(navigator.userAgent),
    () => false
  )
  return (
    <span className="inline-grid justify-items-center">
      {[false, true].map((isCtrl) => (
        <span
          aria-hidden={isCtrl === ctrl ? undefined : "true"}
          className={`col-start-1 row-start-1 ${isCtrl === ctrl ? "" : "invisible"}`}
          key={String(isCtrl)}
        >
          {isCtrl ? "Ctrl" : "⌘"}
        </span>
      ))}
    </span>
  )
}

const hotKey = [
  { key: (event: KeyboardEvent) => event.metaKey || event.ctrlKey, display: <ModifierKey /> },
  { key: "k", display: "K" }
]

/** Whether a path is this app's: the docs and the files around them. Everything else at ot-gateway.com is its site's. */
const isDocs = (href: string) => /^\/(docs|llms|mqtt-contract)(?:[/.?#-]|$)/.test(href)

/**
 * Fumadocs' links (the header, the sidebar, search results): Next's client-side navigation within the docs, and a
 * plain link to any other path, such as the landing page at `/`. At ot-gateway.com those belong to another Next app
 * behind the same address, which a client-side navigation would ask this one for, and this one does not have.
 */
const ZoneLink = ({
  href = "#",
  prefetch,
  onClick,
  onMouseEnter,
  onTouchStart,
  ...props
}: React.ComponentProps<"a"> & { readonly prefetch?: boolean }) => {
  // Next's handlers may be left out but not given as undefined (exactOptionalPropertyTypes).
  const handlers = {
    ...(onClick && { onClick }),
    ...(onMouseEnter && { onMouseEnter }),
    ...(onTouchStart && { onTouchStart })
  }
  return isDocs(href) ? (
    <NextLink href={href} prefetch={prefetch ?? null} {...props} {...handlers} />
  ) : (
    <a href={href} {...props} {...handlers} />
  )
}

export const Provider = ({ children }: { readonly children: React.ReactNode }) => (
  <RootProvider components={{ Link: ZoneLink }} search={{ SearchDialog: StaticSearchDialog, hotKey }}>
    {children}
  </RootProvider>
)
