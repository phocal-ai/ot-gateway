/** What discover drafts for a point: states and setpoints on change, measurements read every 10 s and sent once a minute. */
import { describe, expect, it } from "@effect/vitest"
import { DRAFT_POLL_INTERVAL_MS, draftPublishFor, isCounterUnit } from "../src/PublishDefaults.ts"

describe("draftPublishFor", () => {
  it("sends states and setpoints on change, inputs as a minute's aggregate, counters and outputs as their value at the minute", () => {
    expect(DRAFT_POLL_INTERVAL_MS).toBe(10_000)
    expect(draftPublishFor("binary-input", undefined)).toEqual({ mode: "change" })
    expect(draftPublishFor("binary-value", undefined)).toEqual({ mode: "change" })
    expect(draftPublishFor("multi-state-value", undefined)).toEqual({ mode: "change" })
    expect(draftPublishFor("analog-input", "unit:DEG_C")).toEqual({ mode: "aggregate", intervalMs: 60_000 })
    expect(draftPublishFor("analog-input", "unit:KiloW")).toEqual({ mode: "aggregate", intervalMs: 60_000 })
    expect(draftPublishFor("analog-input", undefined)).toEqual({ mode: "aggregate", intervalMs: 60_000 })
    // A meter's reading is what a consumer subtracts: never averaged.
    expect(draftPublishFor("analog-input", "unit:KiloW-HR")).toEqual({ mode: "sample", intervalMs: 60_000 })
    expect(draftPublishFor("analog-value", "unit:KiloW-HR")).toEqual({ mode: "sample", intervalMs: 60_000 })
    // A setpoint is set by someone, rarely: sent when it is.
    expect(draftPublishFor("analog-value", "unit:DEG_C")).toEqual({ mode: "change" })
    // An output moves with its control loop: its value at the minute.
    expect(draftPublishFor("analog-output", "unit:PERCENT")).toEqual({ mode: "sample", intervalMs: 60_000 })
    // A state stays a state, whatever unit a device or an EDE file gives it.
    expect(draftPublishFor("multi-state-value", "unit:HR")).toEqual({ mode: "change" })
  })

  it("knows energy and volume units in QUDT and as a list writes them", () => {
    const counters = ["unit:W-HR", "unit:KiloW-HR", "unit:MegaW-HR", "kWh", "Wh", "MWh", "unit:M3", "m³", "unit:HR"]
    const meters = [
      "unit:L",
      "unit:GAL_US",
      "unit:FT3",
      "unit:BTU_IT",
      "unit:THERM_US",
      "unit:KiloV-A_Reactive-HR",
      "kvarh"
    ]
    expect(meters.every(isCounterUnit)).toBe(true)
    expect(counters.every(isCounterUnit)).toBe(true)
    expect(["unit:KiloW", "kW", "unit:DEG_C", undefined].some(isCounterUnit)).toBe(false)
  })
})
