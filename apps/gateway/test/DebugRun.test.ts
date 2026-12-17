import { describe, expect, it } from "@effect/vitest"
import { DebugMode, debugActive, debugModeEnds } from "@ot-gateway/core"
import { Effect, Fiber, Logger, References } from "effect"
import { TestClock } from "effect/testing"
import { debugBanner, debugFlagsProblem, telemetryDestinations, withDebugMode } from "../src/DebugRun.ts"

const otlp = {
  OTEL_EXPORTER_OTLP_ENDPOINT: "https://otlp-gateway-prod-eu-west-2.grafana.net/otlp",
  OTEL_TRACES_EXPORTER: "otlp"
}

describe("telemetryDestinations", () => {
  it("is the endpoint's host when a signal is exported over OTLP", () => {
    expect(telemetryDestinations(otlp)).toEqual(["otlp-gateway-prod-eu-west-2.grafana.net"])
    expect(telemetryDestinations({ ...otlp, OTEL_TRACES_EXPORTER: "none", OTEL_LOGS_EXPORTER: " OTLP " })).toEqual([
      "otlp-gateway-prod-eu-west-2.grafana.net"
    ])
  })

  it("takes a signal's own endpoint first, and an empty one as unset", () => {
    expect(
      telemetryDestinations({ OTEL_LOGS_EXPORTER: "otlp", OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: "https://logs.example/v1" })
    ).toEqual(["logs.example"])
    expect(
      telemetryDestinations({
        ...otlp,
        OTEL_EXPORTER_OTLP_ENDPOINT: " ",
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://127.0.0.1:4318"
      })
    ).toEqual(["127.0.0.1:4318"])
    expect(
      telemetryDestinations({
        ...otlp,
        OTEL_METRICS_EXPORTER: "otlp",
        OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: "http://m:1"
      })
    ).toEqual(["otlp-gateway-prod-eu-west-2.grafana.net", "m:1"])
  })

  it("is nothing without an endpoint, without an OTLP exporter, or with the SDK off", () => {
    expect(telemetryDestinations({})).toEqual([])
    expect(telemetryDestinations({ OTEL_TRACES_EXPORTER: "otlp" })).toEqual([])
    expect(telemetryDestinations({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://localhost:4318" })).toEqual([])
    expect(telemetryDestinations({ ...otlp, OTEL_SDK_DISABLED: "true" })).toEqual([])
    expect(telemetryDestinations({ ...otlp, OTEL_SDK_DISABLED: "1" })).toEqual([])
  })
})

describe("debugBanner", () => {
  const at = new Date(2026, 11, 15, 14, 20).getTime()

  it("says until when, that nothing leaves the machine, and that commands are refused", () => {
    expect(debugBanner({ hours: 8, allowCommands: false }, at, [], "debug")).toEqual([
      "Debug mode on until 14:20:00 (8 hours): every cycle traced, each BACnet request timed, debug logs.",
      "Recording to a new folder in debug (BACnet traffic, log, spans, metrics) until debug mode ends; it stays on this machine.",
      "Telemetry: off, nothing leaves this machine (set OTEL_EXPORTER_OTLP_ENDPOINT to send it to any OTLP endpoint; see observability/README.md).",
      "Commands: refused until the gateway stops, read-only (--allow-commands writes them)."
    ])
  })

  it("names where telemetry goes, and commands written when allowed", () => {
    const lines = debugBanner({ hours: 1, allowCommands: true }, at, ["grafana.example"], "debug/x")
    expect(lines[2]).toBe("Telemetry: sending to grafana.example.")
    expect(lines[3]).toBe("Commands: written, as without --debug.")
  })
})

describe("debugFlagsProblem", () => {
  const debug = { debug: true, hours: undefined, allowCommands: false }

  it("takes more than 0 and at most 72 hours", () => {
    expect(debugFlagsProblem(debug)).toBeUndefined()
    expect(debugFlagsProblem({ ...debug, hours: 0.5 })).toBeUndefined()
    expect(debugFlagsProblem({ ...debug, hours: 72 })).toBeUndefined()
    expect(debugFlagsProblem({ ...debug, hours: 0 })).toContain("--debug-hours")
    expect(debugFlagsProblem({ ...debug, hours: 73 })).toContain("at most 72")
    expect(debugFlagsProblem({ ...debug, hours: Number.NaN })).toBeDefined()
  })

  it("refuses --debug-hours and --allow-commands without --debug", () => {
    expect(debugFlagsProblem({ debug: false, hours: 2, allowCommands: false })).toContain("--debug-hours only goes")
    expect(debugFlagsProblem({ debug: false, hours: undefined, allowCommands: true })).toContain("--allow-commands")
    expect(debugFlagsProblem({ debug: false, hours: undefined, allowCommands: false })).toBeUndefined()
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
      // As the gateway does: it forks debugModeEnds next to its work.
      const running = Effect.forkChild(debugModeEnds).pipe(
        Effect.andThen(look),
        Effect.andThen(Effect.sleep("2 hours")),
        Effect.andThen(look),
        Effect.andThen(Effect.never)
      )
      const fiber = yield* running.pipe(
        withDebugMode({ hours: 1, allowCommands: false }, {}, 0, "debug/x"),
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
        "Info: debug mode ended: cycles are sampled again and requests no longer traced one by one; the log stays at debug level until the gateway stops"
      )
    })
  )
})
