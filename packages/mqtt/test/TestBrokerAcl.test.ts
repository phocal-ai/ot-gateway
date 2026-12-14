/** The test broker's access rules: a rule covers a topic, or every topic of a filter, level by level. */
import { describe, expect, it } from "@effect/vitest"
import { ruleCovers } from "../src/TestBroker.ts"

describe("ruleCovers", () => {
  it("covers topics and filters under a rule that ends in #", () => {
    expect(ruleCovers("v1/#", "v1/s/b/meter/power")).toBe(true)
    expect(ruleCovers("v1/#", "v1/s/+/$meta")).toBe(true)
    expect(ruleCovers("v1/#", "v1/#")).toBe(true)
    expect(ruleCovers("v1/#", "s/b/meter/+/$meta")).toBe(false)
    expect(ruleCovers("v1/#", "#")).toBe(false)
  })

  it("covers one level with +, never a wider filter", () => {
    expect(ruleCovers("v1/s/+", "v1/s/b")).toBe(true)
    expect(ruleCovers("v1/s/+", "v1/s/+")).toBe(true)
    expect(ruleCovers("v1/s/+", "v1/s/#")).toBe(false)
    expect(ruleCovers("v1/s/b", "v1/s/+")).toBe(false)
    expect(ruleCovers("v1/s/+", "v1/s/b/c")).toBe(false)
  })

  it("keeps $ topics out of a rule that starts with a wildcard", () => {
    expect(ruleCovers("#", "$SYS/broker")).toBe(false)
    expect(ruleCovers("#", "v1/s")).toBe(true)
  })
})
