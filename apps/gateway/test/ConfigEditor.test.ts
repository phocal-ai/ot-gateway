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
import { etagOf, makeConfigStore } from "../src/ConfigStore.ts"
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

/**
 * Wait in real time (up to 2 s) until `ready` holds: the file system is real, so a write lands on its own time. Well
 * under the test's 5 s, so a wait that fails says what it waited for rather than ending in a bare timeout.
 */
const until = (ready: Effect.Effect<boolean, unknown>) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 80; attempt++) {
      if (yield* ready) return true
      yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 25)))
    }
    return false
  })

/**
 * Wait until the slow apply sleeps on the test clock, its minute ending at `APPLY_ENDS`, next to the request's
 * `SAVE_GIVES_UP` (the editor's 25 s apply timeout). The editor writes the file
 * before it applies, so the new text in the file does not mean the apply started: moving the clock before it sleeps
 * would start its minute after the move, and the later moves would never end it.
 */
const APPLY_ENDS = 60_000
const SAVE_GIVES_UP = 25_000
const untilApplying = () =>
  Effect.gen(function* () {
    const clock = yield* TestClock.testClockWith(Effect.succeed)
    const deadlines = () => clock.stateUnsafe().sleeps.map(([deadline]) => deadline)
    const sleeping = yield* until(
      Effect.sync(() => deadlines().includes(APPLY_ENDS) && deadlines().includes(SAVE_GIVES_UP))
    )
    expect(sleeping, "the apply and the request's timeout sleep on the test clock").toBe(true)
  })

/** The file system is real, so wait in real time (up to 2 s) until the file holds `expected`. */
const untilFileHolds = (read: Effect.Effect<string, unknown>, expected: string) =>
  Effect.gen(function* () {
    if (yield* until(Effect.map(read, (text) => text === expected))) return
    expect(yield* read).toBe(expected)
  })

describe("ConfigEditor", () => {
  it.effect("forgets a cut off save the start could not take back, once its config runs", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped()
      const path = `${directory}/ot-gateway.json`
      // A full disk kept the start from putting the old text back, so the gateway runs the new one.
      yield* fs.writeFileString(path, newText)
      yield* fs.writeFileString(`${path}.pending`, JSON.stringify({ etag: etagOf(newText), previous: oldText }))
      const runningConfig = yield* parseConfig(newText)
      yield* makeConfigEditor({
        file: { path, resolve: (config) => config },
        bindAddress: "127.0.0.1",
        running: () => runningConfig,
        secrets: yield* makePageSecrets({ configPath: path }),
        apply: () => Effect.succeed(change)
      })
      // The next restart leaves it alone.
      yield* (yield* makeConfigStore(path)).recoverPending
      expect(yield* fs.readFileString(path)).toBe(newText)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )
})

