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

/** A file longer than what is read of its kind. */
class TooLarge extends Error {
  readonly code = "EFBIG"
}

/** The most an env file is read for, and a config: far beyond any real one. */
export const MAX_ENV_BYTES = 1024 * 1024
export const MAX_CONFIG_BYTES = 64 * 1024 * 1024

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

/** The bytes of an open regular file, when they are no more than `limit`. */
const readUpTo = (path: string, descriptor: number, limit: number | undefined) => {
  if (limit !== undefined && fstatSync(descriptor).size > limit) {
    throw new TooLarge(`${path} is larger than ${limit / 1024 / 1024} MB, more than ot-gateway reads of it`)
  }
  return readFileSync(descriptor)
}

/** The bytes of `path`, a file of its own folder; throws as `readFileSync` does, and for anything else. */
export const readOwnFileSync = (path: string, limit?: number): Buffer => {
  const descriptor = openOwn(path, constants.O_RDONLY)
  try {
    return readUpTo(path, descriptor, limit)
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

/**
 * The text of `path`, a regular file of at most `limit` bytes. A link is followed (an operator may keep a config or a
 * certificate elsewhere); a pipe, a device or a file that is too large is an error at once, never a read that waits.
 */
export const readRegularFileSync = (path: string, limit: number) => {
  const descriptor = openSync(path, constants.O_RDONLY | NON_BLOCK)
  try {
    if (!fstatSync(descriptor).isFile()) throw new NotOfFolder(`${path} is not a regular file`)
    return readUpTo(path, descriptor, limit).toString("utf8")
  } finally {
    closeSync(descriptor)
  }
}

/** `readRegularFileSync`, with what goes wrong as Effect's FileSystem says it. */
export const readRegularFile = (path: string, limit: number) =>
  attempt("readFileString", path, () => readRegularFileSync(path, limit))

/** Whether `path` itself is a link, wherever it leads. */
export const isLinkSync = (path: string) => {
  try {
    return lstatSync(resolve(path)).isSymbolicLink()
  } catch {
    return false
  }
}

/** `isLinkSync`, as an Effect. */
export const isLink = (path: string) => Effect.sync(() => isLinkSync(path))

const errnoTags: Readonly<Record<string, PlatformError.SystemErrorTag>> = {
  EEXIST: "AlreadyExists",
  ENOENT: "NotFound",
  EACCES: "PermissionDenied",
  EPERM: "PermissionDenied",
  EISDIR: "BadResource",
  ENOTDIR: "BadResource"
}

/** What node:fs threw, as the error Effect's FileSystem gives for it. */
export const asPlatformError = (method: string, path: string) => (cause: unknown) => {
  const code = cause instanceof Error && "code" in cause && typeof cause.code === "string" ? cause.code : ""
  return PlatformError.systemError({
    _tag: errnoTags[code] ?? "Unknown",
    module: "FileSystem",
    method,
    pathOrDescriptor: path,
    ...(cause instanceof NotOfFolder || cause instanceof TooLarge ? { description: cause.message } : {}),
    cause
  })
}

const attempt = <A>(method: string, path: string, run: () => A) =>
  Effect.try({
    try: run,
    catch: asPlatformError(method, path)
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
