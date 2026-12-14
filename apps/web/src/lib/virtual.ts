"use client"
/**
 * Rows drawn only where the window shows them: a building can have tens of thousands of points, and a row each is
 * a DOM of hundreds of thousands of nodes that every status poll redraws. The list scrolls with the page (no inner
 * scroll box), rows have one height, and what is above and below the drawn rows is an empty row of the right height.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"

export interface RowRange {
  /** The first row drawn, and one past the last. */
  readonly start: number
  readonly end: number
}

/**
 * The rows to draw: those in view plus `overscan` on each side, so a scroll shows drawn rows before the next frame
 * catches up. `top` is where the window's top edge is, measured from the first row's top (negative while the list
 * starts below it).
 */
export const visibleRange = (view: {
  readonly top: number
  readonly height: number
  readonly rowHeight: number
  readonly count: number
  readonly overscan: number
}): RowRange => {
  const start = Math.min(view.count, Math.max(0, Math.floor(view.top / view.rowHeight) - view.overscan))
  const end = Math.min(view.count, Math.max(0, Math.ceil((view.top + view.height) / view.rowHeight) + view.overscan))
  return { start, end: Math.max(start, end) }
}

/**
 * Where each row of a list of rows of different heights starts, and one past the end: the list's height. A row not
 * measured yet counts as `estimate`.
 */
export const rowOffsets = (heights: ReadonlyArray<number | undefined>, estimate: number): ReadonlyArray<number> => {
  const offsets = [0]
  let top = 0
  for (const height of heights) {
    top += height ?? estimate
    offsets.push(top)
  }
  return offsets
}

/**
 * The rows to draw of a list whose rows differ in height (`offsets`, from `rowOffsets`): those that reach into the
 * view from `top` to `top + height`, plus `overscan` on each side. Binary search, so a long list costs no more.
 */
export const visibleRangeOf = (view: {
  readonly offsets: ReadonlyArray<number>
  readonly top: number
  readonly height: number
  readonly overscan: number
}): RowRange => {
  const count = view.offsets.length - 1
  // The first row whose bottom is below `edge`.
  const firstEndingBelow = (edge: number) => {
    let low = 0
    let high = count
    while (low < high) {
      const middle = (low + high) >> 1
      if ((view.offsets[middle + 1] ?? 0) <= edge) low = middle + 1
      else high = middle
    }
    return low
  }
  const first = firstEndingBelow(view.top)
  const last = firstEndingBelow(view.top + view.height)
  const start = Math.max(0, first - view.overscan)
  const end = Math.min(count, last + 1 + view.overscan)
  return { start: Math.min(start, count), end: Math.max(Math.min(start, count), end) }
}

/** The root's property holding the height of the controls stuck above a list (`StickyBar`). */
export const LIST_BAR = "--list-bar"

/**
 * How much of the window's top is covered while the list scrolls: the page's sticky controls (`--list-bar`, set by
 * `StickyBar`) and the table's sticky header right above `body`.
 */
const coveredTop = (body: HTMLElement) => {
  const bar = Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue(LIST_BAR))
  const header = body.previousElementSibling?.getBoundingClientRect().height ?? 0
  return (Number.isNaN(bar) ? 0 : bar) + header
}

/** Rows drawn beyond the window on each side. */
const OVERSCAN = 8

/**
 * The window's rows of a list of `count`. Attach `body` to the element whose top is the first row's top (the
 * `tbody`), and mark each drawn row with `data-row`: its height is measured from the first one drawn. `reveal`
 * scrolls a row into view, drawn or not.
 */
