/** The simulation's file system (`sim/Files.ts`) against the real one: the same calls, the same file. */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { expect, it } from "@effect/vitest"
import { Effect, FileSystem } from "effect"
import { join } from "node:path"
import { synchronousFiles } from "./sim/Files.ts"

/** A handle that reads, writes where the read ended, seeks back and writes again; then one that appends. */
const editInPlace = Effect.fn("editInPlace")(function* (fs: FileSystem.FileSystem, path: string) {
  const bytes = (text: string) => new TextEncoder().encode(text)
  yield* fs.writeFileString(path, "0123456789")
  yield* Effect.scoped(
    Effect.gen(function* () {
      const file = yield* fs.open(path, { flag: "r+" })
      yield* file.read(new Uint8Array(4))
      yield* file.writeAll(bytes("XX"))
      yield* file.seek(1n, "start")
      yield* file.write(bytes("Y"))
      yield* file.sync
    })
  )
  yield* Effect.scoped(Effect.flatMap(fs.open(path, { flag: "a" }), (file) => file.writeAll(bytes("!"))))
  const missing = yield* Effect.flip(fs.readFileString(`${path}.missing`))
  const folder = yield* Effect.flip(fs.readFileString(join(path, "..")))
  return [yield* fs.readFileString(path), missing.reason._tag, folder.reason._tag]
})

it.effect("the simulation's files behave as the real ones", () =>
  Effect.gen(function* () {
    const real = yield* FileSystem.FileSystem
    const directory = yield* real.makeTempDirectoryScoped()
    const simulated = yield* editInPlace(synchronousFiles(), join(directory, "simulated"))
    expect(simulated).toEqual(["0Y23XX6789!", "NotFound", "BadResource"])
    expect(simulated).toEqual(yield* editInPlace(real, join(directory, "real")))
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
)
