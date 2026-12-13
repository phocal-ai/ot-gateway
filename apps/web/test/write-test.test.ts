import { describe, expect, it } from "vitest"
import { typedValue, valueText, writeResultText } from "../src/lib/write-test"

const base = { target: "heat-pump/setpoint", topic: "s/b/heat-pump/setpoint/$set" }

describe("the point panel's test write", () => {
  it("takes a number within the limits, with a comma or a point", () => {
    expect(typedValue(" 21,5 ", { min: 15, max: 25 })).toEqual({ value: 21.5 })
    expect(typedValue("21", undefined)).toEqual({ value: 21 })
    expect(typedValue("", undefined)).toEqual({ error: "Enter a value." })
    expect(typedValue("warm", undefined)).toEqual({ error: "Enter a number." })
    expect(typedValue("30", { min: 15, max: 25 })).toEqual({ error: "Outside this point's limits: 15 to 25." })
  })

  it("shows a value with its unit, and on or off without one", () => {
    expect(valueText(21.5, "unit:DEG_C")).toBe("21.5 °C")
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
  })
})
