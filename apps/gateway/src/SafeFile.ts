/**
 * Reading and appending to files in the gateway's own folder (`config/` and the recordings in it), which the
 * gateway's container may write and the CLI reads as the person running it. A name there stands for a file of that
 * folder and nothing else: a link that leads out of it, a pipe or a device is refused rather than read. A link that
 * stays in the folder is followed, as a Kubernetes ConfigMap mounts its files.
 *
 * node:fs, because Effect's FileSystem opens a file by its name alone: the checks here are on the file that was
 * opened (`fstat`), so a name that changes between a check and the read changes nothing.
 */
import { Effect, type FileSystem, PlatformError } from "effect"
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  writeSync
} from "node:fs"
import { basename, dirname, join, resolve, sep } from "node:path"

/** A file that is not one of its folder's own: said as it is, without what it holds. */
class NotOfFolder extends Error {
  readonly code = "EPERM"
}

const outside = (path: string) =>
  new NotOfFolder(
    `${path} is a link to a file outside its folder, or not a regular file, which ot-gateway does not follow there: put the file itself in its place`
  )

// Windows knows neither flag: 0 there.
const NO_FOLLOW = constants.O_NOFOLLOW ?? 0
const NON_BLOCK = constants.O_NONBLOCK ?? 0

const isWithin = (folder: string, path: string) => path.startsWith(folder.endsWith(sep) ? folder : `${folder}${sep}`)

/** Where an open file is, as Linux says it; undefined where nothing says it (another platform, no /proc). */
const placeOf = (descriptor: number) => {
  if (process.platform !== "linux") return undefined
  try {
    return readlinkSync(`/proc/self/fd/${descriptor}`)
  } catch {
    return undefined
  }
}

/** The file `path` names, opened, once it is known to be a regular file of its own folder. The caller closes it. */
const openOwn = (path: string, flags: number) => {
  const absolute = resolve(path)
  const folder = realpathSync(dirname(absolute))
  let real: string
  try {
    real = realpathSync(absolute)
  } catch (error) {
    // Not there yet, and to be made: under its own name. A link that leads nowhere is there, and refused below.
    const missing = error instanceof Error && "code" in error && error.code === "ENOENT"
    if (!missing || (flags & constants.O_CREAT) === 0) throw error
    real = join(folder, basename(absolute))
  }
  if (!isWithin(folder, real)) throw outside(path)
  let descriptor: number
  try {
    descriptor = openSync(real, flags | NO_FOLLOW | NON_BLOCK, 0o644)
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ELOOP") throw outside(path)
    throw error
  }
  try {
    if (!fstatSync(descriptor).isFile()) throw outside(path)
    const opened = placeOf(descriptor)
    if (opened !== undefined && !isWithin(folder, opened)) throw outside(path)
    return descriptor
  } catch (error) {
    closeSync(descriptor)
    throw error
  }
}

/** The bytes of `path`, a file of its own folder; throws as `readFileSync` does, and for anything else. */
export const readOwnFileSync = (path: string): Buffer => {
  const descriptor = openOwn(path, constants.O_RDONLY)
  try {
    return readFileSync(descriptor)
  } finally {
    closeSync(descriptor)
  }
}

const appendOwnFileSync = (path: string, text: string) => {
  const descriptor = openOwn(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT)
  try {
    writeSync(descriptor, text)
  } finally {
    closeSync(descriptor)
  }
}

/** Whether `path` itself is a link, wherever it leads. */
export const isLink = (path: string) =>
  Effect.sync(() => lstatSync(resolve(path), { throwIfNoEntry: false })?.isSymbolicLink() === true)

const errnoTags: Readonly<Record<string, PlatformError.SystemErrorTag>> = {
  ENOENT: "NotFound",
  EACCES: "PermissionDenied",
  EPERM: "PermissionDenied",
  EISDIR: "BadResource",
  ENOTDIR: "BadResource"
}

const attempt = <A>(method: string, path: string, run: () => A) =>
  Effect.try({
    try: run,
    catch: (cause) => {
      const code = cause instanceof Error && "code" in cause && typeof cause.code === "string" ? cause.code : ""
      return PlatformError.systemError({
        _tag: errnoTags[code] ?? "Unknown",
        module: "FileSystem",
        method,
        pathOrDescriptor: path,
        ...(cause instanceof NotOfFolder ? { description: cause.message } : {}),
        cause
      })
    }
  })

/**
 * `fs` whose reads take only files of the folder each path names (see the top of this file); everything else is
 * `fs` as it is. For the config, its env file, their backups and a recording.
 */
export const ownFilesOnly = (fs: FileSystem.FileSystem): FileSystem.FileSystem => ({
  ...fs,
  readFile: (path) => attempt("readFile", path, () => new Uint8Array(readOwnFileSync(path))),
  readFileString: (path) => attempt("readFileString", path, () => readOwnFileSync(path).toString("utf8"))
})

/** `text` at the end of `path`, a file of its own folder, made when it is not there. */
export const appendOwnFile = (path: string, text: string) =>
  attempt("appendFile", path, () => appendOwnFileSync(path, text))
