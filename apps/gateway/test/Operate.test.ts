/**
 * Operating a running gateway from the command line: which gateway `status`, `events` and `history` ask, what
 * to check for a failing device, `events --follow` on the test clock, and `history`'s table and refusals.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { describe, expect, it } from "@effect/vitest"
import type { EventLog, GatewayStatus, HistorySeries, PointInfo } from "@ot-gateway/api"
import { makeHealthRegistry, parseConfig } from "@ot-gateway/core"
import { Effect, Fiber, FileSystem, Layer, Result } from "effect"
import { TestClock, TestConsole } from "effect/testing"
import { createServer } from "node:net"
import { makeGatewayEvents, GatewayEvents } from "../src/Events.ts"
import { checkIdentity, DEFAULT_STATUS_URL, resolveTarget, statusUrlOf, targetOf } from "../src/GatewayTarget.ts"
import {
  failuresOf,
  formatSeries,
  gapsOf,
  historyReport,
  parseSelection,
  selectPoints,
  seriesJson
} from "../src/HistoryReport.ts"
import { failingDeviceLines, messagesReport } from "../src/MessagesReport.ts"
import { localIsoTime, localTime } from "../src/Output.ts"
import { historyHandler, makeStatusState, serveStatus } from "../src/Status.ts"
import {
  eventsReport,
  followEvents,
  formatStatus,
  GatewayUnreachable,
  sharedCause,
  statusJson
} from "../src/StatusReport.ts"

/** A moment today on this machine's clock, so the expected lines hold in any time zone. */
const at = (hours: number, minutes: number, seconds: number) =>
  new Date(2026, 10, 11, hours, minutes, seconds).getTime()
const now = at(12, 19, 30)

const gatewayJson = (overrides: Record<string, unknown> = {}) =>
  JSON.stringify({
    site: "plant-1",
    building: "hall-a",
    id: "main",
    mqtt: { url: "mqtt://broker" },
    status: { port: 18080, webRoot: "/nonexistent" },
    devices: [
      {
        protocol: "modbus-tcp",
        id: "energy-meter",
        host: "10.0.1.1",
        points: [
          {
            id: "active-power",
            name: "Active power",
            unit: "unit:KiloW",
            table: "holding",
            address: 0,
            dataType: "float32"
          },
          { id: "voltage", name: "Voltage", unit: "unit:V", table: "holding", address: 2, dataType: "float32" }
        ]
      }
    ],
    ...overrides
  })

const failingDevice = (id: string, failingSince: number): GatewayStatus["devices"][number] => ({
  id,
  protocol: "modbus-tcp",
  status: "failing",
  pollIntervalMs: 5000,
  reason: "connection",
  failingSince,
  lastError: "could not connect: connection refused by 10.0.1.1:502",
  failures: 3,
  pointCount: 2,
  points: []
})

const failing: GatewayStatus = {
  site: "plant-1",
  building: "hall-a",
  id: "main",
  since: at(10, 0, 0),
  now,
  configSince: at(10, 0, 0),
  broker: {
    url: "mqtt://broker:1883",
    connected: true,
    connectedAt: at(10, 0, 1),
    connects: 1,
    failedConnects: 0,
    published: 10,
    publishFailures: 0
  },
  devices: [
    failingDevice("energy-meter", at(12, 18, 20)),
    {
      id: "pv",
      protocol: "simulator",
      status: "ok",
      pollIntervalMs: 2000,
      lastSuccess: now - 1_000,
      pointCount: 1,
      points: []
    }
  ],
  commands: []
}

describe("the gateway to ask", () => {
  it("asks a page bound to every interface on loopback, and one bound to an address there", () => {
    expect(statusUrlOf({ bindAddress: "0.0.0.0", port: 8080 })).toBe("http://127.0.0.1:8080")
    expect(statusUrlOf({ bindAddress: "10.0.0.20", port: 9000 })).toBe("http://10.0.0.20:9000")
  })

  it.effect("takes the address from the config's status block, and --url over it; expects the config's gateway", () =>
    Effect.gen(function* () {
      const config = yield* parseConfig(gatewayJson())
      expect(yield* targetOf("site/ot-gateway.json", config, undefined)).toEqual({
        url: "http://127.0.0.1:18080",
        expected: { path: "site/ot-gateway.json", site: "plant-1", building: "hall-a", id: "main" }
      })
      const elsewhere = yield* targetOf("site/ot-gateway.json", config, "http://10.0.0.20:8080")
      expect(elsewhere.url).toBe("http://10.0.0.20:8080")
      expect(elsewhere.expected?.id).toBe("main")
    })
  )

  it.effect("says a config without a status block has nothing to ask", () =>
    Effect.gen(function* () {
      const config = yield* parseConfig(gatewayJson({ status: undefined }))
      const error = yield* Effect.flip(targetOf("ot-gateway.json", config, undefined))
      expect(error._tag).toBe("NoStatusPage")
      expect(error.message).toContain('Add "status": {}')
    })
  )

  it.effect("reads a named config, and without one and none here asks the default address", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const folder = yield* fs.makeTempDirectoryScoped()
      yield* fs.writeFileString(`${folder}/gw.json`, gatewayJson())
      const named = yield* resolveTarget({ config: `${folder}/gw.json` })
      expect(named.url).toBe("http://127.0.0.1:18080")
      expect(named).toMatchObject({ expected: { site: "plant-1" } })
      // The tests run in apps/gateway, which has no config: the default is config/ot-gateway.json.
      expect(yield* TestConsole.errorLines).toEqual([])
      expect(yield* resolveTarget({})).toEqual({ url: DEFAULT_STATUS_URL })
      // The help says these commands ask the gateway of the folder's config: asking elsewhere is said, on stderr.
      expect(yield* TestConsole.errorLines).toEqual([`no ./config/ot-gateway.json: asking ${DEFAULT_STATUS_URL}`])
      expect(yield* resolveTarget({ url: "http://pi:8080" })).toEqual({ url: "http://pi:8080" })
      expect(yield* TestConsole.errorLines).toHaveLength(1)
    }).pipe(Effect.scoped, Effect.provide([TestConsole.layer, NodeServices.layer]))
  )

  it.effect("refuses another gateway than the config's, naming both, and takes any without a config", () =>
    Effect.gen(function* () {
      const expected = { path: "ot-gateway.json", site: "plant-1", building: "hall-a", id: "main" }
      const target = { url: "http://127.0.0.1:8080", expected }
      yield* checkIdentity(target, { site: "plant-1", building: "hall-a", id: "main" })
      const error = yield* Effect.flip(checkIdentity(target, { site: "demo-site", building: "building-a", id: "main" }))
      expect(error._tag).toBe("GatewayMismatch")
      expect(error.message).toContain("WRONG GATEWAY")
      expect(error.message).toContain(
        "is demo-site/building-a gateway main, but ot-gateway.json describes plant-1/hall-a"
      )
      yield* checkIdentity({ url: target.url }, { site: "demo-site", building: "building-a", id: "x" })
    })
  )
})

