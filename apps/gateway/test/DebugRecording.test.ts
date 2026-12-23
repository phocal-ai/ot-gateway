import * as NodeServices from "@effect/platform-node/NodeServices"
import { describe, expect, it } from "@effect/vitest"
import { vi } from "vitest"
import { ConfirmedService, encodeFrame } from "@ot-gateway/bacnet"
import { type DatagramRecord, DatagramTap, parseConfig } from "@ot-gateway/core"
import { Effect, FileSystem, Logger, References } from "effect"
import { TestClock } from "effect/testing"
import * as NetAddress from "effect/net/NetAddress"
import { mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  frameSummary,
  homeRelative,
  makeDebugRecording,
  pcapHeader,
  pcapRecord,
  recordingLimit,
  recordingName
} from "../src/DebugRecording.ts"
import { MANIFEST_KEYS } from "../src/DebugExport.ts"

const gatewayEnd = NetAddress.inetAddressFromIpStringUnsafe("192.168.1.10", 47_808)
const device = NetAddress.inetAddressFromIpStringUnsafe("192.168.1.20", 47_808)
const readProperty = encodeFrame({
  _tag: "ConfirmedRequest",
  invokeId: 7,
  service: ConfirmedService.ReadProperty,
  maxApdu: 1476,
  segmentedResponseAccepted: false,
  body: Uint8Array.of(0x0c, 0x00, 0x00, 0x00, 0x01, 0x19, 0x55)
})
const out: DatagramRecord = { direction: "out", payload: readProperty, peer: device, local: gatewayEnd }

/** The ones' complement sum over an IPv4 header with its checksum in place: 0 when the checksum is right. */
const headerSum = (header: Uint8Array) => {
  let sum = 0
  for (let index = 0; index < header.length; index += 2) sum += ((header[index] ?? 0) << 8) | (header[index + 1] ?? 0)
  while (sum > 0xffff) sum = (sum & 0xffff) + (sum >>> 16)
  return ~sum & 0xffff
}

describe("pcap", () => {
  it("starts with the classic header and link type IPv4", () => {
    const header = new DataView(pcapHeader().buffer)
    expect(header.getUint32(0, true)).toBe(0xa1b2c3d4)
    expect([header.getUint16(4, true), header.getUint16(6, true)]).toEqual([2, 4])
    expect(header.getUint32(20, true)).toBe(228)
  })

  it("wraps a datagram in IPv4 and UDP headers, from the gateway to the device, with a valid checksum", () => {
    const packet = pcapRecord(out, 1_765_000_000_250) ?? new Uint8Array(0)
    const view = new DataView(packet.buffer)
    expect(view.getUint32(0, true)).toBe(1_765_000_000)
    expect(view.getUint32(4, true)).toBe(250_000)
    expect(view.getUint32(8, true)).toBe(28 + readProperty.length)
    const ip = packet.subarray(16, 36)
    expect(ip[9]).toBe(17)
    expect(Array.from(ip.subarray(12, 16))).toEqual([192, 168, 1, 10])
    expect(Array.from(ip.subarray(16, 20))).toEqual([192, 168, 1, 20])
    expect(headerSum(ip)).toBe(0)
    expect(view.getUint16(36)).toBe(47_808)
    expect(view.getUint16(40)).toBe(8 + readProperty.length)
    expect(packet.subarray(44)).toEqual(readProperty)
  })

  it("turns an answer around: from the device to the gateway", () => {
    const packet = pcapRecord({ ...out, direction: "in" }, 0)
    expect(Array.from(packet?.subarray(28, 32) ?? [])).toEqual([192, 168, 1, 20])
  })
})

describe("frameSummary", () => {
  it("names the APDU, its service and invoke ID", () => {
    expect(frameSummary(readProperty)).toEqual({
      apdu: "ConfirmedRequest",
      invokeId: 7,
      service: "ReadProperty",
      maxApdu: 1476
    })
  })

  it("names a router's network layer message, which has no APDU", () => {
    expect(frameSummary(Uint8Array.of(0x81, 0x0b, 0x00, 0x09, 0x01, 0x80, 0x01, 0x00, 0x05))).toEqual({
      bvlc: "OriginalBroadcastNpdu",
      networkMessage: "I-Am-Router-To-Network"
    })
  })

  it("says why a datagram could not be read, and keeps going", () => {
    expect(frameSummary(Uint8Array.of(0x81, 0x0a, 0x00))).toHaveProperty("unreadable")
  })
})

