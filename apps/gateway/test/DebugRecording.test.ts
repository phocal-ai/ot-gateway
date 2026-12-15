import * as NodeServices from "@effect/platform-node/NodeServices"
import { describe, expect, it } from "@effect/vitest"
import { ConfirmedService, encodeFrame } from "@ot-gateway/bacnet"
import { type DatagramRecord, DatagramTap, parseConfig } from "@ot-gateway/core"
import { Effect, FileSystem, References } from "effect"
import * as NetAddress from "effect/net/NetAddress"
import { mkdtempSync, readFileSync, readdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { frameSummary, makeDebugRecording, pcapHeader, pcapRecord, recordingName } from "../src/DebugRecording.ts"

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

  it("says why a datagram could not be read, and keeps going", () => {
    expect(frameSummary(Uint8Array.of(0x81, 0x0a, 0x00))).toHaveProperty("unreadable")
  })
})

describe("recordingName", () => {
  it("is the local date, hour and minute", () => {
    expect(recordingName(new Date(2026, 11, 15, 6, 20, 59).getTime())).toBe("2026-12-15-0620")
  })
})

describe("makeDebugRecording", () => {
  it.effect("writes the manifest, the datagrams, the log, the spans and the metrics, and the totals at the end", () =>
    Effect.gen(function* () {
      const folder = join(mkdtempSync(join(tmpdir(), "debug-recording-")), "debug", "run")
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
            folder,
            config,
            configPath: "ot-gateway.json",
            version: "test",
            hours: 1,
            env: { OTEL_EXPORTER_OTLP_HEADERS: "Authorization=secret", HOME: "/root" }
          })
          yield* recording.record(
            Effect.gen(function* () {
              const tap = yield* DatagramTap
              tap?.(out)
              yield* Effect.logDebug("asked the device").pipe(Effect.annotateLogs({ device: "ahu" }))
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
        expect.objectContaining({ level: "DEBUG", message: "asked the device", annotations: { device: "ahu" } })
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
      expect(manifest).toMatchObject({
        version: "test",
        endedAt: expect.any(String),
        environment: ["OTEL_EXPORTER_OTLP_HEADERS"],
        totals: { datagrams: 1, logLines: 1, spans: 1 }
      })
      // Names only: the value of a variable never reaches the folder.
      expect(readFileSync(join(folder, "manifest.json"), "utf8")).not.toContain("Authorization=secret")
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("stops at its size limit, says so in the manifest, and the gateway's effect still runs", () =>
    Effect.gen(function* () {
      const folder = join(mkdtempSync(join(tmpdir(), "debug-recording-")), "full")
      const config = yield* parseConfig(
        JSON.stringify({ site: "s", building: "b", mqtt: { url: "mqtt://broker" }, devices: [] })
      )
      const result = yield* Effect.scoped(
        Effect.gen(function* () {
          const recording = yield* makeDebugRecording({
            folder,
            config,
            configPath: undefined,
            version: "test",
            hours: 1,
            env: {},
            maxBytes: 200
          })
          return yield* recording.record(
            Effect.gen(function* () {
              const tap = yield* DatagramTap
              for (let index = 0; index < 10; index++) tap?.(out)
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
})
