"use client"

import { useLayoutEffect, useRef, useState } from "react"
import { middleCut } from "@/lib/format"

/**
 * `text` cut in the middle when its cell is too narrow: as many characters as fit, the start, one ellipsis and the
 * end, which keeps at least `keep` characters and starts at a separator when one is near ("ahu-1-su…-running"), as
 * that is where ids that share a start differ. Measured, so the cut sits right at the ellipsis with no gap. The whole
 * text is read out as one word. It never gets narrower than the end it keeps.
 */
export const MiddleCut = ({
  text,
  keep = 6,
  className = ""
}: {
  readonly text: string
  readonly keep?: number
  readonly className?: string
}) => {
  const box = useRef<HTMLSpanElement>(null)
  const whole = useRef<HTMLSpanElement>(null)
  const cut = useRef<HTMLSpanElement>(null)
  // How many characters fit, once measured; until then the text shows whole and the box clips it.
  const [fit, setFit] = useState<number | undefined>(undefined)
  useLayoutEffect(() => {
    const outer = box.current
    const full = whole.current
    if (outer === null || full === null || text.length === 0) return
    const measure = () => {
      const fullWidth = full.getBoundingClientRect().width
      const width = outer.getBoundingClientRect().width
      // Ids are set in a monospace font: one character is the whole text's width over its length.
      setFit(fullWidth <= width + 0.5 ? text.length : Math.floor((width / fullWidth) * text.length))
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(outer)
    return () => observer.disconnect()
  }, [text])
  // The measure takes a character's average width, exact for ids in a monospace font; a proportional font (a topic)
  // can still overflow, which would hide the end the cut keeps: one character less until it fits.
  useLayoutEffect(() => {
    const outer = box.current
    const shown = cut.current
    if (outer === null || shown === null || fit === undefined || fit <= keep) return
    if (shown.scrollWidth > outer.clientWidth + 0.5) setFit(fit - 1)
  }, [fit, keep])
  return (
    // As wide as the whole text where there is room (the invisible copy sizes it), narrower where the cell is.
    <span
      className={`relative inline-block max-w-full overflow-hidden align-bottom whitespace-nowrap ${className}`}
      ref={box}
      style={{ minWidth: `${Math.min(text.length, keep + 1.5)}ch` }}
    >
      <span className="sr-only">{text}</span>
      <span aria-hidden="true" className="invisible" ref={whole}>
        {text}
      </span>
      <span aria-hidden="true" className="absolute inset-y-0 left-0" ref={cut}>
        {fit === undefined ? text : middleCut(text, fit, keep)}
      </span>
    </span>
  )
}
