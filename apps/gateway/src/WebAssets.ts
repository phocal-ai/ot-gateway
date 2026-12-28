/**
 * The status page's files. Its scripts and styles (`/_next/static/`) have a content hash in their names, so a browser
 * keeps them for good (`immutable`) and asks for them once per release, and each is sent compressed when the browser
 * takes it: `apps/web/scripts/compress.mjs` writes a `.br` and a `.gz` beside each at build time, so the gateway
 * compresses nothing while it runs. About 1.4 MB of scripts become about 0.37 MB, which is most of a first load over
 * Wi-Fi or an SSH tunnel to a Pi. Everything else (the pages, their `.txt` payloads for a tab switch) is asked again
 * on every load (`no-cache`, answered 304 from its ETag while unchanged), so a page after an upgrade never names the
 * scripts of the release before.
 */
import { Effect, FileSystem, Layer, Path, PlatformError } from "effect"
import { HttpRouter, HttpServerRequest, HttpServerResponse, HttpStaticServer } from "effect/http"

/** Hashed names: a new build gets new names, so a browser may keep these for a year without asking. */
export const IMMUTABLE = "public, max-age=31536000, immutable"

/** The pages: kept, but checked with the server before each use. */
export const REVALIDATE = "no-cache"

const contentTypes: Readonly<Record<string, string>> = {
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm"
}

/**
 * The encodings a request's `Accept-Encoding` takes, best first: Brotli, then gzip. A `q=0` refuses one; `*` takes
 * any not named otherwise.
 */
export const acceptedEncodings = (header: string | undefined): ReadonlyArray<"br" | "gzip"> => {
  if (header === undefined) return []
  const taken = new Set(
    header
      .toLowerCase()
      .split(",")
      .flatMap((part) => {
        const [name = "", ...params] = part.trim().split(";")
        const refused = params.some((param) => /^\s*q\s*=\s*0(\.0*)?\s*$/.test(param))
        return refused ? [] : [name.trim()]
      })
  )
  const refused = new Set(
    header
      .toLowerCase()
      .split(",")
      .flatMap((part) => {
        const [name = "", ...params] = part.trim().split(";")
        return params.some((param) => /^\s*q\s*=\s*0(\.0*)?\s*$/.test(param)) ? [name.trim()] : []
      })
  )
  return (["br", "gzip"] as const).filter(
    (encoding) => taken.has(encoding) || (taken.has("*") && !refused.has(encoding))
  )
}

const suffix = { br: ".br", gzip: ".gz" } as const

/** An entity tag without its weak mark: `If-None-Match` compares them weakly. */
const bareTag = (tag: string) => tag.trim().replace(/^W\//, "")

/** Whether an `If-None-Match` names `etag` (weak or strong, or `*`). */
export const matchesEtag = (ifNoneMatch: string | undefined, etag: string | undefined) => {
  if (ifNoneMatch === undefined || etag === undefined) return false
  return ifNoneMatch.split(",").some((tag) => tag.trim() === "*" || bareTag(tag) === bareTag(etag))
}

/** A path with its `%xx` escapes decoded; undefined for a malformed one. */
const safeDecode = (pathname: string) => {
  try {
    return decodeURIComponent(pathname)
  } catch {
    return undefined
  }
}

/** Whether `path`, links followed, is `root` or in it; a path that does not exist is not. */
const reallyIn = (fs: FileSystem.FileSystem, path: Path.Path, root: string, candidate: string) =>
  Effect.gen(function* () {
    const real = yield* fs.realPath(root)
    const file = yield* fs.realPath(candidate)
    return file === real || file.startsWith(real.endsWith(path.sep) ? real : `${real}${path.sep}`)
  }).pipe(Effect.orElseSucceed(() => false))

/**
 * The folder the page is served from: `status.webRoot`, unless it is in the folder of the config that names it or
 * holds that folder, else the default. That folder is the gateway's to write and holds its secrets, so it is never served as a page.
 */
export const servedWebRoot = Effect.fn("servedWebRoot")(function* (
  webRoot: string | undefined,
  configPath: string | undefined
) {
  if (webRoot === undefined || configPath === undefined) return webRoot
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const folder = path.dirname(path.resolve(configPath))
  const named = path.resolve(webRoot)
  const inFolder = named === folder || named.startsWith(`${folder}${path.sep}`)
  const holdsFolder = yield* reallyIn(fs, path, named, folder)
  if (!inFolder && !holdsFolder && !(yield* reallyIn(fs, path, folder, named))) return webRoot
  yield* Effect.logWarning(
    "status.webRoot is in the config's own folder or holds it: the page that comes with the gateway is served"
  ).pipe(
    Effect.annotateLogs({ webRoot, fix: "put the page in a folder outside the config's, or take status.webRoot out" })
  )
  return undefined
})

/** The static server's files, as `fs` has them, without one whose real place is outside `root`: it is not there. */
const withinRoot = (root: string) =>
  Layer.effect(
    FileSystem.FileSystem,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      return FileSystem.FileSystem.of({
        ...fs,
        stat: (file) =>
          Effect.flatMap(reallyIn(fs, path, root, file), (inside) =>
            inside
              ? fs.stat(file)
              : Effect.fail(
                  PlatformError.systemError({
                    _tag: "NotFound",
                    module: "FileSystem",
                    method: "stat",
                    pathOrDescriptor: file
                  })
                )
          )
      })
    })
  )