export const useWindowRows = (count: number, estimatedRowHeight: number) => {
  const body = useRef<HTMLTableSectionElement>(null)
  const rowHeight = useRef(estimatedRowHeight)
  const [range, setRange] = useState<RowRange>(() => ({ start: 0, end: Math.min(count, 30) }))
  const [height, setHeight] = useState(estimatedRowHeight)

  const measure = useCallback(() => {
    const element = body.current
    if (element === null) return
    const drawn = element.querySelector<HTMLElement>("[data-row]")?.getBoundingClientRect().height
    if (drawn !== undefined && drawn > 0 && Math.abs(drawn - rowHeight.current) > 0.5) {
      rowHeight.current = drawn
      setHeight(drawn)
    }
    const next = visibleRange({
      top: -element.getBoundingClientRect().top,
      height: window.innerHeight,
      rowHeight: rowHeight.current,
      count,
      overscan: OVERSCAN
    })
    setRange((current) => (current.start === next.start && current.end === next.end ? current : next))
  }, [count])

  // A new list (another filter) is measured before it is painted.
  useLayoutEffect(measure, [measure])

  // So is a list drawn for the first time: a page may draw a skeleton until a second answer comes (the Messages tab
  // waits for the status to name the site), so the count can be known before there is a body to measure, and no
  // row would be drawn until the first scroll. Compared on every commit, which costs no layout when nothing changed.
  const measured = useRef<HTMLElement | null>(null)
  useLayoutEffect(() => {
    if (body.current === measured.current) return
    measured.current = body.current
    measure()
  })

  // Scrolls and resizes, at most once a frame.
  useEffect(() => {
    let frame = 0
    const schedule = () => {
      if (frame !== 0) return
      frame = requestAnimationFrame(() => {
        frame = 0
        measure()
      })
    }
    window.addEventListener("scroll", schedule, { passive: true })
    window.addEventListener("resize", schedule)
    return () => {
      cancelAnimationFrame(frame)
      window.removeEventListener("scroll", schedule)
      window.removeEventListener("resize", schedule)
    }
  }, [measure])

  /** Scrolls row `index` to the middle of the window if it is not in view, and draws it at once. */
  const reveal = useCallback(
    (index: number) => {
      const element = body.current
      if (element === null) return
      const top = element.getBoundingClientRect().top + index * rowHeight.current
      if (top < coveredTop(element) || top + rowHeight.current > window.innerHeight) {
        window.scrollBy({ top: top - window.innerHeight / 2 + rowHeight.current / 2 })
      }
      measure()
    },
    [measure]
  )

  return { body, range, rowHeight: height, reveal }
}

/** The nearest element above `element` that scrolls its content (a dialog's body), else the page. */
const scrollerOf = (element: HTMLElement): HTMLElement | undefined => {
  for (let parent = element.parentElement; parent !== null; parent = parent.parentElement) {
    const overflow = getComputedStyle(parent).overflowY
    if (overflow === "auto" || overflow === "scroll") return parent
  }
  return undefined
}

/**
 * The drawn rows of a list whose rows differ in height (an event with a note under it, a line that wraps), inside
 * whatever scrolls it: a dialog's body, or the page. Attach `list` to the element whose top is the first row's top,
 * and mark each drawn row with `data-row={key}`: each is measured once drawn, and its height kept by `key`, so a
 * filter that hides rows keeps the heights of the others. `offsets` places the empty space above and below.
 */
export const useScrollRows = <Element extends HTMLElement>(
  keys: ReadonlyArray<string | number>,
  estimatedRowHeight: number
) => {
  const list = useRef<Element>(null)
  const heights = useRef(new Map<string, number>())
  const [, setMeasured] = useState(0)
  const [view, setView] = useState({ top: 0, height: 800 })
  // Each render, from the heights learnt so far (`measured` counts them, so a new one draws again): a few hundred
  // additions, cheaper than keeping them in step.
  const offsets = rowOffsets(
    keys.map((key) => heights.current.get(String(key))),
    estimatedRowHeight
  )
  const range = visibleRangeOf({ offsets, top: view.top, height: view.height, overscan: OVERSCAN })

  const locate = useCallback(() => {
    const element = list.current
    if (element === null) return
    const scroller = scrollerOf(element)
    const viewTop = scroller === undefined ? 0 : scroller.getBoundingClientRect().top
    const viewHeight = scroller === undefined ? window.innerHeight : scroller.clientHeight
    const next = { top: viewTop - element.getBoundingClientRect().top, height: viewHeight }
    setView((current) => (Math.abs(current.top - next.top) < 1 && current.height === next.height ? current : next))
  }, [])

  // The rows just drawn: their heights, where they differ from what was taken.
  useLayoutEffect(() => {
    const element = list.current
    if (element === null) return
    let learnt = 0
    for (const row of element.querySelectorAll<HTMLElement>("[data-row]")) {
      const key = row.dataset["row"]
      // The layout height, not the drawn one: a dialog that scales in would measure every row a little short.
      const height = row.offsetHeight
      if (key === undefined || height <= 0) continue
      if (Math.abs((heights.current.get(key) ?? -1) - height) > 0.5) {
        heights.current.set(key, height)
        learnt++
      }
    }
    if (learnt > 0) setMeasured((count) => count + learnt)
  })

  // Where the view is, now and at every scroll and resize, at most once a frame.
  useLayoutEffect(locate, [locate, keys])
  useEffect(() => {
    const element = list.current
    if (element === null) return
    const target: HTMLElement | Window = scrollerOf(element) ?? window
    let frame = 0
    const schedule = () => {
      if (frame !== 0) return
      frame = requestAnimationFrame(() => {
        frame = 0
        locate()
      })
    }
    target.addEventListener("scroll", schedule, { passive: true })
    window.addEventListener("resize", schedule)
    return () => {
      cancelAnimationFrame(frame)
      target.removeEventListener("scroll", schedule)
      window.removeEventListener("resize", schedule)
    }
  }, [locate])

  return { list, range, offsets }
}
