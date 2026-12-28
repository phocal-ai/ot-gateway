/**
 * A certificate or a key a config names: a regular file of at most `MAX_CERTIFICATE_BYTES`. A path that leads to a
 * pipe, a device or something large fails at once instead of holding the gateway up.
 */
import { Effect, FileSystem, PlatformError } from "effect"

/** Far more than a CA bundle takes. */
export const MAX_CERTIFICATE_BYTES = 1024 * 1024

export const readCertificateFile = Effect.fn("readCertificateFile")(function* (path: string) {
  const fs = yield* FileSystem.FileSystem
  const info = yield* fs.stat(path)
  if (info.type !== "File" || Number(info.size) > MAX_CERTIFICATE_BYTES) {
    return yield* PlatformError.systemError({
      _tag: "BadResource",
      module: "FileSystem",
      method: "readFileString",
      pathOrDescriptor: path,
      description: info.type === "File" ? "larger than 1 MB, so not a certificate or a key" : "not a regular file"
    })
  }
  return yield* fs.readFileString(path)
})
