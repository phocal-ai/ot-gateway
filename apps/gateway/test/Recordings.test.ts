/**
 * The recordings of buildings as regression tests (`src/RecordingFixture.ts`): every folder in `test/recordings/`,
 * made by `ot-gateway debug fixture` from a shared debug recording, is replayed here on each run.
 *
 * - The codec reads every datagram as it did on site (one it could not read may read now).
 * - Every point of the recording's BACnet devices, read once through the real client and driver against the replayed
 *   devices on an in-memory network under the test clock, gives what `expected.json` says. The test's first run
 *   writes that file; in CI (`CI` set) a fixture without one fails. After a change that is meant to change a result,
 *   run the test with `-u` and read the diff of expected.json.
 */
import { describe, expect, it } from "@effect/vitest"
import { makeMemoryNetwork, parseConfig } from "@ot-gateway/core"
import { Duration, Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { parseLines } from "../src/DebugAnalyze.ts"
import { readOnce, type ReadReport, selectDevices } from "../src/ReadOnce.ts"
import { FIXTURE_FORMAT, fixtureConfig, frameChanges, REPLAY_HOST, trimFrames } from "../src/RecordingFixture.ts"
import { makeReplayer, replayIndex, serveReplay } from "../src/SimulateReplay.ts"

const recordings = fileURLToPath(new URL("./recordings", import.meta.url))
const fixtures = readdirSync(recordings, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .toSorted((a, b) => a.localeCompare(b))

const TIMEOUT = Duration.seconds(30)

/** The read without what changes from run to run or says nothing about the devices: times and durations. */
const comparable = (report: ReadReport) => ({
  ok: report.ok,
  summary: report.summary,
  devices: report.devices.map(({ durationMs: _durationMs, ...device }) => device)
})

/** Every point of the fixture's BACnet devices, read once against its replay, from another host of the network. */
const replayRead = (
  frames: ReadonlyArray<Readonly<Record<string, unknown>>>,
  config: ReturnType<typeof fixtureConfig>
) =>
  Effect.gen(function* () {
    const network = makeMemoryNetwork()
    const socket = yield* network.host(REPLAY_HOST).udp({ address: "0.0.0.0", port: 47_808 })
    const reader = yield* socket.reader
    const writer = yield* socket.writer
    yield* serveReplay(reader, writer, makeReplayer(replayIndex(frames))).pipe(Effect.forkScoped)
    const parsed = yield* parseConfig(JSON.stringify({ ...config, mqtt: { url: "mqtt://127.0.0.1" } }))
    const devices = yield* selectDevices(parsed, [])
    const running = yield* readOnce(parsed, devices, { network: network.host("10.0.0.1"), timeout: TIMEOUT }).pipe(
      Effect.forkChild
    )
    yield* TestClock.adjust(Duration.sum(TIMEOUT, Duration.seconds(1)))
    return yield* Fiber.join(running)
  })

describe("recordings of buildings", () => {
  it("has at least one fixture", () => {
    expect(fixtures.length).toBeGreaterThan(0)
  })

  for (const name of fixtures) {
    const folder = join(recordings, name)
    const manifest = parseLines(readFileSync(join(folder, "manifest.json"), "utf8").replaceAll("\n", " "))[0] ?? {}
    const frames = parseLines(readFileSync(join(folder, "frames.ndjson"), "utf8"))

    describe(`fixture ${name}`, () => {
      it("is a fixture as debug fixture writes one", () => {
        expect(manifest["fixture"]).toBe(FIXTURE_FORMAT)
        // Trimmed already, and pointed at the replay: making it again changes nothing.
        expect(trimFrames(frames)).toEqual(frames)
        expect(fixtureConfig(manifest["config"])).toEqual(manifest["config"])
      })

      it("reads every datagram as the codec read it on site", () => {
        expect(frameChanges(frames)).toEqual([])
      })

      it.effect("reads every point against the replayed devices as expected.json says", () =>
        Effect.gen(function* () {
          const report = yield* replayRead(frames, fixtureConfig(manifest["config"]))
          const text = `${JSON.stringify(comparable(report), null, 2)}\n`
          yield* Effect.promise(() => expect(text).toMatchFileSnapshot(join(folder, "expected.json")))
        })
      )
    })
  }
})
