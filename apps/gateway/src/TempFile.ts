/**
 * A temporary file's name beside `target`, for a write that is renamed over it: random, and opened with `wx`
 * (created, never followed or reused). A fixed name could be a link planted in a folder another process may write
 * (Compose mounts config/ into the gateway's container), and the CLI on the host would write through it as the
 * person running it.
 */
import { Effect, FileSystem } from "effect"
import { randomBytes } from "node:crypto"
import { type FileHandle, open } from "node:fs/promises"
import { asPlatformError } from "./SafeFile.ts"

export const temporaryBeside = (target: string) => `${target}.${randomBytes(6).toString("hex")}.tmp`

/**
 * `text` in a new file at `path` (`wx`), synced. The mode, whatever the umask, and what `prepare` sets are the open
 * file's, never the name's: the name may stand for another file by then. node:fs, because Effect's FileSystem sets
 * them by name alone.
 */
export const writeNewFile = (
  path: string,
  text: string,
  options: { readonly mode?: number | undefined; readonly prepare?: (file: FileHandle) => Promise<void> } = {}
) =>
  Effect.acquireUseRelease(
    Effect.tryPromise({
      try: () => open(path, "wx", options.mode ?? 0o666),
      catch: asPlatformError("open", path)
    }),
    (file) =>
      Effect.tryPromise({
        try: async () => {
          if (options.mode !== undefined) await file.chmod(options.mode)
          await options.prepare?.(file)
          await file.writeFile(text)
          await file.sync()
        },
        catch: asPlatformError("writeFile", path)
      }),
    (file) => Effect.promise(() => file.close().catch(() => undefined))
  )

/**
 * `text` at `path` in one step: written beside it under a new random name (`temporaryBeside`, opened with `wx`, so a
 * link planted under a name guessed ahead is never followed), given `mode` when one is named, then renamed over it,
 * so an interrupted run leaves the old file or the new one, never half of one, and a link at `path` is replaced, not
 * followed. The temporary file goes on failure.
 */
export const writeAtomically = Effect.fn("writeAtomically")(function* (path: string, text: string, mode?: number) {
  const fs = yield* FileSystem.FileSystem
  const temporary = temporaryBeside(path)
  yield* writeNewFile(temporary, text, { mode }).pipe(
    Effect.andThen(fs.rename(temporary, path)),
    Effect.onError(() => fs.remove(temporary).pipe(Effect.ignore))
  )
})
