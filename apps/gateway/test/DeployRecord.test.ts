import * as NodeServices from "@effect/platform-node/NodeServices"
import { describe, expect, it } from "@effect/vitest"
import { Effect, Option } from "effect"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { lastLogEntry } from "../src/Deploy.ts"
import { DEPLOY_FILE, DEPLOY_RECORD_FRESH_MS, readDeployRecord, writeDeployRecord } from "../src/DeployRecord.ts"
import { deployText } from "../src/StatusReport.ts"

const startedAt = 1_800_000_000_000
const time = () => "08:13"

describe("the deploy record", () => {
  it.effect("is told by the release it names, while it is fresh", () =>
    Effect.gen(function* () {
      const file = join(mkdtempSync(join(tmpdir(), "otg-deploy-")), DEPLOY_FILE)
      yield* writeDeployRecord(file, { by: "upgrade", from: "v0.26.1", to: "v0.27.0", at: startedAt - 5_000 })
      // The image reports its version without the v.
      expect(Option.getOrUndefined(yield* readDeployRecord(file, "0.27.0", startedAt))).toMatchObject({
        by: "upgrade",
        from: "v0.26.1"
      })
      // Another release, or a restart long after, does not tell it.
      expect(Option.isNone(yield* readDeployRecord(file, "0.26.1", startedAt))).toBe(true)
      expect(Option.isNone(yield* readDeployRecord(file, "0.27.0", startedAt + DEPLOY_RECORD_FRESH_MS))).toBe(true)
      // The first run after the upgrade told it; a restart minutes later, whose run before started after it, does not.
      expect(Option.isSome(yield* readDeployRecord(file, "0.27.0", startedAt, startedAt - 60_000))).toBe(true)
      expect(Option.isNone(yield* readDeployRecord(file, "0.27.0", startedAt + 300_000, startedAt))).toBe(true)
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("is none when the file is missing or not a record", () =>
    Effect.gen(function* () {
      const directory = mkdtempSync(join(tmpdir(), "otg-deploy-"))
      expect(Option.isNone(yield* readDeployRecord(join(directory, DEPLOY_FILE), "0.27.0", startedAt))).toBe(true)
      writeFileSync(join(directory, DEPLOY_FILE), "{")
      expect(Option.isNone(yield* readDeployRecord(join(directory, DEPLOY_FILE), "0.27.0", startedAt))).toBe(true)
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("costs nothing but itself when it cannot be written", () =>
    writeDeployRecord(join(tmpdir(), "otg-no-such-folder", "x", DEPLOY_FILE), {
      by: "upgrade",
      from: "v0.26.1",
      to: "v0.27.0",
      at: startedAt
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it("reads as what started the release", () => {
    expect(deployText({ by: "upgrade", from: "v0.26.1", to: "v0.27.0", at: startedAt }, time)).toBe(
      "; upgraded from v0.26.1 at 08:13"
    )
    expect(
      deployText(
        { by: "rollback", from: "v0.27.0", to: "v0.26.1", at: startedAt, reason: "no values within 2 min" },
        time
      )
    ).toBe("; back on v0.26.1 at 08:13 after v0.27.0 failed: no values within 2 min")
    expect(deployText({ by: "recovery", from: "v0.27.0", to: "v0.26.1", at: startedAt }, time)).toBe(
      "; back on v0.26.1 at 08:13: an upgrade to v0.27.0 was stopped halfway"
    )
  })
})

describe("the gateway's last words after a failed upgrade", () => {
  it("are its last warning or error, its annotations on one line", () => {
    const log = [
      "[07:40:02.113] ERROR (#14): broker unreachable {",
      "  url: 'mqtt://127.0.0.1:1883'",
      "}",
      "[07:40:03.000] INFO (#1): waiting"
    ].join("\n")
    expect(lastLogEntry(log)).toBe("ERROR: broker unreachable { url: 'mqtt://127.0.0.1:1883' }")
  })

  it("are its last entry when nothing went wrong in the tail", () => {
    expect(lastLogEntry("[07:40:03.000] INFO (#1): waiting {\n  devices: 1\n}\n")).toBe("INFO: waiting { devices: 1 }")
    // A device's name or a topic with an escape in it is printed with ? in its place.
    expect(lastLogEntry("[07:40:03.000] WARN (#1): device \u001b]0;owned\u0007 failing\n")).toBe(
      "WARN: device ?]0;owned? failing"
    )
  })

  it("are the last line that says something in a log of other lines, never a lone brace", () => {
    expect(lastLogEntry("boom\n}\n\n")).toBe("boom")
    expect(lastLogEntry("}\n")).toBeUndefined()
    expect(lastLogEntry("")).toBeUndefined()
  })

  it("are words without the colors a terminal gets", () => {
    expect(lastLogEntry("\u001b[22m[07:40:02.113] WARN (#3): slow { ms: \u001b[33m900\u001b[39m }")).toBe(
      "WARN: slow { ms: 900 }"
    )
  })

  it("are cut at 300 characters", () => {
    expect(lastLogEntry(`[07:40:02.113] ERROR (#1): ${"x".repeat(400)}`)?.length).toBe(300)
  })
})
