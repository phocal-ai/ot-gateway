/**
 * Numbers and topics as the page writes them.
 */
import { describe, expect, it } from "@effect/vitest"
import { formatNumber, middleCut, middleParts, topicParts } from "../src/lib/format.ts"

describe("formatNumber", () => {
  it("groups thousands the same way in every browser", () => {
    expect(formatNumber(1500.25)).toBe("1,500.25")
    expect(formatNumber(1.5, 2)).toBe("1.50")
  })
})

describe("topicParts", () => {
  it("cuts a topic after each slash, so it wraps between names, and joins back to the topic", () => {
    const topic = "…/energy-meter-1/main-breaker-setpoint/$set"
    expect(topicParts(topic)).toEqual(["…/", "energy-meter-1/", "main-breaker-setpoint/", "$set"])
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

describe("middleCut", () => {
  it("keeps what fits, and cuts the middle with one ellipsis, the end starting at a separator", () => {
    expect(middleCut("ahu-1-supply-fan-running", 30)).toBe("ahu-1-supply-fan-running")
    expect(middleCut("ahu-1-supply-fan-running", 24)).toBe("ahu-1-supply-fan-running")
    expect(middleCut("ahu-1-supply-fan-running", 17)).toBe("ahu-1-su…-running")
    expect(middleCut("ahu-1-supply-fan-running", 17).length).toBe(17)
    expect(middleCut("ahu-1-supply-fan-running", 12)).toBe("ahu…-running")
  })

  it("never cuts the end shorter than it keeps, and has no separator to find in one word", () => {
    expect(middleCut("abcdefghijklmnop", 4, 6)).toBe("…klmnop")
    expect(middleCut("abcdefghijklmnop", 10)).toBe("abc…klmnop")
    expect(middleCut("pump/", 4, 6)).toBe("pump/")
    expect(middleCut("abc", 2, 6)).toBe("abc")
  })
})