describe("ConfigEditor.save", () => {
  it.effect("puts the previous text back when a slow apply fails after the request gave up", () =>
    Effect.gen(function* () {
      const { editor, read } = yield* setup("fail")
      const request = yield* Effect.forkChild(editor.save(newText, etagOf(oldText)))
      yield* untilFileHolds(read, newText)
      yield* untilApplying()
      yield* TestClock.adjust("26 seconds")
      const error = yield* Fiber.join(request).pipe(Effect.flip)
      expect(error._tag).toBe("ConfigApplyFailed")
      expect(error.message).toContain("still applying")
      expect(yield* read).toBe(newText)
      yield* TestClock.adjust("40 seconds")
      yield* untilFileHolds(read, oldText)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("refuses a save that serves the page from another folder, and leaves the file as it was", () =>
    Effect.gen(function* () {
      const { editor, read } = yield* setup("succeed")
      const moved = `${JSON.stringify({ ...JSON.parse(oldText), status: { webRoot: "." } }, null, 2)}\n`
      const error = yield* Effect.flip(editor.save(moved, etagOf(oldText)))
      expect(error._tag).toBe("ConfigInvalid")
      expect(error.message).toContain("served from")
      expect(yield* read).toBe(oldText)
      const check = yield* editor.check(moved)
      expect(check.issues.map((issue) => issue.path)).toEqual([["status", "webRoot"]])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("offers Undo after the history was turned off, back to the hand-set path it ran with, and no other", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped()
      const path = `${directory}/ot-gateway.json`
      const withHistory = (history: string) =>
        `${JSON.stringify({ ...JSON.parse(oldText), history: { path: history } }, null, 2)}\n`
      const started = withHistory("/srv/data/history.sqlite")
      // Started with a hand-set history path, then the page turned the history off.
      let running = yield* parseConfig(started)
      const editorFor = (bak: string) =>
        Effect.gen(function* () {
          yield* fs.writeFileString(path, oldText)
          yield* fs.writeFileString(`${path}.bak`, bak)
          return yield* makeConfigEditor({
            file: { path, resolve: (config) => config },
            bindAddress: "127.0.0.1",
            running: () => running,
            secrets: yield* makePageSecrets({ configPath: path }),
            apply: () => Effect.succeed(change)
          })
        })
      const editor = yield* editorFor(started)
      running = yield* parseConfig(oldText)
      expect((yield* editor.previous).available).toBe(true)
      // A .bak naming a path the gateway never ran with is still refused.
      const other = yield* editorFor(withHistory("/etc/passwd"))
      const refused = yield* other.previous
      expect(refused.available).toBe(false)
      expect(refused.reason).toContain("moves a file path")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("puts the previous text back when the request is interrupted", () =>
    Effect.gen(function* () {
      const { editor, read } = yield* setup("fail")
      const request = yield* Effect.forkChild(editor.save(newText, etagOf(oldText)))
      yield* untilFileHolds(read, newText)
      yield* untilApplying()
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
      yield* untilApplying()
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
  it.effect("keeps the variable the gateway runs with, and names no other without its password", () =>
    Effect.gen(function* () {
      const without = yield* mqttConfig({})
      const usual = yield* mqttConfig({ username: "u", passwordEnv: "MQTT_PASSWORD" })
      const other = yield* mqttConfig({ username: "u", passwordEnv: "OT_GATEWAY_EDIT_TOKEN" })
      expect(pageIssues(usual, usual)).toEqual([])
      // Named again after a login was removed: typed again, even while ot-gateway.env still holds it.
      expect(pageIssues(usual, without)[0]?.message).toMatch(/needs its password/)
      expect(pageIssues(usual, without, true)).toEqual([])
      expect(pageIssues(without, usual)).toEqual([])
      expect(pageIssues(other, without)[0]?.message).toMatch(/no password variable/)
      expect(pageIssues(usual, other)[0]?.message).toMatch(/OT_GATEWAY_EDIT_TOKEN/)
    })
  )

  it.effect("cannot send the kept password elsewhere in two saves: a login dropped, then named again there", () =>
    Effect.gen(function* () {
      const running = yield* mqttConfig({ url: "mqtts://broker.site", username: "u", passwordEnv: "MQTT_PASSWORD" })
      const moved = yield* mqttConfig({ url: "mqtts://attacker.example" })
      expect(pageIssues(moved, running)).toEqual([])
      const named = yield* mqttConfig({ url: "mqtts://attacker.example", username: "u", passwordEnv: "MQTT_PASSWORD" })
      expect(pageIssues(named, moved)[0]?.message).toMatch(/needs its password/)
    })
  )

  it.effect("sends the kept password to no other host, and not from mqtts:// to mqtt://, unless it is typed", () =>
    Effect.gen(function* () {
      const at = (url: string) => mqttConfig({ url, username: "u", passwordEnv: "MQTT_PASSWORD" })
      const running = yield* at("mqtts://broker.site:8883")
      // The same host and port, however it is spelled, keeps the password.
      expect(pageIssues(yield* at("mqtts://BROKER.site"), running)).toEqual([])
      expect(pageIssues(yield* at("mqtts://broker.site:8883"), yield* at("mqtts://broker.site"))).toEqual([])
      const elsewhere = pageIssues(yield* at("mqtts://attacker.example:8883"), running)
      expect(elsewhere).toMatchObject([
        { path: ["mqtt", "url"], message: expect.stringMatching(/attacker.example:8883/) }
      ])
      // Another port on the same host is another listener: a local process could take the password there.
      expect(pageIssues(yield* at("mqtts://broker.site:9883"), running)[0]?.path).toEqual(["mqtt", "url"])
      expect(pageIssues(yield* at("mqtt://127.0.0.1:1884"), yield* at("mqtt://127.0.0.1:1883"))).toHaveLength(1)
      const clear = pageIssues(yield* at("mqtt://broker.site:8883"), running)
      expect(clear).toMatchObject([{ path: ["mqtt", "url"], message: expect.stringMatching(/without TLS/) }])
      // Typed into the same request, the password is the one for the new broker: no issue.
      expect(pageIssues(yield* at("mqtts://attacker.example:8883"), running, true)).toEqual([])
      // Another CA or certificate name decides who may answer as the broker: typed again too.
      const withCa = yield* mqttConfig({
        url: "mqtts://broker.site:8883",
        username: "u",
        passwordEnv: "MQTT_PASSWORD",
        tls: { caFile: "attacker-ca.pem", serverName: "attacker.example" }
      })
      expect(pageIssues(withCa, running)[0]?.message).toMatch(/TLS settings/)
      expect(pageIssues(withCa, running, true)).toEqual([])
      // No password at all: nothing to send anywhere.
      expect(pageIssues(yield* mqttConfig({ url: "mqtt://attacker.example" }), running)).toEqual([])
    })
  )
})
