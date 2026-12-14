/**
 * A temporary file's name beside `target`, for a write that is renamed over it: random, and opened with `wx`
 * (created, never followed or reused). A fixed name could be a link planted in a folder another process may write
 * (Compose mounts config/ into the gateway's container), and the CLI on the host would write through it as the
 * person running it.
 */
import { Effect, FileSystem } from "effect"
import { randomBytes } from "node:crypto"

export const temporaryBeside = (target: string) => `${target}.${randomBytes(6).toString("hex")}.tmp`

/**
 * `text` at `path` in one step: written beside it under a new random name (`temporaryBeside`, opened with `wx`, so a
 * link planted under a name guessed ahead is never followed), given `mode` when one is named, then renamed over it,
 * so an interrupted run leaves the old file or the new one, never half of one, and a link at `path` is replaced, not
 * followed. The temporary file goes on failure.
 */
export const writeAtomically = Effect.fn("writeAtomically")(function* (path: string, text: string, mode?: number) {
  const fs = yield* FileSystem.FileSystem
  const temporary = temporaryBeside(path)
  yield* fs.writeFileString(temporary, text, { flag: "wx", ...(mode === undefined ? {} : { mode }) }).pipe(
    Effect.andThen(mode === undefined ? Effect.void : fs.chmod(temporary, mode)),
    Effect.andThen(fs.rename(temporary, path)),
    Effect.onError(() => fs.remove(temporary).pipe(Effect.ignore))
  )
})
