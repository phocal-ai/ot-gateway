/**
 * The status page's broker test and a save at the same time: the kept password goes to the broker it was set for only.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { describe, expect, it } from "@effect/vitest"
import { makeMemoryNetwork, parseConfig } from "@ot-gateway/core"
import { Deferred, Effect, Fiber, FileSystem } from "effect"
import { makeConfigEditor } from "../src/ConfigEditor.ts"
import { makePageSecrets } from "../src/PageSecrets.ts"
import { makeSetupTools } from "../src/SetupTools.ts"

const configAt = (host: string) =>
  JSON.stringify({
    site: "home",
    building: "pi",
    mqtt: { url: `mqtt://${host}`, username: "gateway", passwordEnv: "MQTT_PASSWORD" },
    devices: []
  })

describe("the status page's broker test", () => {
  it.effect("does not read the kept password while a save applies", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = `${yield* fs.makeTempDirectoryScoped()}/ot-gateway.json`
      const text = configAt("old.example")
      yield* fs.writeFileString(path, text)
      const running = yield* parseConfig(text)
      const applying = yield* Deferred.make<void>()
      const finish = yield* Deferred.make<void>()
      const editor = yield* makeConfigEditor({
        file: { path, resolve: (config) => config },
        bindAddress: "127.0.0.1",
        running: () => running,
        secrets: yield* makePageSecrets({ configPath: path }),
        apply: () =>
          Deferred.succeed(applying, undefined).pipe(
            Effect.andThen(Deferred.await(finish)),
            Effect.as({ summary: "", changes: [], restartNeeded: [] })
          )
      })
      const network = makeMemoryNetwork().host("10.0.0.1")
      const tools = yield* makeSetupTools({ editor, configPath: path, running: () => running, network })
      const { etag } = yield* editor.file
      const saving = yield* editor.save(configAt("new.example"), etag, "new-password").pipe(Effect.forkChild)
      yield* Deferred.await(applying)
      // The running config still names the old broker, and the kept password is the new one's already.
      const busy = yield* tools.testBroker(text).pipe(Effect.flip)
      expect(busy).toMatchObject({ _tag: "TestBusy", message: expect.stringContaining("save is being applied") })
      yield* Deferred.succeed(finish, undefined)
      yield* Fiber.join(saving)
      expect((yield* tools.testBroker(text)).ok).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )
})
