import { describe, expect, it } from "@effect/vitest"
import {
  defaultSettingsShape,
  defaultStatusShape,
  heightAt,
  parseHeights,
  parseSettingsShape,
  parseStatusShape
} from "../src/lib/skeleton.ts"

describe("parseStatusShape", () => {
  it("reads back what the page kept", () => {
    expect(parseStatusShape(JSON.stringify({ devices: 7, events: 0 }))).toEqual({ devices: 7, events: 0 })
    // A shape kept before alarms moved to the header: its alarm lines are left behind.
    expect(parseStatusShape(JSON.stringify({ devices: 7, events: 0, alarms: 2 }))).toEqual({ devices: 7, events: 0 })
  })

  it("gives the default shape for nothing kept, or something unreadable", () => {
    expect(parseStatusShape(null)).toEqual(defaultStatusShape)
    expect(parseStatusShape("not json")).toEqual(defaultStatusShape)
    expect(parseStatusShape("[1,2]")).toEqual(defaultStatusShape)
  })

  it("takes each count on its own: a bad one falls back, a huge one is capped", () => {
    expect(parseStatusShape(JSON.stringify({ devices: -1, events: 2.5 }))).toEqual(defaultStatusShape)
    expect(parseStatusShape(JSON.stringify({ devices: 1e9, events: 0 }))).toEqual({ devices: 20, events: 0 })
  })
})

describe("parseSettingsShape", () => {
  it("reads back what the page kept", () => {
    const shape = {
      cards: [
        { rows: 5, advanced: false },
        { rows: 1, advanced: true }
      ],
      canEdit: false,
      notice: true,
      devices: 0
    }
    expect(parseSettingsShape(JSON.stringify(shape))).toEqual(shape)
  })

  it("gives the default shape for nothing kept, or something unreadable", () => {
    expect(parseSettingsShape(null)).toEqual(defaultSettingsShape)
    expect(parseSettingsShape("{")).toEqual(defaultSettingsShape)
    expect(parseSettingsShape(JSON.stringify({ cards: [1, 2] }))).toEqual(defaultSettingsShape)
  })

  it("caps the cards and their rows, and fills in what is missing", () => {
    const parsed = parseSettingsShape(JSON.stringify({ cards: Array.from({ length: 30 }, () => ({ rows: 99 })) }))
    expect(parsed.cards).toHaveLength(12)
    expect(parsed.cards[0]).toEqual({ rows: 20, advanced: false })
    expect(parsed.canEdit).toBe(defaultSettingsShape.canEdit)
    expect(parsed.devices).toBe(defaultSettingsShape.devices)
  })
})

describe("parseHeights and heightAt", () => {
  it("gives a block's height only at the width it was measured at", () => {
    const stored = parseHeights(JSON.stringify({ width: 390, heights: { devices: 203.5, events: 68 } }))
    expect(heightAt(stored, 390, "devices")).toBe(203.5)
    expect(heightAt(stored, 1440, "devices")).toBeUndefined()
    expect(heightAt(stored, 390, "cards")).toBeUndefined()
  })

  it("drops what this page cannot have written", () => {
    expect(parseHeights(null)).toBeUndefined()
    expect(parseHeights("{}")).toBeUndefined()
    expect(parseHeights(JSON.stringify({ width: 390, heights: { a: -1, b: 1e9, c: 10 } }))?.heights).toEqual({ c: 10 })
  })
})
