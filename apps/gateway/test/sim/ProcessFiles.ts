/**
 * node:fs/promises for a simulated process (`Machine.ts`). TempFile.ts writes through it rather than through Effect's
 * FileSystem: for a process of a simulation its handle is answered at once, after the operation's simulated time; for
 * anyone else it is the real one. A simulation says so itself, since Vitest hoists the call in the file it is in:
 *
 *   vi.mock("node:fs/promises", async (original) => (await import("./ProcessFiles.ts")).processFiles(await original()))
 */
import { Context, Effect, Fiber, type PlatformError } from "effect"
import * as fs from "node:fs"
import type * as FilePromises from "node:fs/promises"

export interface FileProcess {
  readonly pid: number
  /** Takes the operation's time, and never returns once the process is dead. */
  readonly step: (method: string, path: string) => Effect.Effect<void, PlatformError.PlatformError>
  /** The open file's bytes are written but not synced: a power cut may leave none of them. */
  readonly unsynced: (descriptor: number, waiting: boolean) => void
}

/** The process a fiber belongs to, for the calls that do not go through a service. */
export const CurrentProcess = Context.Reference<FileProcess | undefined>("@ot-gateway/gateway/test/CurrentProcess", {
  defaultValue: () => undefined
})

/** The process the running fiber belongs to, and what that fiber runs with. */
export const processNow = () => {
  const fiber = Fiber.getCurrent()
  const process = fiber === undefined ? undefined : Context.get(fiber.context, CurrentProcess)
  return fiber === undefined || process === undefined ? undefined : { process, context: fiber.context }
}

export const processFiles = (real: typeof FilePromises) => {
  const open = async (...[path, flags, mode]: Parameters<typeof real.open>): Promise<unknown> => {
    const caller = processNow()
    if (caller === undefined) return real.open(path, flags, mode)
    const { process, context } = caller
    const name = String(path)
    const step = (method: string) =>
      Effect.runPromiseWith(context)(
        // The code under test reads node's own error, as the real handle throws it.
        process.step(method, name).pipe(Effect.mapError((error) => error.reason.cause))
      )
    await step("open")
    const descriptor = fs.openSync(name, flags ?? "r", mode)
    return {
      chmod: async (bits: number) => fs.fchmodSync(descriptor, bits),
      writeFile: async (text: string) => {
        process.unsynced(descriptor, true)
        // Half of it first: a process that dies in the middle of a write leaves that.
        const half = Math.floor(text.length / 2)
        fs.writeSync(descriptor, text.slice(0, half))
        await step("write")
        fs.writeSync(descriptor, text.slice(half))
      },
      sync: async () => {
        await step("sync")
        process.unsynced(descriptor, false)
      },
      close: async () => fs.closeSync(descriptor)
    }
  }
  return { ...real, default: { ...real, open }, open }
}
