import { describe, expect, it } from "vitest"
import { typedValue, valueText, writeResultText } from "../src/lib/write-test.ts"

const base = { target: "heat-pump-1/setpoint", topic: "s/b/heat-pump-1/setpoint/$set" }

describe("the point panel's test write", () => {
  it("takes a plain decimal within the limits, and nothing that could read as another number", () => {
    expect(typedValue(" 21.5 ", "number", { min: 15, max: 25 })).toEqual({ value: 21.5 })
    expect(typedValue("-3", "number", undefined)).toEqual({ value: -3 })
    for (const text of ["21,5", "1,500", "1e3", "0x10", "1 000", "1.", ".5", "Infinity", "warm"]) {
      expect(typedValue(text, "number", undefined)).toEqual({ error: "Enter a number, with a point for decimals." })
    }
    expect(typedValue("", "number", undefined)).toEqual({ error: "Enter a value." })
    expect(typedValue("30", "number", { min: 15, max: 25 })).toEqual({
      error: "Outside this point's limits: 15 to 25."
    })
  })

  it("takes a state, a whole number from 1, for a multi-state point", () => {
    expect(typedValue("2", "multi-state", { min: 1, max: 4 })).toEqual({ value: 2 })
    expect(typedValue("2.5", "multi-state", undefined)).toEqual({ error: "Enter a whole number from 1: the state." })
    expect(typedValue("0", "multi-state", undefined)).toEqual({ error: "Enter a whole number from 1: the state." })
  })

  it("shows the value exactly as it goes out, with its unit, and on or off without one", () => {
    expect(valueText(21.5, "unit:DEG_C")).toBe("21.5 °C")
    expect(valueText(21.555, undefined)).toBe("21.555")
    expect(valueText(true, undefined)).toBe("on")
  })

  it("says whether the device took it, refused it, or may have applied it", () => {
    expect(writeResultText({ ...base, status: "written", value: 21, written: true }, "unit:DEG_C")).toEqual({
      ok: true,
      text: "Written: 21 °C. The device took it; the next read shows what it holds now."
    })
    expect(
      writeResultText(
        { ...base, status: "rejected", reason: "out-of-range", message: "40 is above 25", written: false },
        undefined
      )
    ).toEqual({ ok: false, text: "Not written (out-of-range: 40 is above 25). Nothing changed on the device." })
    expect(
      writeResultText(
        { ...base, status: "failed", reason: "timeout", message: "no answer within 10s", written: "unknown" },
        undefined
      ).text
    ).toBe("No answer (timeout: no answer within 10s). The device may have applied it: check the value it reads next.")
    expect(
      writeResultText(
        { ...base, status: "failed", reason: "connection", message: "closed by the peer", written: "unknown" },
        undefined
      ).text
    ).toBe(
      "The write failed (connection: closed by the peer). The device may have applied it: check the value it reads next."
    )
  })
})