/**
 * `GET /_next/static/*` from `<webRoot>/_next/static`, compressed when a `.br` or `.gz` is beside the file and the
 * browser takes it, and the rest of `webRoot` as the static server does, single-page fallback included.
 */
export const webAssets = (webRoot: string) =>
  Layer.mergeAll(
    HttpRouter.add(
      "GET",
      "/_next/static/*",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = path.resolve(webRoot, "_next", "static")
        const pathname = safeDecode(new URL(request.url, "http://localhost").pathname)
        if (pathname === undefined) return HttpServerResponse.empty({ status: 400 })
        const file = path.resolve(root, `.${pathname.slice("/_next/static".length)}`)
        // Nothing outside the folder, whatever the path says (`..`, encoded or not).
        if (!file.startsWith(`${root}${path.sep}`)) return HttpServerResponse.empty({ status: 404 })
        const type = contentTypes[path.extname(file)] ?? "application/octet-stream"
        // A folder is not a file to send: missing, or not a regular file, it is a 404 as with the static server.
        const isFile = (candidate: string) =>
          fs.stat(candidate).pipe(
            Effect.map((info) => info.type === "File"),
            Effect.flatMap((regular) => (regular ? reallyIn(fs, path, root, candidate) : Effect.succeed(false))),
            Effect.catchTag("PlatformError", () => Effect.succeed(false))
          )
        /** The file, or a 304 when the browser has it already (a hard reload revalidates even immutable ones). */
        const send = (served: string, headers: Record<string, string>) =>
          Effect.map(HttpServerResponse.file(served, { contentType: type, headers }), (response) => {
            const etag = response.headers["etag"]
            return matchesEtag(request.headers["if-none-match"], etag)
              ? HttpServerResponse.empty({
                  status: 304,
                  headers: { ...headers, ...(etag === undefined ? {} : { ETag: etag }) }
                })
              : response
          })
        for (const encoding of acceptedEncodings(request.headers["accept-encoding"])) {
          const compressed = `${file}${suffix[encoding]}`
          if (!(yield* isFile(compressed))) continue
          return yield* send(compressed, {
            "Cache-Control": IMMUTABLE,
            "Content-Encoding": encoding,
            Vary: "Accept-Encoding"
          })
        }
        if (!(yield* isFile(file))) return HttpServerResponse.empty({ status: 404 })
        return yield* send(file, { "Cache-Control": IMMUTABLE, Vary: "Accept-Encoding" })
      }).pipe(
        // A file that went away or cannot be read between the check and the read: as the static server answers it.
        Effect.catchTag("PlatformError", (error) =>
          Effect.logWarning("status page file not served", { error: error.message }).pipe(
            Effect.as(HttpServerResponse.empty({ status: error.reason._tag === "NotFound" ? 404 : 500 }))
          )
        )
      )
    ),
    HttpStaticServer.layer({ root: webRoot, spa: true, cacheControl: REVALIDATE }).pipe(
      Layer.provide(withinRoot(webRoot))
    )
  )
