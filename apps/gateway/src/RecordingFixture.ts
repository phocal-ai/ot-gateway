/**
 * `ot-gateway debug fixture <recording>`: a building's BACnet devices as a regression test. It takes the shared copy
 * of a debug recording (`debug export`, so no site name, address or BACnet text is in it) and writes a fixture folder
 * for `apps/gateway/test/recordings/`, where `test/Recordings.test.ts` replays it on every test run:
 *
 *   manifest.json   the recording's BACnet devices and points (placeholder ids), the gateway's BACnet timing, the
 *                   version that recorded it; nothing else of the manifest
 *   frames.ndjson   the datagrams the replay needs: each distinct request with its first answers
 *                   (`ANSWERS_PER_REQUEST`), every I-Am once, and the datagrams the codec could not read; each with
 *                   what the codec read on site, without its time
 *   expected.json   what `read` made of the devices against the replay; written by the test's first run
 *
 * The test then checks, on every change: the codec still reads every datagram as it did on site (one it could not
 * read may become readable), and reading every point against the replayed devices still gives the same values and
 * the same errors. A bug seen in a building stays fixed once its recording is a fixture.
 */
import { Effect, FileSystem } from "effect"
import { basename, dirname, join, resolve } from "node:path"
import { DebugFailed, parseLines, readManifest } from "./DebugAnalyze.ts"
import { findLeftovers } from "./DebugExport.ts"
import { apduLayout, frameLayout, fromHex, toHex } from "./DebugFrames.ts"
import { frameSummary } from "./DebugRecording.ts"
import { ownFilesOnly } from "./SafeFile.ts"
import { asUnicast, requestKey } from "./SimulateReplay.ts"

/** The fixture folder's format, so a test can tell an old one from a new one. */
export const FIXTURE_FORMAT = 1
/** Answers kept per distinct request: enough for a value that moves and a device that answered differently once. */
export const ANSWERS_PER_REQUEST = 4
/** Datagrams kept that the replay does not need (unreadable ones, unconfirmed ones the gateway sent or received). */
export const OTHER_FRAMES = 50
/** A fixture lives in the repository: one larger than this is trimmed too little to be a test. */
export const MAX_FIXTURE_BYTES = 2 * 1024 * 1024
/**
 * Where the replay answers in the test: the address every BACnet device of a fixture is pointed at. The last /24 of
 * 198.18.0.0/15 (RFC 2544), which `debug export` would hand out only to a site with 512 subnets, so it is never one
 * of a site's addresses nor a placeholder of one.
 */
export const REPLAY_HOST = "198.19.255.254"

/** The fields of a frames.ndjson line that are what the codec read (`frameSummary`), not where or when. */
const SUMMARY_KEYS = [
  "bvlc",
  "networkMessage",
  "apdu",
  "invokeId",
  "service",
  "maxApdu",
  "segment",
  "moreFollows",
  "negative",
  "reason",
  "sourceNetwork",
  "destinationNetwork"
] as const

const summaryOf = (line: Readonly<Record<string, unknown>>) =>
  Object.fromEntries(SUMMARY_KEYS.flatMap((key) => (line[key] === undefined ? [] : [[key, line[key]]])))

/** Unconfirmed service I-Am (clause 21). */
const I_AM = 0

/**
 * The lines of a recording's frames.ndjson a fixture keeps, without their time: each distinct confirmed request
 * (`requestKey`) the first `ANSWERS_PER_REQUEST` times it was sent and the answers to those, every distinct I-Am once,
 * and up to `OTHER_FRAMES` others (unreadable datagrams first, as they are what a codec fix is tested on).
 */
