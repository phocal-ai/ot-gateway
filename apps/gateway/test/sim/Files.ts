/**
 * The real file system, every call answered at once.
 *
 * A simulation runs on virtual time, and real asynchronous file I/O takes real time: while code under test waits for
 * it, virtual time runs on, by an amount that depends on how busy the machine is. Opening the outbox alone is half a
 * dozen such calls (permissions, a stat, a directory), so one seed gave different runs side by side with other work
 * (#193). Here each call is one synchronous step, so a seed replays the same run on any machine.
 *
 * A call nobody has needed yet dies with its name instead of quietly falling back to an asynchronous one.
 */
import { ByteSize, Effect, FileSystem, Option, PlatformError, Stream } from "effect"
import * as fs from "node:fs"

/** The file type of a stat, as the real file system names it. */
const typeOf = (stat: fs.BigIntStats): FileSystem.File.Type =>
  stat.isFile()
    ? "File"
    : stat.isDirectory()
      ? "Directory"
      : stat.isSymbolicLink()
        ? "SymbolicLink"
        : stat.isFIFO()
          ? "FIFO"
          : stat.isSocket()
            ? "Socket"
            : stat.isBlockDevice()
              ? "BlockDevice"
              : stat.isCharacterDevice()
                ? "CharacterDevice"
                : "Unknown"

const infoOf = (stat: fs.BigIntStats): FileSystem.File.Info => ({
  type: typeOf(stat),
  mtime: Option.some(stat.mtime),
  atime: Option.some(stat.atime),
  birthtime: Option.some(stat.birthtime),
  dev: stat.dev,
  ino: Option.some(stat.ino),
  mode: Number(stat.mode),
  nlink: Option.some(stat.nlink),
  uid: Option.some(Number(stat.uid)),
  gid: Option.some(Number(stat.gid)),
  rdev: Option.some(stat.rdev),
  size: ByteSize.bytes(stat.size),
  blksize: Option.some(ByteSize.bytes(stat.blksize)),
  blocks: Option.some(stat.blocks)
})

/** The tags of the codes the gateway tells apart; the rest are `Unknown`, with the cause kept. */
const tags: Readonly<Record<string, PlatformError.SystemErrorTag>> = {
  ENOENT: "NotFound",
  EEXIST: "AlreadyExists",
  EACCES: "PermissionDenied",
  EPERM: "PermissionDenied",
  EBUSY: "Busy",
  ENOTEMPTY: "DirectoryNotEmpty",
  EISDIR: "BadResource",
  ENOTDIR: "BadResource",
  ELOOP: "BadResource"
}

const failure = (method: string, path: string) => (cause: unknown) =>
  PlatformError.systemError({
    _tag: (cause instanceof Error && "code" in cause && tags[String(cause.code)]) || "Unknown",
    module: "FileSystem",
    method,
    pathOrDescriptor: path,
    cause
  })

/** Runs before every call that takes a path, by its name: a simulation may fail or hold it there. */
export type FileGate = (method: string, path: string) => Effect.Effect<void, PlatformError.PlatformError>

const open = () => Effect.void

const unsupported = (method: string) => () => Effect.die(new Error(`the simulated file system has no ${method} yet`))