describe("status: what to check", () => {
  it("prints the first thing to check under a failing device", () => {
    const lines = formatStatus(failing).split("\n")
    const index = lines.findIndex((line) => line.includes("energy-meter  failing"))
    expect(lines[index + 1]).toBe(
      "                  check: Is the device switched on and its Modbus TCP server (or its network module) enabled?"
    )
  })

  it("leads with power, switch and cable for a device that read fine before, and in a shared outage", () => {
    const worked = { ...failingDevice("energy-meter", at(12, 18, 20)), lastSuccess: at(12, 18, 15) }
    const lines = formatStatus({ ...failing, devices: [worked] }).split("\n")
    expect(lines[lines.findIndex((line) => line.includes("energy-meter  failing")) + 1]).toMatch(
      /check: It answered earlier in this run, so its config worked/
    )
    const all = [failingDevice("a", at(12, 18, 20)), failingDevice("b", at(12, 18, 26))]
    const shared = formatStatus({ ...failing, devices: all }).split("\n")
    expect(shared.filter((line) => line.includes("check: Others failed with it"))).toHaveLength(2)
  })

  it("gives each failing device its hints in --json, and none to the others", () => {
    const [meter, pv] = statusJson(failing).devices
    expect(meter).toMatchObject({ hints: { meaning: expect.stringMatching(/nothing accepts a connection/) } })
    expect(meter && "hints" in meter ? meter.hints.checks.length : 0).toBe(3)
    expect(pv).not.toHaveProperty("hints")
  })

  it("names a shared cause when every device stopped answering within seconds of the others", () => {
    const all = [
      failingDevice("a", at(12, 18, 20)),
      failingDevice("b", at(12, 18, 26)),
      failingDevice("c", at(12, 18, 23))
    ]
    expect(sharedCause(all)).toBe(
      "all 3 devices stopped answering within 6 s of each other: likely a shared cause (power, a switch, the gateway's own network)"
    )
    expect(formatStatus({ ...failing, devices: all })).toContain("likely a shared cause")
    // Apart in time, one device still answering, or only one device: each its own problem.
    expect(sharedCause([failingDevice("a", at(12, 18, 20)), failingDevice("b", at(12, 18, 40))])).toBeUndefined()
    expect(sharedCause(failing.devices)).toBeUndefined()
    expect(sharedCause([failingDevice("a", at(12, 18, 20))])).toBeUndefined()
    expect(formatStatus(failing)).not.toContain("shared cause")
  })

  it("names a shared cause when the data stopped together, though one device was called failing 15 s later", () => {
    // A refused connection fails at the next poll; a silent device after its timeouts.
    const meter = { ...failingDevice("meter", at(12, 18, 21)), lastSuccess: at(12, 18, 12) }
    const pump = { ...failingDevice("pump", at(12, 18, 36)), lastSuccess: at(12, 18, 18) }
    expect(sharedCause([meter, pump])).toMatch(/^all 2 devices stopped answering within 15 s of each other/)
    // pump still read after meter was called failing: its outage began later.
    expect(sharedCause([meter, { ...pump, lastSuccess: at(12, 18, 30) }])).toBeUndefined()
  })
})

const log = (events: EventLog["events"]): EventLog => ({ now, capacity: 500, dropped: 0, events })