export const trimFrames = (
  frames: ReadonlyArray<Readonly<Record<string, unknown>>>
): ReadonlyArray<Readonly<Record<string, unknown>>> => {
  const sent = new Map<string, number>()
  const kept = new Map<string, boolean>()
  const iAms = new Set<string>()
  const out: Array<Readonly<Record<string, unknown>>> = []
  const others: Array<Readonly<Record<string, unknown>>> = []
  const unreadable: Array<Readonly<Record<string, unknown>>> = []
  for (const frame of frames) {
    const { t: _time, bytes: _bytes, ...line } = frame
    const bytes = typeof line["hex"] === "string" ? fromHex(line["hex"]) : undefined
    if (bytes === undefined) continue
    if (line["unreadable"] !== undefined) {
      unreadable.push(line)
      continue
    }
    const layout = frameLayout(bytes)
    const apdu = layout?.apdu === undefined ? undefined : apduLayout(bytes, layout.apdu)
    if (layout === undefined || apdu === undefined) {
      others.push(line)
      continue
    }
    // The same pairing of request and answer as the replay's (`replayIndex`): the peer, the routed address and the
    // invoke ID.
    const remote = line["direction"] === "out" ? layout.destination : layout.source
    const peer = `${typeof line["peer"] === "string" ? line["peer"] : ""} ${remote ?? ""}`
    const id = apdu.invokeId === undefined ? undefined : `${peer} ${bytes[apdu.invokeId]}`
    if (line["direction"] === "out") {
      const key = requestKey(bytes)
      if (key === undefined || id === undefined) {
        others.push(line)
        continue
      }
      // Per device: two devices asked the same object in the same bytes each keep their own answers.
      const count = sent.get(`${peer} ${key}`) ?? 0
      sent.set(`${peer} ${key}`, count + 1)
      kept.set(id, count < ANSWERS_PER_REQUEST)
      if (count < ANSWERS_PER_REQUEST) out.push(line)
      continue
    }
    if (apdu.kind === "UnconfirmedRequest" && apdu.service !== undefined && bytes[apdu.service] === I_AM) {
      const unicast = asUnicast(bytes)
      const key = unicast === undefined ? undefined : toHex(unicast)
      if (key !== undefined && !iAms.has(key)) {
        iAms.add(key)
        out.push(line)
      }
      continue
    }
    if (id !== undefined && apdu.kind !== "ConfirmedRequest" && kept.has(id)) {
      if (kept.get(id) === true) out.push(line)
      continue
    }
    others.push(line)
  }
  // The others in the order they came, after the pairs: the replay does not need them, the codec check reads them.
  const extra = [...unreadable, ...others].slice(0, OTHER_FRAMES)
  return [...out, ...extra]
}

const sortedEntries = (value: Readonly<Record<string, unknown>>) =>
  Object.entries(value).toSorted(([a], [b]) => a.localeCompare(b))

/** A datagram the codec reads differently now than on site. */
export interface FrameChange {
  readonly line: number
  readonly hex: string
  readonly recorded: Readonly<Record<string, unknown>>
  readonly now: Readonly<Record<string, unknown>>
}

/**
 * Every datagram the codec read on site and reads differently now (`frameSummary` against what the line holds). One it
 * could not read then may read now: that is a fix, not a change.
 */
export const frameChanges = (frames: ReadonlyArray<Readonly<Record<string, unknown>>>): ReadonlyArray<FrameChange> =>
  frames.flatMap((frame, index) => {
    if (frame["unreadable"] !== undefined) return []
    const bytes = typeof frame["hex"] === "string" ? fromHex(frame["hex"]) : undefined
    if (bytes === undefined) return []
    const now = frameSummary(bytes)
    const recorded = summaryOf(frame)
    const read = summaryOf(now)
    const same =
      now["unreadable"] === undefined && JSON.stringify(sortedEntries(recorded)) === JSON.stringify(sortedEntries(read))
    return same ? [] : [{ line: index + 1, hex: String(frame["hex"]), recorded, now }]
  })

/**
 * The config a fixture keeps: the recording's BACnet devices and their points as the shared copy names them, each
 * pointed at the replay (a routed device keeps its network and MAC, which tell it apart there), and the gateway's
 * BACnet timing. No broker, no other device, nothing the test does not use.
 */
const record = (value: unknown): Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? Object.fromEntries(Object.entries(value)) : {}

export const fixtureConfig = (config: unknown) => {
  const source = record(config)
  const bacnet = record(source["bacnet"])
  const devices = Array.isArray(source["devices"]) ? source["devices"] : []
  return {
    site: typeof source["site"] === "string" ? source["site"] : "site-1",
    building: typeof source["building"] === "string" ? source["building"] : "building-1",
    bacnet: Object.fromEntries(
      ["requestTimeoutMs", "retries"].flatMap((key) => (bacnet[key] === undefined ? [] : [[key, bacnet[key]]]))
    ),
    devices: devices
      .map(record)
      .filter((device) => device["protocol"] === "bacnet-ip")
      .map((device): Readonly<Record<string, unknown>> => ({ ...device, address: REPLAY_HOST }))
  }
}

export interface FixtureReport {
  readonly fixture: string
  readonly from: string
  readonly devices: number
  readonly points: number
  /** Lines of the recording's frames.ndjson, and of the fixture's. */
  readonly frames: { readonly recorded: number; readonly kept: number }
  readonly bytes: number
  /** The site's names that the key next to the recording names and that are still in the fixture. */
  readonly leftovers: ReadonlyArray<string>
  /** The test that replays it, to run once so it writes expected.json. */
  readonly next: string
}

