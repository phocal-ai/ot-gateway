/**
 * `ot-gateway debug fixture`: what a fixture keeps of a shared recording, what it refuses, and the codec check the
 * recordings' test runs (`Recordings.test.ts`).
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseLines } from "../src/DebugAnalyze.ts"
import {
  ANSWERS_PER_REQUEST,
  fixtureConfig,
  fixtureName,
  frameChanges,
  makeFixture,
  REPLAY_HOST,
  trimFrames
} from "../src/RecordingFixture.ts"

const peer = "198.18.0.20:47808"
/** A ReadProperty of analog-input 1's present value (clause 15.5), invoke ID `id`. */
const request = (id: number) => ({
  direction: "out",
  peer,
  hex: `810a001101040005${id.toString(16).padStart(2, "0")}0c0c000000011955`,
  apdu: "ConfirmedRequest",
  invokeId: id,
  service: "ReadProperty",
  maxApdu: 1476
})
/** Its answer: 21.5 as a REAL. */
const answer = (id: number) => ({
  direction: "in",
  peer,
  hex: `810a0017010030${id.toString(16).padStart(2, "0")}0c0c0000000119553e4441ac00003f`,
  apdu: "ComplexAck",
  invokeId: id,
  service: "ReadProperty"
})
const iAm = {
  direction: "in",
  peer,
  hex: "810a001401001000c4020007d12205c491032100",
  apdu: "UnconfirmedRequest",
  service: "IAm"
}

describe("trimFrames", () => {
  it("keeps each request's first answers, an I-Am once and no times", () => {
    const frames = Array.from({ length: 10 }, (_, id) => [
      { t: "2026-12-15T10:00:00.000+01:00", bytes: 17, ...request(id) },
      { t: "2026-12-15T10:00:00.001+01:00", bytes: 22, ...answer(id) },
      iAm
    ]).flat()
    const kept = trimFrames(frames)
    expect(kept.filter((line) => line["direction"] === "out")).toHaveLength(ANSWERS_PER_REQUEST)
    expect(kept.filter((line) => line["apdu"] === "ComplexAck").map((line) => line["invokeId"])).toEqual([0, 1, 2, 3])
    expect(kept.filter((line) => line["service"] === "IAm")).toHaveLength(1)
    expect(kept.some((line) => "t" in line || "bytes" in line)).toBe(false)
    // Trimmed once, it stays as it is.
    expect(trimFrames(kept)).toEqual(kept)
  })

  it("keeps each device's own answers when two devices were asked the same request", () => {
    const other = "198.18.0.21:47808"
    const frames = Array.from({ length: 6 }, (_, id) => [request(id), answer(id)]).flat()
    const theirs = Array.from({ length: 2 }, (_, id) => [
      { ...request(id + 10), peer: other },
      { ...answer(id + 10), peer: other }
    ]).flat()
    const kept = trimFrames([...frames, ...theirs])
    expect(kept.filter((line) => line["peer"] === other && line["direction"] === "in")).toHaveLength(2)
  })

  it("keeps a datagram the codec could not read, for the codec check", () => {
    const broken = { direction: "in", peer, hex: "810a0005ff", unreadable: "NPDU version 255" }
    expect(trimFrames([broken])).toEqual([broken])
  })
})

describe("frameChanges", () => {
  it("is empty while the codec reads each datagram as on site, and names one it reads differently", () => {
    expect(frameChanges([request(1), answer(1), iAm])).toEqual([])
    const changed = frameChanges([{ ...answer(1), service: "ReadPropertyMultiple" }])
    expect(changed).toHaveLength(1)
    expect(changed[0]?.now).toMatchObject({ service: "ReadProperty" })
  })

  it("lets a datagram that was unreadable on site read now", () => {
    expect(frameChanges([{ ...answer(1), apdu: undefined, unreadable: "was a bug" }])).toEqual([])
  })
})

describe("fixtureConfig", () => {
  it("keeps the BACnet devices, pointed at the replay, and the BACnet timing; nothing else", () => {
    const config = fixtureConfig({
      site: "site-1",
      building: "building-1",
      mqtt: { url: "mqtt://user:<redacted>@host:1883" },
      bacnet: { port: 47_809, requestTimeoutMs: 2000, retries: 1 },
      devices: [
        { protocol: "bacnet-ip", id: "device-1", deviceInstance: 10, address: "198.18.0.20", points: [] },
        { protocol: "bacnet-ip", id: "device-2", deviceInstance: 11, address: "198.18.0.1", network: 5, mac: "12" },
        { protocol: "modbus-tcp", id: "device-3", host: "198.18.0.30", points: [] }
      ]
    })
    expect(config).toEqual({
      site: "site-1",
      building: "building-1",
      bacnet: { requestTimeoutMs: 2000, retries: 1 },
      devices: [
        { protocol: "bacnet-ip", id: "device-1", deviceInstance: 10, address: REPLAY_HOST, points: [] },
        { protocol: "bacnet-ip", id: "device-2", deviceInstance: 11, address: REPLAY_HOST, network: 5, mac: "12" }
      ]
    })
  })
})

describe("fixtureName", () => {
  it("is a folder name", () => {
    expect(fixtureName("2026-12-15-062059-shared")).toBe("2026-12-15-062059")
    expect(fixtureName("RPM abort, one object!")).toBe("rpm-abort-one-object")
    expect(fixtureName("!!")).toBe("")
  })
})

