/**
 * The config editor's save outlives the request that started it: a slow apply that fails still puts the previous
 * text back into the file, even when the request gave up or was interrupted.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { describe, expect, it } from "@effect/vitest"
import { ConfigApplyFailed, type ConfigChange } from "@ot-gateway/api"
import { parseConfig } from "@ot-gateway/core"
import { Effect, FileSystem, Fiber, Queue } from "effect"
import { TestClock } from "effect/testing"
import { etagOf } from "../src/ConfigStore.ts"
import { makeConfigEditor, pageIssues } from "../src/ConfigEditor.ts"
import { makePageSecrets } from "../src/PageSecrets.ts"

const configText = (site: string) =>
  `${JSON.stringify({ site, building: "b", mqtt: { url: "mqtt://127.0.0.1:1883" }, devices: [] }, null, 2)}\n`

const oldText = configText("old")
const newText = configText("new")

const change: ConfigChange = { summary: "gateway: site", changes: ["gateway: site"], restartNeeded: [] }

/** An editor on a temporary file holding `oldText`, whose apply sleeps a minute, then fails or succeeds. */
const setup = (outcome: "fail" | "succeed") =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped()
    const path = `${directory}/ot-gateway.json`
    yield* fs.writeFileString(path, oldText)
    const runningConfig = yield* parseConfig(oldText)
    const editor = yield* makeConfigEditor({
      file: { path, resolve: (config) => config },
      bindAddress: "127.0.0.1",
      running: () => runningConfig,
      secrets: yield* makePageSecrets({ configPath: path }),
      apply: () =>
        Effect.sleep("60 seconds").pipe(
          Effect.flatMap(() =>
            outcome === "fail"
              ? Effect.fail(new ConfigApplyFailed({ message: "did not start" }))
              : Effect.succeed(change)
          )
        )
    })
    const read = fs.readFileString(path)
    return { editor, read }
  })

/** The file system is real, so wait in real time (up to 5 s) until the file holds `expected`. */
const untilFileHolds = (read: Effect.Effect<string, unknown>, expected: string) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 200; attempt++) {
      if ((yield* read) === expected) return
      yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 25)))
    }
    expect(yield* read).toBe(expected)
  })

describe("ConfigEditor.save", () => {
  it.effect("puts the previous text back when a slow apply fails after the request gave up", () =>
    Effect.gen(function* () {
      const { editor, read } = yield* setup("fail")
      const request = yield* Effect.forkChild(editor.save(newText, etagOf(oldText)))
      yield* untilFileHolds(read, newText)
      yield* TestClock.adjust("26 seconds")
      const error = yield* Fiber.join(request).pipe(Effect.flip)
      expect(error._tag).toBe("ConfigApplyFailed")
      expect(error.message).toContain("still applying")
      expect(yield* read).toBe(newText)
      yield* TestClock.adjust("40 seconds")
      yield* untilFileHolds(read, oldText)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("puts the previous text back when the request is interrupted", () =>
    Effect.gen(function* () {
      const { editor, read } = yield* setup("fail")
      const request = yield* Effect.forkChild(editor.save(newText, etagOf(oldText)))
      yield* untilFileHolds(read, newText)
      yield* TestClock.adjust("1 second")
      yield* Fiber.interrupt(request)
      yield* TestClock.adjust("70 seconds")
      yield* untilFileHolds(read, oldText)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("keeps the new text when a slow apply succeeds", () =>
    Effect.gen(function* () {
      const { editor, read } = yield* setup("succeed")
      yield* Effect.forkChild(editor.save(newText, etagOf(oldText)))
      yield* untilFileHolds(read, newText)
      yield* TestClock.adjust("70 seconds")
      yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 200)))
      expect(yield* read).toBe(newText)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  // test/tla/config-save OneApplyAtATime: the editor's permit holds a second save back, the gateway's queue aside.
  it.effect("applies a second save only once the first apply has ended", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped()
      const path = `${directory}/ot-gateway.json`
      yield* fs.writeFileString(path, oldText)
      const runningConfig = yield* parseConfig(oldText)
      const applies = { now: 0, most: 0, sites: [] as Array<string> }
      // The file system is real and the clock is not: the test moves the clock only once an apply said where it is.
      const steps = yield* Queue.unbounded<string>()
      const editor = yield* makeConfigEditor({
        file: { path, resolve: (config) => config },
        bindAddress: "127.0.0.1",
        running: () => runningConfig,
        secrets: yield* makePageSecrets({ configPath: path }),
        // An apply that takes a minute and has no queue of its own, so only the editor keeps two apart.
        apply: (config) =>
          Effect.gen(function* () {
            applies.now += 1
            applies.most = Math.max(applies.most, applies.now)
            applies.sites.push(config.site)
            yield* Queue.offer(steps, `${config.site} started`)
            yield* Effect.sleep("60 seconds")
            applies.now -= 1
            yield* Queue.offer(steps, `${config.site} ended`)
            return change
          })
      })
      const read = fs.readFileString(path)
      const laterText = configText("later")

      yield* Effect.forkChild(editor.save(newText, etagOf(oldText)))
      expect(yield* Queue.take(steps)).toBe("new started")
      // A second tab saves over what the first wrote, while the first is still being applied.
      yield* Effect.forkChild(editor.save(laterText, etagOf(newText)))
      // Without the permit it would write the file now, in real time: no signal says that a write did not happen.
      yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 200)))
      expect(yield* read).toBe(newText)
      expect(applies).toMatchObject({ now: 1, sites: ["new"] })

      yield* TestClock.adjust("60 seconds")
      expect(yield* Queue.take(steps)).toBe("new ended")
      expect(yield* Queue.take(steps)).toBe("later started")
      expect(yield* read).toBe(laterText)
      yield* TestClock.adjust("60 seconds")
      expect(yield* Queue.take(steps)).toBe("later ended")
      expect(applies).toEqual({ now: 0, most: 1, sites: ["new", "later"] })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )
})

const mqttConfig = (mqtt: Record<string, unknown>) =>
  parseConfig(JSON.stringify({ site: "s", building: "b", mqtt: { url: "mqtt://h:1883", ...mqtt }, devices: [] }))

describe("pageIssues without a password", () => {
  it.effect("lets the usual variable come back by name while its password is set (Undo), and no other", () =>
    Effect.gen(function* () {
      const without = yield* mqttConfig({})
      const usual = yield* mqttConfig({ username: "u", passwordEnv: "MQTT_PASSWORD" })
      const other = yield* mqttConfig({ username: "u", passwordEnv: "OT_GATEWAY_EDIT_TOKEN" })
      expect(pageIssues(usual, without, false, true)).toEqual([])
      expect(pageIssues(usual, without)[0]?.message).toMatch(/needs its password/)
      expect(pageIssues(without, usual)).toEqual([])
      expect(pageIssues(other, without, false, true)[0]?.message).toMatch(/no password variable/)
      expect(pageIssues(usual, other)[0]?.message).toMatch(/OT_GATEWAY_EDIT_TOKEN/)
    })
  )
})
