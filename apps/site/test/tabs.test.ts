import { describe, expect, it } from "vitest"
import { tabAfterKey } from "../src/lib/tabs.ts"

describe("tabAfterKey", () => {
  it("moves with the arrows and wraps around", () => {
    expect(tabAfterKey("ArrowRight", 0, 3)).toBe(1)
    expect(tabAfterKey("ArrowRight", 2, 3)).toBe(0)
    expect(tabAfterKey("ArrowLeft", 1, 3)).toBe(0)
    expect(tabAfterKey("ArrowLeft", 0, 3)).toBe(2)
  })

  it("goes to the first and last with Home and End, and leaves other keys alone", () => {
    expect(tabAfterKey("Home", 2, 3)).toBe(0)
    expect(tabAfterKey("End", 0, 3)).toBe(2)
    expect(tabAfterKey("Enter", 1, 3)).toBeUndefined()
  })
})
