/**
 * The page's Undo: `previous` names the config from before the last save and what going back changes, and going
 * back is a save of its text, so a second undo brings the change back.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { describe, expect, it } from "@effect/vitest"
import { ConfigApplyFailed } from "@ot-gateway/api"
import { parseConfig } from "@ot-gateway/core"
import { Effect, FileSystem, type Scope } from "effect"
import { describeConfigChange } from "../src/ConfigChange.ts"
import { makeConfigEditor } from "../src/ConfigEditor.ts"
import { makePageSecrets } from "../src/PageSecrets.ts"

const device = {
  id: "meter",
  protocol: "modbus-tcp",
  host: "192.168.1.30",
  points: [{ id: "power", name: "Power", table: "holding", address: 100, dataType: "uint16" }]
}

const configText = (extra: Record<string, unknown> = {}) =>
  `${JSON.stringify({ site: "s", building: "b", mqtt: { url: "mqtt://127.0.0.1:1883" }, devices: [], ...extra }, null, 2)}\n`

const emptyText = configText()
const withDevice = configText({ devices: [device] })
const withBuffer = configText({ devices: [device], buffer: { path: "./buffer.sqlite" } })

/** An editor on a temporary file holding `text`, whose apply swaps the running config at once. */
const setup = (text: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped()
    const path = `${directory}/ot-gateway.json`
    yield* fs.writeFileString(path, text)
    let running = yield* parseConfig(text)
    let failing = false
    const editor = yield* makeConfigEditor({
      file: { path, resolve: (config) => config },
      bindAddress: "127.0.0.1",
      running: () => running,
      secrets: yield* makePageSecrets({ configPath: path }),
      apply: (next) =>
        Effect.suspend(() => {
          if (failing) {
            failing = false
            return Effect.fail(new ConfigApplyFailed({ message: "did not start. The previous config runs again." }))
          }
          const change = describeConfigChange(running, next)
          running = next
          return Effect.succeed(change)
        })
    })
    return { editor, path, fs, failNext: () => void (failing = true) }
  })

const run = <A, E>(effect: Effect.Effect<A, E, NodeServices.NodeServices | Scope.Scope>) =>
  effect.pipe(Effect.scoped, Effect.provide(NodeServices.layer))

describe("ConfigEditor.previous", () => {
  it.effect("has nothing to undo before a save kept a backup", () =>
    run(
      Effect.gen(function* () {
        const { editor } = yield* setup(withDevice)
        const previous = yield* editor.previous
        expect(previous.available).toBe(false)
        expect(previous.reason).toContain("Nothing to undo yet")
        expect(previous.text).toBeUndefined()
      })
    )
  )

  it.effect("names what going back changes, and a save of its text goes back; a second undo brings it back", () =>
    run(
      Effect.gen(function* () {
        const { editor } = yield* setup(withDevice)
        const file = yield* editor.file
        yield* editor.save(withBuffer, file.etag)
        const previous = yield* editor.previous
        expect(previous).toMatchObject({
          available: true,
          text: withDevice,
          changes: ["buffer removed"],
          restartNeeded: []
        })
        expect(previous.etag).toBe((yield* editor.file).etag)

        const undone = yield* editor.save(previous.text ?? "", previous.etag ?? "")
        expect(undone.applied.changes).toEqual(["buffer removed"])
        expect((yield* editor.file).text).toBe(withDevice)

        const again = yield* editor.previous
        expect(again).toMatchObject({ available: true, text: withBuffer, changes: ["buffer added"] })
      })
    )
  )

  it.effect("an undo that does not start can be tried again: the config to go back to is still the backup", () =>
    run(
      Effect.gen(function* () {
        const { editor, failNext } = yield* setup(withDevice)
        yield* editor.save(withBuffer, (yield* editor.file).etag)
        const previous = yield* editor.previous
        failNext()
        const error = yield* editor.save(previous.text ?? "", previous.etag ?? "").pipe(Effect.flip)
        expect(error._tag).toBe("ConfigApplyFailed")
        expect((yield* editor.file).text).toBe(withBuffer)
        expect(yield* editor.previous).toMatchObject({ available: true, text: withDevice, etag: previous.etag })
      })
    )
  )

  it.effect("is refused by the save when the file changed since the page asked", () =>
    run(
      Effect.gen(function* () {
        const { editor, path, fs } = yield* setup(withDevice)
        yield* editor.save(withBuffer, (yield* editor.file).etag)
        const previous = yield* editor.previous
        yield* fs.writeFileString(path, configText({ devices: [device], id: "second" }))
        const error = yield* editor.save(previous.text ?? "", previous.etag ?? "").pipe(Effect.flip)
        expect(error._tag).toBe("ConfigConflict")
      })
    )
  )

  it.effect("does not go back to a backup this release cannot read, or to the same text", () =>
    run(
      Effect.gen(function* () {
        const { editor, path, fs } = yield* setup(withDevice)
        yield* fs.writeFileString(`${path}.bak`, `{"site": "Not A Slug"}`)
        const broken = yield* editor.previous
        expect(broken.available).toBe(false)
        expect(broken.reason).toContain("not a config this release reads")
        yield* fs.writeFileString(`${path}.bak`, withDevice)
        const same = yield* editor.previous
        expect(same).toMatchObject({ available: false, changes: [] })
        expect(same.reason).toContain("the same config")
      })
    )
  )

  it.effect("does not go back to a config that reads the password from another variable", () =>
    run(
      Effect.gen(function* () {
        const { editor, path, fs } = yield* setup(withDevice)
        yield* fs.writeFileString(
          `${path}.bak`,
          configText({ mqtt: { url: "mqtt://127.0.0.1:1883", passwordEnv: "OTHER_PASSWORD" } })
        )
        const previous = yield* editor.previous
        expect(previous.available).toBe(false)
        expect(previous.reason).toContain("mqtt.passwordEnv")
      })
    )
  )

  it.effect("goes back from a file that is not valid now", () =>
    run(
      Effect.gen(function* () {
        const { editor, path, fs } = yield* setup(emptyText)
        yield* fs.writeFileString(`${path}.bak`, withDevice)
        yield* fs.writeFileString(path, "{ not json")
        const previous = yield* editor.previous
        expect(previous.available).toBe(true)
        expect(previous.changes).toEqual([`${path} is not a valid config now`])
      })
    )
  )
})