describe("recordingName", () => {
  it("is the local date and time to the second", () => {
    expect(recordingName(new Date(2026, 11, 15, 6, 20, 59).getTime())).toBe("2026-12-15-062059")
  })
})

describe("recordingLimit", () => {
  it("is the limit asked for, or half the free space when that is less", () => {
    expect(recordingLimit(500, undefined)).toBe(500)
    expect(recordingLimit(500, 2000)).toBe(500)
    expect(recordingLimit(500, 600)).toBe(300)
  })

  it("leaves room for the recordings beside it: debug mode under Compose starts one at every boot", () => {
    expect(recordingLimit(500, 10_000, 1800, 2000)).toBe(200)
    expect(recordingLimit(500, 10_000, 2500, 2000)).toBe(0)
  })
})

const configNamed = (site: string) =>
  parseConfig(JSON.stringify({ site, building: "b", mqtt: { url: "mqtt://broker" }, devices: [] }))

describe("makeDebugRecording", () => {
  it.effect("writes the manifest, the datagrams, the log, the spans and the metrics, and the totals at the end", () =>
    Effect.gen(function* () {
      const parent = join(mkdtempSync(join(tmpdir(), "debug-recording-")), "debug")
      let folder = ""
      const config = yield* parseConfig(
        JSON.stringify({
          site: "s",
          building: "b",
          mqtt: { url: "mqtt://broker:1883" },
          devices: []
        })
      )
      yield* Effect.scoped(
        Effect.gen(function* () {
          const recording = yield* makeDebugRecording({
            parent,
            config,
            configPath: "ot-gateway.json",
            version: "test",
            hours: 1,
            env: { OTEL_EXPORTER_OTLP_HEADERS: "Authorization=secret", HOME: "/root" }
          })
          if (recording === undefined) return yield* Effect.die(new Error("no recording"))
          folder = recording.folder
          yield* recording.record(
            Effect.gen(function* () {
              const tap = yield* DatagramTap
              tap?.(out)
              yield* Effect.logDebug("asked the device").pipe(Effect.annotateLogs({ device: "ahu" }))
              yield* Effect.logDebug("broker at mqtt://user:hunter22@broker:1883")
            }).pipe(
              Effect.withSpan("BACnet.request", { attributes: { "bacnet.service": "read_property" } }),
              // As debug mode runs the gateway.
              Effect.provideService(References.MinimumLogLevel, "Debug")
            )
          )
        })
      )
      expect(readdirSync(folder).toSorted()).toEqual([
        "bacnet.pcap",
        "frames.ndjson",
        "log.ndjson",
        "manifest.json",
        "metrics.ndjson",
        "spans.ndjson"
      ])
      const lines = (file: string) =>
        readFileSync(join(folder, file), "utf8")
          .trim()
          .split("\n")
          .map((line): unknown => JSON.parse(line))
      expect(lines("frames.ndjson")).toEqual([
        expect.objectContaining({ direction: "out", peer: "192.168.1.20:47808", service: "ReadProperty", invokeId: 7 })
      ])
      expect(lines("log.ndjson")).toEqual([
        expect.objectContaining({ level: "DEBUG", message: "asked the device", annotations: { device: "ahu" } }),
        // A URL's login never reaches the folder.
        expect.objectContaining({ message: "broker at mqtt://<redacted>@broker:1883" })
      ])
      expect(lines("spans.ndjson")).toEqual([
        expect.objectContaining({
          name: "BACnet.request",
          outcome: "ok",
          attributes: { "bacnet.service": "read_property" }
        })
      ])
      expect(lines("metrics.ndjson").length).toBeGreaterThan(0)
      expect(readFileSync(join(folder, "bacnet.pcap")).length).toBe(24 + 16 + 28 + readProperty.length)
      const manifest: unknown = JSON.parse(readFileSync(join(folder, "manifest.json"), "utf8"))
      // A key the recorder adds is one debug export knows, or its copy goes without.
      const known: ReadonlyArray<string> = MANIFEST_KEYS
      expect(Object.keys(manifest ?? {}).filter((key) => !known.includes(key))).toEqual([])
      expect(manifest).toMatchObject({
        version: "test",
        endedAt: expect.any(String),
        environment: ["OTEL_EXPORTER_OTLP_HEADERS"],
        totals: { datagrams: 1, logLines: 2, spans: 1 }
      })
      // Names only: the value of a variable never reaches the folder.
      expect(readFileSync(join(folder, "manifest.json"), "utf8")).not.toContain("Authorization=secret")
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("writes through the files it made, and into no folder that is a link", () =>
    Effect.gen(function* () {
      const parent = mkdtempSync(join(tmpdir(), "debug-recording-"))
      const config = yield* configNamed("site")
      const options = { config, configPath: undefined, version: "test", hours: 1, env: {} }
      const mine = join(parent, "mine.txt")
      writeFileSync(mine, "mine")
      yield* Effect.scoped(
        Effect.gen(function* () {
          const recording = yield* makeDebugRecording({ ...options, parent: join(parent, "debug") })
          if (recording === undefined) return yield* Effect.die(new Error("no recording"))
          for (const name of ["log.ndjson", "manifest.json"]) {
            rmSync(join(recording.folder, name))
            symlinkSync(mine, join(recording.folder, name))
          }
          yield* recording.record(Effect.logInfo("a line of the log"))
        })
      )
      expect(readFileSync(mine, "utf8")).toBe("mine")
      symlinkSync(join(parent, "debug"), join(parent, "alias"))
      const linked = yield* Effect.scoped(makeDebugRecording({ ...options, parent: join(parent, "alias") }))
      expect(linked).toBeUndefined()
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("stops at its size limit, says so in the manifest, and the gateway's effect still runs", () =>
    Effect.gen(function* () {
      const parent = mkdtempSync(join(tmpdir(), "debug-recording-"))
      let folder = ""
      const config = yield* parseConfig(
        JSON.stringify({ site: "s", building: "b", mqtt: { url: "mqtt://broker" }, devices: [] })
      )
      const result = yield* Effect.scoped(
        Effect.gen(function* () {
          const recording = yield* makeDebugRecording({
            parent,
            config,
            configPath: undefined,
            version: "test",
            hours: 1,
            env: {},
            maxBytes: 200
          })
          if (recording === undefined) return yield* Effect.die(new Error("no recording"))
          folder = recording.folder
          return yield* recording.record(
            Effect.gen(function* () {
              const tap = yield* DatagramTap
              for (let index = 0; index < 10; index++) tap?.(out)
              for (let index = 0; index < 5; index++) yield* Effect.logInfo("a line of the log")
              return "ran"
            })
          )
        })
      )
      expect(result).toBe("ran")
      const fs = yield* FileSystem.FileSystem
      const manifest: unknown = JSON.parse(yield* fs.readFileString(join(folder, "manifest.json")))
      expect(manifest).toMatchObject({
        full: expect.stringContaining("stopped at 200 bytes"),
        totals: { datagrams: 10, leftOut: expect.any(Number) }
      })
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("keeps recording the log when the datagrams have used up their share, and keeps every config applied", () =>
    Effect.gen(function* () {
      const parent = mkdtempSync(join(tmpdir(), "debug-recording-"))
      const config = yield* configNamed("first-site")
      const later = yield* configNamed("later-site")
      let folder = ""
      yield* Effect.scoped(
        Effect.gen(function* () {
          const recording = yield* makeDebugRecording({
            parent,
            config,
            configPath: undefined,
            version: "test",
            hours: 1,
            env: {},
            maxBytes: 20_000
          })
          if (recording === undefined) return yield* Effect.die(new Error("no recording"))
          folder = recording.folder
          yield* recording.record(
            Effect.gen(function* () {
              const tap = yield* DatagramTap
              for (let index = 0; index < 1000; index++) tap?.(out)
              recording.applied(config)
              recording.applied(later)
              recording.applied(later)
              yield* Effect.logInfo("after the flood")
            })
          )
        })
      )
      const fs = yield* FileSystem.FileSystem
      expect(yield* fs.readFileString(join(folder, "log.ndjson"))).toContain("after the flood")
      const manifest: unknown = JSON.parse(yield* fs.readFileString(join(folder, "manifest.json")))
      expect(manifest).toMatchObject({
        config: { site: "first-site" },
        appliedNames: [{ kind: "site", name: "later-site" }],
        datagramsFull: expect.stringContaining("16000 bytes")
      })
      expect(manifest).not.toHaveProperty("full")
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("gives two runs in the same second folders of their own", () =>
    Effect.gen(function* () {
      const parent = mkdtempSync(join(tmpdir(), "debug-recording-"))
      const config = yield* parseConfig(
        JSON.stringify({ site: "s", building: "b", mqtt: { url: "mqtt://broker" }, devices: [] })
      )
      const start = makeDebugRecording({ parent, config, configPath: undefined, version: "t", hours: 1, env: {} })
      // One instant for both: the wall clock moving to the next second between them gives the second run that
      // second's name instead of `-2`, which is right and not what this checks.
      const instant = Date.now()
      const clock = vi.spyOn(Date, "now").mockReturnValue(instant)
      const folders = yield* Effect.scoped(Effect.all([start, start])).pipe(
        Effect.ensuring(Effect.sync(() => clock.mockRestore()))
      )
      const [first, second] = folders.map((recording) => recording?.folder ?? "")
      expect(first).not.toBe(second)
      expect(second).toBe(`${first}-2`)
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("runs without a recording, and says so once, when its folder cannot be made", () =>
    Effect.gen(function* () {
      const file = join(mkdtempSync(join(tmpdir(), "debug-recording-")), "a-file")
      writeFileSync(file, "")
      const config = yield* parseConfig(
        JSON.stringify({ site: "s", building: "b", mqtt: { url: "mqtt://broker" }, devices: [] })
      )
      const warnings: Array<string> = []
      const recording = yield* Effect.scoped(
        makeDebugRecording({
          parent: join(file, "debug"),
          config,
          configPath: undefined,
          version: "t",
          hours: 1,
          env: {}
        })
      ).pipe(
        Effect.provide(
          Logger.layer([
            Logger.make(({ logLevel, message }) => {
              if (logLevel === "Warn") warnings.push(String(Array.isArray(message) ? message[0] : message))
            })
          ])
        )
      )
      expect(recording).toBeUndefined()
      expect(warnings).toEqual([expect.stringContaining("debug recording off")])
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("stops with one warning when its folder goes away, and the gateway's effect runs on", () =>
    Effect.gen(function* () {
      const parent = mkdtempSync(join(tmpdir(), "debug-recording-"))
      const config = yield* parseConfig(
        JSON.stringify({ site: "s", building: "b", mqtt: { url: "mqtt://broker" }, devices: [] })
      )
      const warnings: Array<string> = []
      const result = yield* Effect.scoped(
        Effect.gen(function* () {
          const recording = yield* makeDebugRecording({
            parent,
            config,
            configPath: undefined,
            version: "t",
            hours: 1,
            env: {}
          })
          if (recording === undefined) return yield* Effect.die(new Error("no recording"))
          rmSync(recording.folder, { recursive: true })
          return yield* recording.record(
            Effect.gen(function* () {
              const tap = yield* DatagramTap
              tap?.(out)
              yield* TestClock.adjust("2 seconds")
              tap?.(out)
              yield* TestClock.adjust("2 seconds")
              return "ran"
            })
          )
        })
      ).pipe(
        Effect.provide(
          Logger.layer([
            Logger.make(({ logLevel, message }) => {
              if (logLevel === "Warn") warnings.push(String(Array.isArray(message) ? message[0] : message))
            })
          ])
        )
      )
      expect(result).toBe("ran")
      expect(warnings).toEqual([expect.stringContaining("debug recording stopped")])
    }).pipe(Effect.provide(NodeServices.layer))
  )
})

describe("homeRelative", () => {
  it("names a folder under the home folder from ~, and leaves any other as it is", () => {
    expect(homeRelative("/Users/someone/site/debug", "/Users/someone")).toBe("~/site/debug")
    expect(homeRelative("/Users/someone2/site", "/Users/someone")).toBe("/Users/someone2/site")
    expect(homeRelative("/etc/ot-gateway/debug", "/Users/someone")).toBe("/etc/ot-gateway/debug")
  })
})
