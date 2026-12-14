/**
 * Numbers and topics as the page writes them.
 */
import { describe, expect, it } from "@effect/vitest"
import { formatNumber, middleParts, topicParts } from "../src/lib/format.ts"

describe("formatNumber", () => {
  it("groups thousands the same way in every browser", () => {
    expect(formatNumber(1500.25)).toBe("1,500.25")
    expect(formatNumber(1.5, 2)).toBe("1.50")
  })
})

describe("topicParts", () => {
  it("cuts a topic after each slash, so it wraps between names, and joins back to the topic", () => {
    const topic = "…/energy-meter/main-breaker-setpoint/$set"
    expect(topicParts(topic)).toEqual(["…/", "energy-meter/", "main-breaker-setpoint/", "$set"])
    expect(topicParts(topic).join("")).toBe(topic)
    expect(topicParts("power")).toEqual(["power"])
  })
})

describe("middleParts", () => {
  it("keeps the end of a long id, where ids that share a start differ", () => {
    expect(middleParts("vav-box-floor-12-north")).toEqual({ head: "vav-box-floor-", tail: "12-north" })
    expect(middleParts("vav-box-floor-12")).toEqual({ head: "vav-box-", tail: "floor-12" })
    expect(middleParts("meter")).toEqual({ head: "meter", tail: "" })
  })
})
