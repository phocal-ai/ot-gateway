import { describe, expect, it } from "@effect/vitest"
import { DebugMode, debugActive } from "@ot-gateway/core"
import { Effect, Fiber, Logger, References } from "effect"
import { TestClock } from "effect/testing"
import { debugBanner, debugHoursProblem, telemetryDestination, withDebugMode } from "../src/DebugRun.ts"

const otlp = {
  OTEL_EXPORTER_OTLP_ENDPOINT: "https://otlp-gateway-prod-eu-west-2.grafana.net/otlp",
  OTEL_TRACES_EXPORTER: "otlp"
}

describe("telemetryDestination", () => {
  it("is the endpoint's host when a signal is exported over OTLP", () => {
    expect(telemetryDestination(otlp)).toBe("otlp-gateway-prod-eu-west-2.grafana.net")
    expect(telemetryDestination({ ...otlp, OTEL_TRACES_EXPORTER: "none", OTEL_LOGS_EXPORTER: " OTLP " })).toBe(
      "otlp-gateway-prod-eu-west-2.grafana.net"
    )
  })

  it("is nothing without an endpoint, without an OTLP exporter, or with the SDK off", () => {
    expect(telemetryDestination({})).toBeUndefined()
    expect(telemetryDestination({ OTEL_TRACES_EXPORTER: "otlp" })).toBeUndefined()
    expect(telemetryDestination({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://localhost:4318" })).toBeUndefined()
    expect(telemetryDestination({ ...otlp, OTEL_SDK_DISABLED: "true" })).toBeUndefined()
  })
})

describe("debugBanner", () => {
  const at = new Date(2026, 11, 15, 14, 20).getTime()

  it("says until when, that nothing leaves the machine, and that commands are refused", () => {
    expect(debugBanner({ hours: 8, allowCommands: false }, at, undefined)).toEqual([
      "Debug mode on until 14:20:00 (8 hours): every cycle traced, each BACnet request timed, debug logs.",
      "Telemetry: off, nothing leaves this machine (set OTEL_EXPORTER_OTLP_ENDPOINT to send it to Grafana; see observability/README.md).",
      "Commands: refused, read-only (--allow-commands writes them)."
    ])
  })

  it("names where telemetry goes, and commands written when allowed", () => {
    const lines = debugBanner({ hours: 1, allowCommands: true }, at, "grafana.example")
    expect(lines[1]).toBe("Telemetry: sending to grafana.example.")
    expect(lines[2]).toBe("Commands: written, as without --debug.")
  })
})

describe("debugHoursProblem", () => {
  it("takes more than 0 and at most 72 hours", () => {
    expect(debugHoursProblem(0.5)).toBeUndefined()
    expect(debugHoursProblem(72)).toBeUndefined()
    expect(debugHoursProblem(0)).toContain("--debug-hours")
    expect(debugHoursProblem(73)).toContain("at most 72")
    expect(debugHoursProblem(Number.NaN)).toBeDefined()
  })
})

describe("withDebugMode", () => {
  it.effect("is on, read-only and at debug level for its hours, then ends on its own and says so", () =>
    Effect.gen(function* () {
      const lines: Array<string> = []
      const logger = Logger.layer([
        Logger.make(({ logLevel, message }) => {
          lines.push(`${logLevel}: ${(Array.isArray(message) ? message : [message]).join(" ")}`)
        })
      ])
      const seen: Array<{ active: boolean; readOnly: boolean; level: string }> = []
      const look = Effect.gen(function* () {
        seen.push({
          active: yield* debugActive,
          readOnly: (yield* DebugMode).readOnly,
          level: yield* References.MinimumLogLevel
        })
      })
      const running = look.pipe(
        Effect.andThen(Effect.sleep("2 hours")),
        Effect.andThen(look),
        Effect.andThen(Effect.never)
      )
      const fiber = yield* running.pipe(
        withDebugMode({ hours: 1, allowCommands: false }, {}, 0),
        Effect.provide(logger),
        Effect.forkChild
      )
      yield* TestClock.adjust("3 hours")
      yield* Fiber.interrupt(fiber)
      expect(seen).toEqual([
        { active: true, readOnly: true, level: "Debug" },
        { active: false, readOnly: true, level: "Debug" }
      ])
      expect(lines).toContain(
        "Info: debug mode ended: cycles are sampled again and requests no longer timed one by one"
      )
    })
  )
})