describe("events --follow", () => {
  it.effect("prints each new event as it comes, says when the gateway is away and when it restarted", () =>
    Effect.gen(function* () {
      const away = new GatewayUnreachable({
        url: "u",
        message: "no gateway status at u",
        code: "gateway-unreachable",
        hint: "is it running?"
      })
      const answers: Array<Effect.Effect<EventLog, GatewayUnreachable>> = [
        Effect.succeed(log([])),
        Effect.succeed(log([{ id: 5, at: at(12, 19, 32), type: "device-recovered", device: "meter", downMs: 40_000 }])),
        Effect.fail(away),
        Effect.fail(away),
        Effect.succeed(log([{ id: 1, at: at(12, 19, 40), type: "gateway-started", version: "v2", devices: 1 }]))
      ]
      const asked: Array<number> = []
      const follow = yield* followEvents(
        (after) => {
          asked.push(after)
          return answers.shift() ?? Effect.succeed(log([]))
        },
        4,
        { json: false }
      ).pipe(Effect.forkChild)
      for (let poll = 0; poll < 6; poll++) yield* TestClock.adjust("2 seconds")
      yield* Fiber.interrupt(follow)
      expect(asked).toEqual([4, 4, 5, 5, 5, 1])
      expect((yield* TestConsole.logLines).map(String)).toEqual([
        `${localTime(at(12, 19, 32), now)}  meter  ok again after 40 s`,
        `${localTime(at(12, 19, 40), now)}  gateway  started (v2, 1 device)`
      ])
      expect((yield* TestConsole.errorLines).map(String)).toEqual([
        "lost the gateway, asking again: no gateway status at u",
        "the gateway answers again",
        "the gateway restarted: its events start over"
      ])
    }).pipe(Effect.provide(TestConsole.layer))
  )

  it.effect("prints one JSON event per line with --json, its time also local", () =>
    Effect.gen(function* () {
      const event = { id: 2, at: now, type: "buffer-drained" as const, delivered: 66 }
      const follow = yield* followEvents((after) => Effect.succeed(log(after < 2 ? [event] : [])), 1, {
        json: true
      }).pipe(Effect.forkChild)
      yield* TestClock.adjust("4 seconds")
      yield* Fiber.interrupt(follow)
      expect((yield* TestConsole.logLines).map((line): unknown => JSON.parse(String(line)))).toEqual([
        { ...event, atLocal: localIsoTime(now) }
      ])
    }).pipe(Effect.provide(TestConsole.layer))
  )
})

/** A bucket of one read, at `read`. */
const oneRead = (t: number, read: number) => ({ t, min: 1, max: 1, avg: 1, count: 1, first: read, last: read })

