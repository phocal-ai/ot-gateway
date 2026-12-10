"use client"
/**
 * A list page's search and filters, stuck to the window's top while the list scrolls under them. Its height goes to
 * the `--list-bar` property on the root, so the list's header sticks right below it (`.sticky-table-head` in
 * globals.css) however the controls wrap. `useWindowRows` keeps a revealed row out from under both, and the root's scroll padding keeps a
 * row the keyboard focuses (Tab) out from under them too.
 */
import { type ReactNode, useLayoutEffect, useRef } from "react"
import { LIST_BAR } from "@/lib/virtual"

export const StickyBar = ({ children }: { readonly children: ReactNode }) => {
  const bar = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const element = bar.current
    if (element === null) return
    const root = document.documentElement
    const update = () => root.style.setProperty(LIST_BAR, `${element.offsetHeight}px`)
    update()
    // The bar and a table header (`h-9`) below it.
    root.style.scrollPaddingTop = `calc(var(${LIST_BAR}) + 2.25rem)`
    const observer = new ResizeObserver(update)
    observer.observe(element)
    return () => {
      observer.disconnect()
      root.style.removeProperty(LIST_BAR)
      root.style.removeProperty("scroll-padding-top")
    }
  }, [])
  return (
    // The padding is taken back by the margins, so the page lays out as without the bar, and when it sticks the
    // controls keep some room above them and the rows go out of sight before they reach the controls. A little to each
    // side covers the card's border and its shadow.
    <div className="sticky top-0 z-20 -mx-1 -my-3 bg-background px-1 py-3" ref={bar}>
      {children}
    </div>
  )
}
