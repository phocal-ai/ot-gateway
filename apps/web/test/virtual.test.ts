/**
 * Which rows of a long list are drawn: those in the window, and a few on each side.
 */
import { describe, expect, it } from "@effect/vitest"
import { rowOffsets, visibleRange, visibleRangeOf } from "../src/lib/virtual.ts"

const view = { height: 800, rowHeight: 50, count: 10_000, overscan: 5 }

describe("visibleRange", () => {
  it("draws the rows in the window and the overscan, wherever it is scrolled", () => {
    // The list starts 300 px below the window's top: rows 0 to 10 are in view.
    expect(visibleRange({ ...view, top: -300 })).toEqual({ start: 0, end: 15 })
    // Scrolled to row 1,000.
    expect(visibleRange({ ...view, top: 50_000 })).toEqual({ start: 995, end: 1021 })
  })

  it("stays inside the list at its end, past it, and for an empty list", () => {
    expect(visibleRange({ ...view, top: 499_500 })).toEqual({ start: 9985, end: 10_000 })
    expect(visibleRange({ ...view, top: 900_000 })).toEqual({ start: 10_000, end: 10_000 })
    expect(visibleRange({ ...view, top: -3_000 })).toEqual({ start: 0, end: 0 })
    expect(visibleRange({ ...view, count: 0, top: 0 })).toEqual({ start: 0, end: 0 })
  })
})

describe("visibleRangeOf", () => {
  // Rows of 20 px, every tenth with a note under it (40 px), and one not measured yet (30 px).
  const heights = Array.from({ length: 1000 }, (_, index) => (index === 5 ? undefined : index % 10 === 0 ? 40 : 20))
  const offsets = rowOffsets(heights, 30)

  it("places each row after the heights above it, an unmeasured one at the estimate", () => {
    expect(offsets.slice(0, 7)).toEqual([0, 40, 60, 80, 100, 120, 150])
    expect(offsets).toHaveLength(1001)
    expect(rowOffsets([], 30)).toEqual([0])
  })

  it("draws the rows that reach into the view and the overscan, wherever it is scrolled", () => {
    // From the top, 100 px: rows 0 to 4 reach into it (row 4 ends at 120).
    expect(visibleRangeOf({ offsets, top: 0, height: 100, overscan: 0 })).toEqual({ start: 0, end: 5 })
    // A view starting inside row 5 (120 to 150) draws it.
    expect(visibleRangeOf({ offsets, top: 130, height: 10, overscan: 2 })).toEqual({ start: 3, end: 8 })
    // Deep in the list.
    const middle = visibleRangeOf({ offsets, top: 11_000, height: 400, overscan: 4 })
    expect(offsets[middle.start + 4]).toBeLessThanOrEqual(11_000)
    expect(offsets[middle.end - 4]).toBeGreaterThanOrEqual(11_400)
  })

  it("stays inside the list above it, past its end, and for an empty one", () => {
    expect(visibleRangeOf({ offsets, top: -500, height: 300, overscan: 3 })).toEqual({ start: 0, end: 4 })
    const end = offsets.at(-1) ?? 0
    expect(visibleRangeOf({ offsets, top: end + 1000, height: 300, overscan: 3 })).toEqual({ start: 997, end: 1000 })
    expect(visibleRangeOf({ offsets: [0], top: 0, height: 300, overscan: 3 })).toEqual({ start: 0, end: 0 })
  })
})