describe("history", () => {
  const power: PointInfo = {
    device: "energy-meter",
    id: "active-power",
    name: "Active power",
    unit: "unit:KiloW",
    writable: false,
    topic: "v1/plant-1/hall-a/energy-meter/active-power",
    source: "holding 0 · float32 ABCD",
    read: "polled every 5 s",
    cov: false,
    publish: "every read"
  }
  const voltage: PointInfo = { ...power, id: "voltage", name: "Voltage", unit: "unit:V" }
  const catalog = [power, voltage, { ...power, device: "pv", id: "ac-power" }]

  it("reads device/point, a device, and several comma-separated", () => {
    expect(parseSelection("energy-meter/active-power")).toEqual([{ device: "energy-meter", point: "active-power" }])
    expect(parseSelection("energy-meter, pv/ac-power")).toEqual([
      { device: "energy-meter" },
      { device: "pv", point: "ac-power" }
    ])
    expect(parseSelection(" , ")).toBeUndefined()
  })

  it("picks a device's points, and names the closest when one is not the gateway's", () => {
    const picked = selectPoints(catalog, [{ device: "energy-meter" }])
    expect(Result.isSuccess(picked) ? picked.success.map((point) => point.id) : []).toEqual(["active-power", "voltage"])
    const typo = selectPoints(catalog, [{ device: "energy-meter", point: "active-pwer" }])
    expect(Result.isFailure(typo) ? typo.failure.message : "").toBe(
      "energy-meter has no point active-pwer (did you mean active-power?); its points: active-power, voltage"
    )
    const device = selectPoints(catalog, [{ device: "energy-meeter" }])
    expect(Result.isFailure(device) ? device.failure.message : "").toBe(
      "the gateway has no device energy-meeter (did you mean energy-meter?); ot-gateway status lists them"
    )
  })

  const series: HistorySeries = {
    device: "energy-meter",
    point: "active-power",
    from: at(12, 10, 0),
    to: at(12, 15, 30),
    stepMs: 60_000,
    resolution: "minute",
    buckets: [
      { t: at(12, 10, 0), min: 12.1, max: 12.9, avg: 12.4, count: 12 },
      { t: at(12, 13, 0), min: 3, max: 3, avg: 3, count: 1 }
    ]
  }

  it("finds the slots without a read, merged, up to the end of the range", () => {
    expect(gapsOf(series)).toEqual([
      { from: at(12, 11, 0), to: at(12, 13, 0) },
      { from: at(12, 14, 0), to: at(12, 15, 30) }
    ])
  })

  it("lists no gaps for a step it could never walk", () => {
    expect(gapsOf({ ...series, stepMs: 0 })).toEqual([])
    expect(gapsOf({ ...series, stepMs: -60_000 })).toEqual([])
    expect(gapsOf({ ...series, stepMs: Number.NaN })).toEqual([])
    expect(gapsOf({ ...series, stepMs: 0.001 })).toEqual([])
  })

  it("prints a line per bucket in local time with the unit, and gaps as gaps", () => {
    expect(formatSeries(power, series, now)).toEqual([
      "energy-meter/active-power (Active power, kW): 1 min buckets from the per-minute rollups",
      "  12:10:00  avg 12.4 kW  min 12.1  max 12.9  (12 reads)",
      "  12:11:00  no reads for 2 min, until 12:13:00",
      "  12:13:00  3 kW  (1 read)",
      "  12:14:00  not written yet"
    ])
    const older = { ...series, to: at(12, 18, 0) }
    expect(formatSeries(power, older, now).at(-1)).toBe(
      "  12:14:00  no reads since then (the gateway writes reads to its history every 30 s)"
    )
    expect(formatSeries(power, { ...series, buckets: [] }, now)).toEqual([
      "energy-meter/active-power (Active power, kW): 1 min buckets from the per-minute rollups",
      "  no reads in this range (the gateway writes reads to its history every 30 s)"
    ])
  })

  it("marks the current minute as so far, and a gap the gateway's start ends as the gateway", () => {
    const running = {
      ...series,
      buckets: [...series.buckets, { t: at(12, 15, 0), min: 4, max: 4, avg: 4, count: 1 }]
    }
    expect(formatSeries(power, running, now, { since: at(12, 13, 0) })).toEqual([
      "energy-meter/active-power (Active power, kW): 1 min buckets from the per-minute rollups",
      "  12:10:00  avg 12.4 kW  min 12.1  max 12.9  (12 reads)",
      "  12:11:00  no reads until the gateway started at 12:13:00",
      "  12:13:00  3 kW  (1 read)",
      "  12:14:00  no reads for 1 min, until 12:15:00",
      "  12:15:00  4 kW  (1 read)  so far"
    ])
    // --json marks the same bucket, and only it.
    expect(seriesJson(power, running).buckets.map((bucket) => "soFar" in bucket)).toEqual([
      ...series.buckets.map(() => false),
      true
    ])
  })

  // A gateway up 35 s: its start falls inside a bucket, which begins before it.
  const started = at(12, 18, 55)
  const justStarted: HistorySeries = {
    device: "energy-meter",
    point: "active-power",
    from: at(12, 9, 30),
    to: at(12, 19, 30),
    stepMs: 60_000,
    resolution: "read",
    live: true,
    buckets: [{ t: at(12, 18, 30), min: 4, max: 5, avg: 4.5, count: 7 }]
  }

  it("ends a gap at the gateway's start without claiming why, and labels the start's bucket with its own start", () => {
    expect(formatSeries(power, justStarted, now, { since: started })).toEqual([
      "energy-meter/active-power (Active power, kW): 1 min buckets from every read",
      "  12:09:30  no reads until the gateway started at 12:18:55",
      "  12:18:30  avg 4.5 kW  min 4  max 5  (7 reads)"
    ])
    // A range that begins in the start's bucket has no gap to say it: the start gets a line of its own after it.
    const fromStart = { ...justStarted, from: at(12, 18, 30) }
    expect(formatSeries(power, fromStart, now, { since: started })).toEqual([
      "energy-meter/active-power (Active power, kW): 1 min buckets from every read",
      "  12:18:30  avg 4.5 kW  min 4  max 5  (7 reads)",
      "  12:18:55  the gateway started, inside the bucket above"
    ])
    expect(seriesJson(power, justStarted, { since: started }).gaps).toEqual([
      {
        from: at(12, 9, 30),
        to: started,
        emptyFrom: at(12, 9, 30),
        emptyTo: at(12, 18, 30),
        cause: { kind: "gateway-start", started }
      }
    ])
    expect(formatSeries(power, { ...justStarted, buckets: [] }, now, { since: started }).at(-1)).toBe(
      "  no reads in this range before the gateway started at 12:18:55"
    )
    // Failing since its start: the time before the start and the failure are two things, each with its time.
    const failures = [{ from: started + 1_000, error: "device refused every read (gateway_target_failed_to_respond)" }]
    expect(formatSeries(power, { ...justStarted, buckets: [] }, now, { since: started, failures }).at(-1)).toBe(
      "  no reads in this range: none before the gateway started at 12:18:55, and since 12:18:56 energy-meter is failing: device refused every read (gateway_target_failed_to_respond)"
    )
  })

  it("names the device's failure for a gap while it failed, from the events", () => {
    const outage: HistorySeries = {
      ...justStarted,
      buckets: [
        { t: at(12, 9, 30), min: 4, max: 5, avg: 4.5, count: 12 },
        { t: at(12, 10, 30), min: 4, max: 5, avg: 4.5, count: 12 },
        { t: at(12, 14, 30), min: 4, max: 5, avg: 4.5, count: 3 }
      ]
    }
    const outageLog: EventLog = {
      now,
      capacity: 500,
      dropped: 0,
      events: [
        { id: 1, at: at(12, 0, 0), type: "gateway-started", version: "v1", devices: 1 },
        {
          id: 2,
          at: at(12, 11, 40),
          type: "device-failing",
          device: "energy-meter",
          reason: "connection",
          error: "connection refused"
        },
        { id: 3, at: at(12, 14, 50), type: "device-recovered", device: "energy-meter", downMs: 190_000 },
        {
          id: 4,
          at: at(12, 16, 0),
          type: "device-failing",
          device: "energy-meter",
          reason: "timeout",
          error: "no response within 3s"
        }
      ]
    }
    const failures = failuresOf(outageLog).get("energy-meter") ?? []
    expect(formatSeries(power, outage, now, { since: at(12, 0, 0), failures })).toEqual([
      "energy-meter/active-power (Active power, kW): 1 min buckets from every read",
      "  12:09:30  avg 4.5 kW  min 4  max 5  (12 reads)",
      "  12:10:30  avg 4.5 kW  min 4  max 5  (12 reads)",
      "  12:11:30  no reads for 3 min, until 12:14:30: energy-meter failing: connection refused",
      "  12:14:30  avg 4.5 kW  min 4  max 5  (3 reads)",
      "  12:15:30  no reads since then: energy-meter failing: no response within 3s"
    ])
  })

  // The meter was down from 15:58:04 to 16:00:09, read every 5 s before and after: 125 s without a read.
  const down = at(15, 58, 4)
  const back = at(16, 0, 9)
  const meterLog: EventLog = {
    now: at(16, 3, 0),
    capacity: 500,
    dropped: 0,
    events: [
      { id: 1, at: at(15, 50, 0), type: "gateway-started", version: "v1", devices: 1 },
      {
        id: 2,
        at: at(15, 58, 10),
        type: "device-failing",
        device: "energy-meter",
        reason: "timeout",
        error: "no response within 3s"
      },
      { id: 3, at: back, type: "device-recovered", device: "energy-meter", downMs: 119_000 }
    ]
  }
  /** Reads every 5 s from 15:55:04 to 16:02:59 but none between `down` and `back`, in `stepMs` buckets. */
  const meterSeries = (stepMs: number): HistorySeries => {
    const from = at(15, 55, 0)
    const to = at(16, 3, 0)
    const reads: Array<number> = []
    for (let read = from + 4_000; read < to; read += 5_000) if (read <= down || read >= back) reads.push(read)
    const buckets = new Map<number, Array<number>>()
    for (const read of reads) {
      const t = from + Math.floor((read - from) / stepMs) * stepMs
      buckets.set(t, [...(buckets.get(t) ?? []), read])
    }
    return {
      device: "energy-meter",
      point: "active-power",
      from,
      to,
      stepMs,
      resolution: "read",
      live: true,
      buckets: [...buckets].map(([t, times]) => ({
        t,
        min: 1,
        max: 1,
        avg: 1,
        count: times.length,
        first: Math.min(...times),
        last: Math.max(...times)
      }))
    }
  }

  it("reports a gap's real span, from the last read before it to the first after, whatever the buckets", () => {
    const failures = failuresOf(meterLog).get("energy-meter") ?? []
    const context = { since: at(15, 50, 0), failures }
    for (const stepMs of [60_000, 15_000]) {
      const gaps = seriesJson(power, meterSeries(stepMs), context).gaps
      expect(gaps).toHaveLength(1)
      expect(gaps[0]).toMatchObject({
        from: down,
        to: back,
        cause: { kind: "device-failing", since: at(15, 58, 10), error: "no response within 3s" }
      })
      expect(formatSeries(power, meterSeries(stepMs), at(16, 3, 0), context)).toContain(
        "  15:58:04  no reads for 2 min 5 s, until 16:00:09: energy-meter failing: no response within 3s"
      )
    }
  })

  // The meter down from 19:41:20 to 19:42:53 (93 s), read every 5 s: both minutes have reads, so no bucket is empty.
  const shortDown = at(19, 41, 20)
  const shortBack = at(19, 42, 53)
  const shortOutage: HistorySeries = {
    device: "energy-meter",
    point: "active-power",
    from: at(19, 40, 0),
    to: at(19, 44, 0),
    stepMs: 60_000,
    resolution: "read",
    live: true,
    buckets: [
      { t: at(19, 40, 0), min: 1, max: 1, avg: 1, count: 12, first: at(19, 40, 0), last: at(19, 40, 55) },
      { t: at(19, 41, 0), min: 1, max: 1, avg: 1, count: 5, first: at(19, 41, 0), last: shortDown },
      { t: at(19, 42, 0), min: 1, max: 1, avg: 1, count: 2, first: shortBack, last: at(19, 42, 58) },
      { t: at(19, 43, 0), min: 1, max: 1, avg: 1, count: 12, first: at(19, 43, 3), last: at(19, 43, 58) }
    ]
  }
  const shortFailure = [{ from: at(19, 41, 35), to: shortBack, error: "timed out", lastReadAt: shortDown }]

  it("finds a gap between two buckets that both have reads, when the reads are more than a few polls apart", () => {
    const context = { failures: shortFailure, readGapMs: 30_000 }
    expect(seriesJson(power, shortOutage, context).gaps).toEqual([
      {
        from: shortDown,
        to: shortBack,
        emptyFrom: at(19, 42, 0),
        emptyTo: at(19, 42, 0),
        cause: { kind: "device-failing", since: at(19, 41, 35), error: "timed out" }
      }
    ])
    expect(formatSeries(power, shortOutage, at(19, 44, 0), context)).toEqual([
      "energy-meter/active-power (Active power, kW): 1 min buckets from every read",
      "  19:40:00  avg 1 kW  min 1  max 1  (12 reads)",
      "  19:41:00  avg 1 kW  min 1  max 1  (5 reads)",
      "  19:41:20  no reads for 1 min 33 s, until 19:42:53: energy-meter failing: timed out",
      "  19:42:00  avg 1 kW  min 1  max 1  (2 reads)",
      "  19:43:00  avg 1 kW  min 1  max 1  (12 reads)"
    ])
    // Without the poll interval, or with reads closer than the threshold, there is none.
    expect(seriesJson(power, shortOutage, { failures: shortFailure }).gaps).toEqual([])
    expect(seriesJson(power, shortOutage, { failures: shortFailure, readGapMs: 120_000 }).gaps).toEqual([])
  })

  it("calls such a gap of a point on change of value an outage only where a failure overlaps it", () => {
    const quiet = { cov: true, readGapMs: 30_000 }
    expect(seriesJson(power, shortOutage, quiet).gaps).toEqual([])
    expect(seriesJson(power, shortOutage, { ...quiet, failures: shortFailure }).gaps).toEqual([
      expect.objectContaining({
        from: shortDown,
        to: shortBack,
        cause: expect.objectContaining({ kind: "device-failing" })
      })
    ])
  })

  it("keeps a gap at the bucket edges when the gateway says nothing of when the reads came", () => {
    const { buckets, ...rest } = meterSeries(60_000)
    const withoutTimes = { ...rest, buckets: buckets.map(({ first: _first, last: _last, ...bucket }) => bucket) }
    expect(seriesJson(power, withoutTimes).gaps).toEqual([
      { from: at(15, 59, 0), to: at(16, 0, 0), emptyFrom: at(15, 59, 0), emptyTo: at(16, 0, 0) }
    ])
  })

  it("keeps a failure's last good read, where its data stopped, beside when it was called failing", () => {
    const withLastRead: EventLog = {
      ...meterLog,
      events: meterLog.events.map((event) => (event.type === "device-failing" ? { ...event, lastReadAt: down } : event))
    }
    const failures = failuresOf(withLastRead).get("energy-meter") ?? []
    expect(failures).toEqual([{ from: at(15, 58, 10), to: back, error: "no response within 3s", lastReadAt: down }])
    const gaps = seriesJson(power, meterSeries(15_000), { since: at(15, 50, 0), failures }).gaps
    expect(gaps).toHaveLength(1)
    expect(gaps[0]).toMatchObject({ from: down, to: back, cause: { kind: "device-failing", since: at(15, 58, 10) } })
  })

  it("reads a stretch without a read of a point on change of value as no change while its device answered", () => {
    const heatPump: PointInfo = {
      ...power,
      device: "heat-pump",
      id: "supply-temp",
      name: "Supply temperature",
      unit: "unit:DEG_C",
      source: "analog-input 1 · present-value",
      read: "on change of value where the device supports it, polled every 5 s otherwise",
      cov: true
    }
    const quiet: HistorySeries = {
      ...series,
      device: "heat-pump",
      point: "supply-temp",
      live: true,
      to: at(12, 14, 0)
    }
    expect(formatSeries(heatPump, quiet, now, { cov: true })).toEqual([
      "heat-pump/supply-temp (Supply temperature, °C): 1 min buckets from the per-minute rollups",
      "  12:10:00  avg 12.4 °C  min 12.1  max 12.9  (12 reads)",
      "  12:11:00  no change for 2 min, until 12:13:00 (it comes on change of value)",
      "  12:13:00  3 °C  (1 read)"
    ])
    expect(seriesJson(heatPump, quiet, { cov: true }).gaps).toEqual([
      {
        from: at(12, 11, 0),
        to: at(12, 13, 0),
        emptyFrom: at(12, 11, 0),
        emptyTo: at(12, 13, 0),
        cause: { kind: "no-change" }
      }
    ])
    // A stretch with no read before it in the range may be from before the gateway read the point at all.
    const late = { ...quiet, buckets: quiet.buckets.slice(1) }
    expect(formatSeries(heatPump, late, now, { cov: true })[1]).toContain(
      "no read in this range before 12:13:00 (it comes on change of value: no change until then, or the point was added then)"
    )
    expect(formatSeries(heatPump, { ...quiet, buckets: [] }, now, { cov: true }).at(-1)).toBe(
      "  no reads in this range: it comes on change of value, so no change while its device answered"
    )
    // While its device failed, that stretch is the failure's; before it, the point only had nothing new.
    const failures = [{ from: at(12, 11, 30), to: at(12, 13, 0), error: "timed out" }]
    expect(formatSeries(heatPump, quiet, now, { cov: true, failures }).slice(2, 4)).toEqual([
      "  12:11:00  no change for 30 s, until 12:11:30 (it comes on change of value)",
      "  12:11:30  no reads for 1 min 30 s, until 12:13:00: heat-pump failing: timed out"
    ])
  })

  it("splits a gap of a point on change of value at the failure: no change before and after, the outage between", () => {
    // The walk's heat pump: its compressor last changed at 18:31:43, the device's data stopped at 18:33:07 (called
    // failing at 18:33:15), it answered again at 18:35:20, and the point came again with its first read then.
    const { unit: _unit, ...unitless } = power
    const compressor: PointInfo = {
      ...unitless,
      device: "heat-pump",
      id: "compressor-running",
      name: "Compressor running",
      cov: true
    }
    const bucket = oneRead
    const quiet: HistorySeries = {
      device: "heat-pump",
      point: "compressor-running",
      from: at(18, 30, 0),
      to: at(18, 37, 0),
      stepMs: 60_000,
      resolution: "read",
      live: true,
      buckets: [bucket(at(18, 31, 0), at(18, 31, 43)), bucket(at(18, 35, 0), at(18, 35, 20))]
    }
    const failures = [{ from: at(18, 33, 15), to: at(18, 35, 20), error: "timed out", lastReadAt: at(18, 33, 7) }]
    const context = { cov: true, failures }
    const gaps = seriesJson(compressor, quiet, context).gaps
    expect(gaps.filter((gap) => gap.emptyFrom === at(18, 32, 0))).toEqual([
      {
        from: at(18, 31, 43),
        to: at(18, 33, 7),
        emptyFrom: at(18, 32, 0),
        emptyTo: at(18, 35, 0),
        cause: { kind: "no-change" }
      },
      {
        from: at(18, 33, 7),
        to: at(18, 35, 20),
        emptyFrom: at(18, 32, 0),
        emptyTo: at(18, 35, 0),
        cause: { kind: "device-failing", since: at(18, 33, 15), error: "timed out" }
      }
    ])
    const lines = formatSeries(compressor, quiet, at(18, 37, 0), context)
    expect(lines).toContain("  18:33:07  no reads for 2 min 13 s, until 18:35:20: heat-pump failing: timed out")
    expect(lines).toContain("  18:31:43  no change for 1 min 24 s, until 18:33:07 (it comes on change of value)")
    // A polled point keeps the whole gap as the failure's.
    expect(seriesJson(power, quiet, { failures }).gaps.find((gap) => gap.emptyFrom === at(18, 32, 0))).toMatchObject({
      from: at(18, 31, 43),
      to: at(18, 35, 20),
      cause: { kind: "device-failing" }
    })
  })

  it("does not call a gap at the end of a live series unwritten: it has every read", () => {
    const live = { ...series, live: true }
    expect(formatSeries(power, live, now).at(-1)).toBe("  12:14:00  no reads since then")
    expect(formatSeries(power, { ...live, from: at(12, 14, 0), buckets: [] }, now).at(-1)).toBe(
      "  no reads in this range"
    )
    expect(
      formatSeries(
        power,
        { ...live, buckets: [...series.buckets, { t: at(12, 14, 0), min: 1, max: 1, avg: 1, count: 1 }] },
        now
      ).at(-1)
    ).toBe("  12:15:00  no read yet in this bucket")
  })

  it("prints a switch as on or off per bucket, then when it switched", () => {
    const fan: PointInfo = { ...power, id: "fan-on", name: "Fan on" }
    const { unit: _unit, ...unitless } = fan
    const switched: HistorySeries = {
      device: "energy-meter",
      point: "fan-on",
      from: at(12, 10, 0),
      to: at(12, 13, 0),
      stepMs: 60_000,
      resolution: "read",
      buckets: [
        { t: at(12, 10, 0), min: 0, max: 0, avg: 0, count: 12 },
        { t: at(12, 11, 0), min: 0, max: 1, avg: 0.25, count: 12 },
        { t: at(12, 12, 0), min: 1, max: 1, avg: 1, count: 1 }
      ],
      changes: {
        list: [
          { t: at(12, 10, 0), value: 0 },
          { t: at(12, 11, 15), value: 1 },
          { t: at(12, 11, 30), value: 0 },
          { t: at(12, 11, 50), value: 1 }
        ],
        truncated: false
      }
    }
    expect(formatSeries(unitless, switched, now, { boolean: true })).toEqual([
      "energy-meter/fan-on (Fan on): 1 min buckets from every read",
      "  12:10:00  off, all 12 reads",
      "  12:11:00  on in 3 of 12 reads",
      "  12:12:00  on  (1 read)",
      "  changes, from every read:",
      "    12:10:00  off at the first read in this range",
      "    12:11:15  switched on",
      "    12:11:30  switched off",
      "    12:11:50  switched on"
    ])
    expect(
      formatSeries(unitless, { ...switched, changes: { list: switched.changes?.list ?? [], truncated: true } }, now, {
        boolean: true
      }).at(-1)
    ).toBe("    and more later, see --json or a shorter --since")
    const { changes: _changes, ...older } = switched
    expect(formatSeries(unitless, older, now, { boolean: true }).at(-1)).toBe("  changes: only kept for the last day")
    expect(seriesJson(unitless, switched, { boolean: true })).toMatchObject({
      boolean: true,
      changes: switched.changes
    })
  })

  it("gives --json the API's series with the point's name, unit and gaps", () => {
    expect(seriesJson(power, series)).toMatchObject({
      ...series,
      name: "Active power",
      unit: "unit:KiloW",
      unitLabel: "kW",
      gaps: gapsOf(series)
    })
  })
})

