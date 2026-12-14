/**
 * Writing a file in one step beside it: a link planted at the name (config/ is the gateway container's too) is
 * replaced, never written through, and a mode asked for is the file's.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { describe, expect, it } from "@effect/vitest"
import { Effect, FileSystem } from "effect"
import { statSync } from "node:fs"
import { join } from "node:path"
import { writeAtomically } from "../src/TempFile.ts"

describe("writeAtomically", () => {
  it.effect("replaces a link at the name instead of writing through it, with the mode asked for", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const folder = yield* fs.makeTempDirectoryScoped()
      const victim = join(folder, "victim")
      yield* fs.writeFileString(victim, "keep me\n")
      const pidFile = join(folder, ".ot-gateway.pid")
      yield* fs.symlink(victim, pidFile)
      yield* writeAtomically(pidFile, "{}\n", 0o600)
      expect(yield* fs.readFileString(victim)).toBe("keep me\n")
      expect(yield* fs.readFileString(pidFile)).toBe("{}\n")
      expect((yield* fs.readLink(pidFile).pipe(Effect.option))._tag).toBe("None")
      expect(statSync(pidFile).mode & 0o777).toBe(0o600)
      expect((yield* fs.readDirectory(folder)).toSorted()).toEqual([".ot-gateway.pid", "victim"])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )
})
