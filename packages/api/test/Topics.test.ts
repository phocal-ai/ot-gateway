import { describe, expect, it } from "@effect/vitest"
import { contractMessageOf } from "../src/Topics.ts"

describe("contractMessageOf", () => {
  it("names each message of the contract under a known prefix", () => {
    const prefix = "v1/s/b"
    expect(contractMessageOf("v1/s/b/meter/power", prefix)).toBe("value")
    expect(contractMessageOf("v1/s/b/meter/power/$meta", prefix)).toBe("meta")
    expect(contractMessageOf("v1/s/b/$gateway/gw-1/health", prefix)).toBe("health")
    expect(contractMessageOf("v1/s/b/meter/power/$set", prefix)).toBe("command")
    expect(contractMessageOf("v1/s/b/meter/power/$set/result", prefix)).toBe("command-result")
    expect(contractMessageOf("v1/s/b/$gateway/gw-1/check/abc", prefix)).toBeUndefined()
    expect(contractMessageOf("v1/s/c/meter/power", prefix)).toBeUndefined()
  })

  it("reads a topic from its end without a prefix", () => {
    expect(contractMessageOf("acme/meter/power")).toBe("value")
    expect(contractMessageOf("acme/$gateway/main/health")).toBe("health")
    expect(contractMessageOf("meter/power")).toBeUndefined()
  })
})