/** A port nothing listens on right now. */
const freePort = Effect.promise(
  () =>
    new Promise<number>((resolve) => {
      const probe = createServer()
      probe.listen(0, "127.0.0.1", () => {
        const address = probe.address()
        probe.close(() => resolve(typeof address === "object" && address !== null ? address.port : 0))
      })
    })
)

describe("against a running status page", () => {
  it.live(
    "names the gateway, refuses the wrong one, and says how to turn the history on",
    () =>
      Effect.gen(function* () {
        const port = yield* freePort
        const config = yield* parseConfig(gatewayJson({ status: { port, webRoot: "/nonexistent" } }))
        const state = makeStatusState(config, makeHealthRegistry(["energy-meter"]), Date.now())
        const ring = makeGatewayEvents(yield* Effect.clockWith(Effect.succeed))
        ring.started("v1", 1)
        const server = yield* serveStatus(
          config.status ?? { bindAddress: "127.0.0.1", port },
          state,
          historyHandler(config, undefined)
        ).pipe(Effect.provide([NodeServices.layer, Layer.succeed(GatewayEvents, ring)]), Effect.forkChild)
        yield* Effect.sleep("300 millis")
        const target = yield* targetOf("ot-gateway.json", config, undefined)
        yield* eventsReport(target, { since: "1h", sinceMs: 3_600_000 })
        const lines = (yield* TestConsole.logLines).map(String)
        expect(lines.find((line) => line.startsWith("plant-1"))).toBe(
          `plant-1/hall-a gateway main at http://127.0.0.1:${port}`
        )

        yield* eventsReport(target, { since: "1h", sinceMs: 3_600_000, json: true })
        expect(JSON.parse(String((yield* TestConsole.logLines).at(-1)))).toMatchObject({
          ok: true,
          timeZone: expect.any(String),
          gatewayStartedLocal: expect.any(String),
          events: [{ type: "gateway-started", atLocal: expect.any(String) }]
        })

        const other = yield* targetOf("other.json", { ...config, id: "second" }, undefined)
        expect((yield* Effect.flip(eventsReport(other, { since: "1h", sinceMs: 3_600_000 })))._tag).toBe(
          "GatewayMismatch"
        )

        const off = yield* Effect.flip(
          historyReport(target, [{ device: "energy-meter" }], { since: "10m", sinceMs: 600_000 })
        )
        expect(off._tag).toBe("HistoryError")
        expect(off.message).toContain('Add "history"')
        const unknown = yield* Effect.flip(
          historyReport(target, [{ device: "meter" }], { since: "10m", sinceMs: 600_000 })
        )
        expect(unknown.message).toContain("no device meter")

        // What went out per topic, since start, and how much reached the broker.
        const power = "v1/plant-1/hall-a/energy-meter/active-power"
        for (let sent = 0; sent < 3; sent++) {
          state.recordPublish(power, `{"value":${sent},"ts":1}`, { retained: false, at: Date.now() })
        }
        state.recordDelivered(power)
        state.recordDelivered(power)
        state.recordPublish(`${power}/$meta`, `{"name":"Active power"}`, { retained: true, at: Date.now() })
        // The broker was away for it: retained, so not buffered, and no loss.
        state.recordUnsent(`${power}/$meta`, "notSent")
        state.recordPublish("v1/plant-1/hall-a/energy-meter/voltage", `{"value":230,"ts":1}`, {
          retained: false,
          at: Date.now()
        })
        yield* messagesReport(target, [{ device: "energy-meter", point: "active-power" }])
        const report = String((yield* TestConsole.logLines).at(-1)).split("\n")
        expect(report[0]).toMatch(/^plant-1\/hall-a gateway main at .*: messages per topic since it started at /)
        expect(report[1]).toMatch(
          /^ {2}energy-meter\/active-power {8}3 sent, 2 reached the broker \(1 waiting for the broker\), {2}last \S+ {2}\{"value":2,"ts":1\}$/
        )
        expect(report[2]).toMatch(
          /^ {2}energy-meter\/active-power\/\$meta {2}1 sent, 0 reached the broker \(1 not sent while the broker was away: retained, not buffered, the latest goes out on reconnect\),/
        )
        // Its publish mode, from the point catalog, instead of the JSON cut short; and why the counts run since start.
        expect(report[2]).toMatch(/retained {2}publish: every read$/)
        // The topics listed, added up.
        expect(report[3]).toBe(
          "  total: 4 sent (3 values, 1 $meta, 0 health), 2 reached the broker (1 waiting for the broker; 1 not sent while the broker was away: retained, not buffered, the latest goes out on reconnect)"
        )
        expect(report.at(-1)).toBe("  (since the gateway started; --since 10m counts the last minutes, up to 60m back)")
        // The last minutes only, over the window endpoint: the same counts here, all sent within this minute.
        yield* messagesReport(target, [{ device: "energy-meter", point: "active-power" }], {
          since: "5m",
          sinceMs: 300_000
        })
        const recent = String((yield* TestConsole.logLines).at(-1)).split("\n")
        expect(recent[0]).toMatch(/: messages per topic in the last 5m, since it started at /)
        expect(recent[1]).toMatch(/3 sent, 2 reached the broker/)
        expect(recent[3]).toBe(
          "  total: 4 sent (3 values, 1 $meta, 0 health), 2 reached the broker (1 waiting for the broker; 1 not sent while the broker was away: retained, not buffered, the latest goes out on reconnect)"
        )
        expect(recent).toHaveLength(4)
        yield* messagesReport(target, [], { json: true, since: "5m", sinceMs: 300_000 })
        expect(JSON.parse((yield* TestConsole.logLines).map(String).at(-1) ?? "")).toMatchObject({
          window: { from: expect.any(Number), to: expect.any(Number) },
          totals: { values: 4, meta: 1, health: 0, other: 0, all: 5, delivered: 2, waiting: 2, notSent: 1, lost: 0 }
        })
        yield* messagesReport(target, [], { json: true })
        const json: unknown = JSON.parse((yield* TestConsole.logLines).map(String).at(-1) ?? "")
        expect(json).toMatchObject({
          ok: true,
          // The CLI's own: the machine's zone, and each time also as a local ISO string.
          timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          nowLocal: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{2}:\d{2}$/),
          since: expect.any(Number),
          sinceLocal: expect.any(String),
          totals: { values: 4, meta: 1, health: 0, other: 0, all: 5, delivered: 2, waiting: 2, notSent: 1, lost: 0 },
          messages: [{ publish: "every read" }, { publish: "every read" }, { count: 1 }]
        })
        yield* Fiber.interrupt(server)
      }).pipe(Effect.provide([TestConsole.layer, NodeServices.layer])),
    // A real server and several HTTP round trips: a slow CI runner took over 5 s once.
    20_000
  )
})

describe("failingDeviceLines", () => {
  it("names each failing device under the topics, the selected ones only, as sending no values", () => {
    const checkedAt = Date.UTC(2026, 10, 24, 15, 50)
    const failingSince = checkedAt - 8 * 60_000
    const status = {
      now: checkedAt,
      devices: [
        { id: "energy-meter", status: "failing" as const, failingSince },
        { id: "heat-pump", status: "ok" as const }
      ]
    }
    expect(failingDeviceLines(status, [])).toEqual([
      `  (energy-meter sends no values: failing since ${localTime(failingSince, checkedAt)}; ot-gateway status says why)`
    ])
    expect(failingDeviceLines(status, [{ device: "heat-pump" }])).toEqual([])
  })
})