/** A recording folder with one read and an I-Am: a shared copy, or as the site wrote it. */
const recording = (shared: boolean) => {
  const parent = mkdtempSync(join(tmpdir(), "fixture-"))
  const folder = join(parent, shared ? "2026-12-15-062059-shared" : "2026-12-15-062059")
  mkdirSync(folder)
  const config = {
    site: shared ? "site-1" : "plaza",
    building: "building-1",
    devices: [
      { protocol: "bacnet-ip", id: shared ? "device-1" : "boiler", deviceInstance: 2001, address: peer, points: [] }
    ]
  }
  writeFileSync(
    join(folder, "manifest.json"),
    JSON.stringify({ version: "1.2.3", config, ...(shared ? { shared: { exportedAt: "x" } } : {}) })
  )
  writeFileSync(
    join(folder, "frames.ndjson"),
    [request(1), answer(1), iAm].map((line) => `${JSON.stringify(line)}\n`).join("")
  )
  // The key `debug export` leaves in the recording beside its shared copy.
  if (shared) {
    const original = folder.replace(/-shared$/, "")
    mkdirSync(original)
    writeFileSync(
      join(original, "export-map.json"),
      JSON.stringify({ names: { "site-1": "plaza", "device-1": "boiler" }, addresses: { "198.18.0.20": "10.4.0.20" } })
    )
  }
  return { parent, folder }
}

describe("makeFixture", () => {
  it.effect("writes the trimmed copy and its config, and names the test that replays it", () =>
    Effect.gen(function* () {
      const { parent, folder } = recording(true)
      const output = join(parent, "fixture")
      const report = yield* makeFixture(folder, { output })
      expect(report).toMatchObject({ devices: 1, frames: { recorded: 3, kept: 3 }, leftovers: [] })
      const manifest = parseLines(readFileSync(join(output, "manifest.json"), "utf8").replaceAll("\n", " "))[0]
      expect(manifest).toMatchObject({ fixture: 1, recordedWith: "1.2.3", config: { site: "site-1" } })
      expect(Object.keys(manifest ?? {})).not.toContain("shared")
      // Not over an earlier one.
      const again = yield* Effect.flip(makeFixture(folder, { output }))
      expect(again).toMatchObject({ code: "debug-fixture-exists" })
      // Written elsewhere, it says where it has to go before the test sees it.
      expect(report.next).toContain("into apps/gateway/test/recordings/")
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("writes nothing without the key to check the fixture against, and takes one named with --key", () =>
    Effect.gen(function* () {
      const { parent, folder } = recording(true)
      // A copy exported somewhere else: no recording beside it.
      const moved = join(parent, "elsewhere")
      renameSync(folder, moved)
      const output = join(parent, "fixture")
      const refused = yield* Effect.flip(makeFixture(moved, { output }))
      expect(refused).toMatchObject({ code: "debug-fixture-no-key" })
      expect(existsSync(output)).toBe(false)
      const key = join(folder.replace(/-shared$/, ""), "export-map.json")
      expect(yield* makeFixture(moved, { output, key })).toMatchObject({ devices: 1, leftovers: [] })
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("writes nothing for a copy with no answer to replay", () =>
    Effect.gen(function* () {
      const { parent, folder } = recording(true)
      writeFileSync(join(folder, "frames.ndjson"), `${JSON.stringify(request(1))}\n`)
      const refused = yield* Effect.flip(makeFixture(folder, { output: join(parent, "fixture") }))
      expect(refused).toMatchObject({ code: "debug-fixture-empty" })
      rmSync(join(folder, "frames.ndjson"))
      const missing = yield* Effect.flip(makeFixture(folder, { output: join(parent, "fixture") }))
      expect(missing).toMatchObject({ code: "debug-fixture-empty" })
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("refuses a recording as the site wrote it, and takes its shared copy beside it", () =>
    Effect.gen(function* () {
      const { parent, folder } = recording(false)
      const refused = yield* Effect.flip(makeFixture(folder, { output: join(parent, "fixture") }))
      expect(refused).toMatchObject({ code: "debug-fixture-not-shared" })
      expect(existsSync(join(parent, "fixture"))).toBe(false)
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("refuses a copy debug export kept as not ready", () =>
    Effect.gen(function* () {
      const { parent, folder } = recording(true)
      const notReady = `${folder}.not-ready`
      renameSync(folder, notReady)
      const refused = yield* Effect.flip(makeFixture(notReady, { output: join(parent, "fixture") }))
      expect(refused).toMatchObject({ code: "debug-fixture-not-shared" })
      expect(existsSync(join(parent, "fixture"))).toBe(false)
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("removes a fixture that still holds a name the recording's key names, and says so", () =>
    Effect.gen(function* () {
      const { parent, folder } = recording(true)
      // The copy kept one name the key says is the site's own.
      writeFileSync(
        join(folder.replace(/-shared$/, ""), "export-map.json"),
        JSON.stringify({ names: { "site-1": "site-1" }, addresses: {} })
      )
      const output = join(parent, "fixture")
      const refused = yield* Effect.flip(makeFixture(folder, { output }))
      expect(refused).toMatchObject({ code: "debug-fixture-leftovers" })
      expect(existsSync(output)).toBe(false)
    }).pipe(Effect.provide(NodeServices.layer))
  )
})