const SHARED_HINT = "make the shared copy first with ot-gateway debug export <recording>, then name it or the recording"

/** The shared copy to make a fixture of: the folder itself when it is one, otherwise `<folder>-shared` beside it. */
const sharedCopyOf = Effect.fn("sharedCopyOf")(function* (folder: string) {
  if (/\.not-ready[/\\]*$/.test(folder)) {
    return yield* new DebugFailed({
      message: `${folder} still holds some of the site's names or addresses (debug export kept it as not ready)`,
      code: "debug-fixture-not-shared",
      hint: "replace the names debug export listed by hand, take .not-ready off the folder's name, then name it"
    })
  }
  const manifest = yield* readManifest(folder)
  if (typeof manifest["shared"] === "object" && manifest["shared"] !== null) return { folder, manifest }
  const beside = `${folder.replace(/[/\\]+$/, "")}-shared`
  const shared = yield* readManifest(beside).pipe(
    Effect.catchTag("DebugFailed", () =>
      Effect.fail(
        new DebugFailed({
          message: `${folder} is a recording as the site wrote it, with its names and addresses, and has no shared copy beside it`,
          code: "debug-fixture-not-shared",
          hint: SHARED_HINT
        })
      )
    )
  )
  if (typeof shared["shared"] !== "object" || shared["shared"] === null) {
    return yield* new DebugFailed({
      message: `${beside} is not a shared copy`,
      code: "debug-fixture-not-shared",
      hint: SHARED_HINT
    })
  }
  return { folder: beside, manifest: shared }
})

/** The folder of fixtures in the checkout `from` is in, walking up: `apps/gateway/test/recordings`. */
export const fixturesFolder = Effect.fn("fixturesFolder")(function* (from: string) {
  const fs = yield* FileSystem.FileSystem
  let at = resolve(from)
  for (;;) {
    if (yield* fs.exists(join(at, "apps", "gateway", "test"))) return join(at, "apps", "gateway", "test", "recordings")
    const up = dirname(at)
    if (up === at) return undefined
    at = up
  }
})