/** The real file system without a real wait; `gate` runs before each call. */
export const synchronousFiles = (gate: FileGate = open): FileSystem.FileSystem => {
  const call = <A>(method: string, path: string, run: () => A) =>
    Effect.andThen(gate(method, path), Effect.try({ try: run, catch: failure(method, path) }))

  const fileAt = (path: string, descriptor: number, appends: boolean): FileSystem.File => {
    let position = 0n
    const read = (buffer: Uint8Array, options?: FileSystem.File.ReadOptions) =>
      call("read", path, () => {
        const count = fs.readSync(descriptor, buffer, 0, buffer.length, options?.position ?? position)
        if (options?.position === undefined) position += BigInt(count)
        return count
      })
    /** At the handle's own position, which reads and seeks move too; a file opened to append takes it at its end. */
    const write = (buffer: Uint8Array) =>
      call("write", path, () => {
        const count = fs.writeSync(descriptor, buffer, 0, buffer.length, appends ? null : Number(position))
        if (!appends) position += BigInt(count)
        return count
      })
    return {
      [FileSystem.FileTypeId]: FileSystem.FileTypeId,
      stat: call("stat", path, () => infoOf(fs.fstatSync(descriptor, { bigint: true }))),
      seek: (offset, from) =>
        Effect.sync(() => {
          position = from === "start" ? offset : position + offset
          return position
        }),
      sync: call("sync", path, () => fs.fsyncSync(descriptor)),
      read,
      readAlloc: (size, options) =>
        Effect.suspend(() => {
          const buffer = new Uint8Array(size)
          return Effect.map(read(buffer, options), (count) =>
            count === 0 ? Option.none() : Option.some(buffer.subarray(0, count))
          )
        }),
      truncate: (length) => call("truncate", path, () => fs.ftruncateSync(descriptor, length)),
      write,
      writeAll: (buffer) =>
        Effect.flatMap(write(buffer), (count) =>
          // A regular file takes everything or fails; the real one writes on, which nothing here needs.
          count === buffer.length ? Effect.void : Effect.die(new Error(`a short write to ${path}`))
        )
    }
  }

  return FileSystem.make({
    access: (path) => call("access", path, () => fs.accessSync(path)),
    chmod: (path, mode) => call("chmod", path, () => fs.chmodSync(path, mode)),
    copyFile: (from, to) => call("copyFile", to, () => fs.copyFileSync(from, to)),
    link: (from, to) => call("link", to, () => fs.linkSync(from, to)),
    lstat: (path) => call("lstat", path, () => infoOf(fs.lstatSync(path, { bigint: true }))),
    makeDirectory: (path, options) =>
      call("makeDirectory", path, () => void fs.mkdirSync(path, { recursive: false, ...options })),
    open: (path, options) =>
      Effect.acquireRelease(
        call("open", path, () => fs.openSync(path, options?.flag ?? "r", options?.mode)),
        // Closing goes past the gate: the descriptor is this process's, whatever the simulation does to the disk.
        (descriptor) => Effect.sync(() => fs.closeSync(descriptor))
      ).pipe(Effect.map((descriptor) => fileAt(path, descriptor, (options?.flag ?? "r").startsWith("a")))),
    readDirectory: (path) => call("readDirectory", path, () => fs.readdirSync(path)),
    readFile: (path) => call("readFile", path, () => new Uint8Array(fs.readFileSync(path))),
    realPath: (path) => call("realPath", path, () => fs.realpathSync(path)),
    remove: (path, options) =>
      call("remove", path, () =>
        fs.rmSync(path, { recursive: options?.recursive ?? false, force: options?.force ?? false })
      ),
    rename: (from, to) => call("rename", to, () => fs.renameSync(from, to)),
    stat: (path) => call("stat", path, () => infoOf(fs.statSync(path, { bigint: true }))),
    truncate: (path, length) => call("truncate", path, () => fs.truncateSync(path, length)),
    utimes: (path, accessed, modified) =>
      call("utimes", path, () =>
        fs.utimesSync(
          path,
          accessed instanceof Date ? accessed : new Date(accessed),
          modified instanceof Date ? modified : new Date(modified)
        )
      ),
    writeFile: (path, data, options) =>
      call("writeFile", path, () => fs.writeFileSync(path, data, { flag: options?.flag, mode: options?.mode })),
    chown: unsupported("chown"),
    copy: unsupported("copy"),
    makeTempDirectory: unsupported("makeTempDirectory"),
    makeTempDirectoryScoped: unsupported("makeTempDirectoryScoped"),
    makeTempFile: unsupported("makeTempFile"),
    makeTempFileScoped: unsupported("makeTempFileScoped"),
    readDirectoryEntries: unsupported("readDirectoryEntries"),
    readLink: unsupported("readLink"),
    symlink: unsupported("symlink"),
    watch: () => Stream.die(new Error("the simulated file system has no watch yet"))
  })
}