/** A fixture's folder name: lower case letters, digits and dashes. */
export const fixtureName = (name: string) =>
  name
    .toLowerCase()
    .replace(/-shared$/, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")

/** Write the fixture of the recording in `folder` (or its shared copy) to `output`. */
export const makeFixture = Effect.fn("makeFixture")(function* (
  folder: string,
  options: { readonly output?: string; readonly name?: string; readonly cwd?: string; readonly key?: string }
) {
  const fs = yield* FileSystem.FileSystem
  const { folder: shared, manifest } = yield* sharedCopyOf(folder)
  const name = fixtureName(options.name ?? basename(shared))
  if (name === "") {
    return yield* new DebugFailed({
      message: "the fixture needs a name of letters and digits",
      code: "debug-fixture-name",
      hint: "name it after what it shows, with --name, such as --name rpm-abort-on-one-object"
    })
  }
  const parent = options.output === undefined ? yield* fixturesFolder(options.cwd ?? process.cwd()) : undefined
  const target = options.output ?? (parent === undefined ? undefined : join(parent, name))
  if (target === undefined) {
    return yield* new DebugFailed({
      message:
        "this folder is not in a checkout of ot-gateway, so there is no apps/gateway/test/recordings to write to",
      code: "debug-fixture-where",
      hint: "run it from a checkout, or name the folder with --output"
    })
  }
  if (yield* fs.exists(target)) {
    return yield* new DebugFailed({
      message: `${target} is there already: nothing was written`,
      code: "debug-fixture-exists",
      hint: "remove it to make it again, or give the new one another --name"
    })
  }

  const config = fixtureConfig(manifest["config"])
  if (config.devices.length === 0) {
    return yield* new DebugFailed({
      message: `${shared} has no BACnet device in its config: there is nothing to replay`,
      code: "debug-fixture-empty",
      hint: "a fixture is made of a recording of BACnet devices: ot-gateway run --debug with at least one"
    })
  }
  const recorded = parseLines(
    yield* ownFilesOnly(fs)
      .readFileString(join(shared, "frames.ndjson"))
      .pipe(
        Effect.catchTag("PlatformError", () =>
          Effect.fail(
            new DebugFailed({
              message: `${shared} has no readable frames.ndjson: there is nothing to replay`,
              code: "debug-fixture-empty",
              hint: "make the shared copy again with ot-gateway debug export <recording>"
            })
          )
        )
      )
  )
  const frames = trimFrames(recorded)
  if (!frames.some((line) => line["direction"] === "in" && line["invokeId"] !== undefined)) {
    return yield* new DebugFailed({
      message: `${shared} holds no answer to a request of the gateway: there is nothing to replay`,
      code: "debug-fixture-empty",
      hint: "record a run in which the devices answered: ot-gateway run --debug"
    })
  }

  // The key back to the site's names: every one of them is looked for in the fixture, so without it nothing is written.
  const keyPath = options.key ?? join(shared.replace(/[/\\]+$/, "").replace(/-shared$/, ""), "export-map.json")
  const key = yield* ownFilesOnly(fs)
    .readFileString(keyPath)
    .pipe(
      Effect.catchTag("PlatformError", () =>
        Effect.fail(
          new DebugFailed({
            message: `no key to the site's names at ${keyPath}, so the fixture cannot be checked for them: nothing was written`,
            code: "debug-fixture-no-key",
            hint: "name the recording's export-map.json with --key (debug export writes it into the recording)"
          })
        )
      )
    )
  const map = parseLines(key.replaceAll("\n", " "))[0] ?? {}
  const originals = [
    ...Object.values(typeof map["names"] === "object" && map["names"] !== null ? map["names"] : {}),
    ...Object.values(typeof map["addresses"] === "object" && map["addresses"] !== null ? map["addresses"] : {})
  ].filter((value): value is string => typeof value === "string")
  const framesText = frames.map((line) => `${JSON.stringify(line)}\n`).join("")
  const manifestText = `${JSON.stringify(
    {
      fixture: FIXTURE_FORMAT,
      recordedWith: typeof manifest["version"] === "string" ? manifest["version"] : "unknown",
      note: "A shared debug recording (debug export) as a regression test: see apps/gateway/src/RecordingFixture.ts.",
      config
    },
    null,
    2
  )}\n`
  const bytes = Buffer.byteLength(framesText) + Buffer.byteLength(manifestText)
  if (bytes > MAX_FIXTURE_BYTES) {
    return yield* new DebugFailed({
      message: `the fixture would be ${Math.round(bytes / 1024)} KB, more than ${MAX_FIXTURE_BYTES / 1024 / 1024} MB: too much for the repository`,
      code: "debug-fixture-too-large",
      hint: "record a shorter run with only the devices that show the bug, then export it again"
    })
  }

  yield* fs.makeDirectory(target, { recursive: true })
  yield* fs.writeFileString(join(target, "manifest.json"), manifestText)
  yield* fs.writeFileString(join(target, "frames.ndjson"), framesText)

  const leftovers = yield* findLeftovers(target, ["manifest.json", "frames.ndjson"], originals)
  if (leftovers.length > 0) {
    yield* fs.remove(target, { recursive: true })
    return yield* new DebugFailed({
      message: `the fixture held ${leftovers.length} of the site's names or addresses, so it was not kept`,
      code: "debug-fixture-leftovers",
      hint: "ot-gateway debug export --json on the recording names them: export it again, and check the copy before it goes"
    })
  }

  const report: FixtureReport = {
    fixture: target,
    from: shared,
    devices: config.devices.length,
    points: config.devices.reduce(
      (sum, device) => sum + (Array.isArray(device["points"]) ? device["points"].length : 0),
      0
    ),
    frames: { recorded: recorded.length, kept: frames.length },
    bytes,
    leftovers,
    next:
      options.output === undefined
        ? "pnpm --filter @ot-gateway/gateway exec vitest run test/Recordings.test.ts"
        : `move ${target} into apps/gateway/test/recordings/ of a checkout, then run pnpm --filter @ot-gateway/gateway exec vitest run test/Recordings.test.ts there`
  }
  return report
})

/** The fixture as a person reads it. */
export const formatFixture = (report: FixtureReport) =>
  [
    `Fixture: ${report.fixture}`,
    `  from ${report.from}: ${report.devices} BACnet devices, ${report.points} points, ${report.frames.kept} of ${report.frames.recorded} datagrams kept (${Math.round(report.bytes / 1024)} KB)`,
    "",
    "Next, in the checkout:",
    `  ${report.next}   (replays it and writes expected.json)`,
    "  Read expected.json: what read made of each point against the recorded devices. Then commit the folder."
  ].join("\n")
