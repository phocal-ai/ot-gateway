import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { describe, expect, it } from "@effect/vitest"
import { Effect, Fiber, FileSystem, Layer, Schedule } from "effect"
import { HttpRouter } from "effect/http"
import { createServer as createHttpServer, get as httpGet } from "node:http"
import { createServer } from "node:net"
import { brotliCompressSync, gzipSync } from "node:zlib"
import { acceptedEncodings, IMMUTABLE, matchesEtag, REVALIDATE, webAssets } from "../src/WebAssets.ts"

const freePort = Effect.promise(
  () =>
    new Promise<number>((resolve) => {
      const probe = createServer()
      probe.listen(0, "127.0.0.1", () => {
        const address = probe.address()
        probe.close(() => resolve(typeof address === "object" && address !== null ? address.port : 0))
      })
    })
)

describe("acceptedEncodings", () => {
  it("takes Brotli before gzip, and leaves out what is refused or unknown", () => {
    expect(acceptedEncodings("gzip, deflate, br, zstd")).toEqual(["br", "gzip"])
    expect(acceptedEncodings("gzip;q=1.0, br;q=0")).toEqual(["gzip"])
    expect(acceptedEncodings("identity")).toEqual([])
    expect(acceptedEncodings(undefined)).toEqual([])
    expect(acceptedEncodings("*")).toEqual(["br", "gzip"])
    expect(acceptedEncodings("*, br;q=0")).toEqual(["gzip"])
  })
})

describe("matchesEtag", () => {
  it("matches a weak or strong tag in a list, or any for *", () => {
    expect(matchesEtag('"a", W/"b"', '"b"')).toBe(true)
    expect(matchesEtag("*", '"x"')).toBe(true)
    expect(matchesEtag('"a"', '"b"')).toBe(false)
    expect(matchesEtag(undefined, '"b"')).toBe(false)
  })
})

describe("webAssets", () => {
  it.live("sends a hashed script compressed and for good, a page to be checked again", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const root = yield* fs.makeTempDirectoryScoped()
      const script = "console.log('the status page');".repeat(100)
      yield* fs.makeDirectory(`${root}/_next/static/chunks`, { recursive: true })
      yield* fs.writeFileString(`${root}/index.html`, "<html>status</html>")
      yield* fs.writeFileString(`${root}/_next/static/chunks/a.js`, script)
      yield* fs.writeFile(`${root}/_next/static/chunks/a.js.br`, brotliCompressSync(script))
      yield* fs.writeFile(`${root}/_next/static/chunks/a.js.gz`, gzipSync(script))
      yield* fs.writeFileString(`${root}/_next/static/chunks/plain.js`, "1")
      // Links out of the page's folder: not part of the page.
      const outside = `${yield* fs.makeTempDirectoryScoped()}/mine.js`
      yield* fs.writeFileString(outside, "mine")
      yield* fs.symlink(outside, `${root}/_next/static/chunks/link.js`)
      yield* fs.symlink(outside, `${root}/link.txt`)
      const port = yield* freePort
      const server = yield* Layer.launch(
        HttpRouter.serve(webAssets(root), { disableLogger: true, disableListenLog: true }).pipe(
          Layer.provide(NodeHttpServer.layer(() => createHttpServer(), { port, host: "127.0.0.1" }))
        )
      ).pipe(Effect.forkScoped)
      const get = (path: string, encoding: string, extra: Record<string, string> = {}) =>
        Effect.promise(() =>
          fetch(`http://127.0.0.1:${port}${path}`, {
            headers: { "Accept-Encoding": encoding, Accept: "text/html,*/*", ...extra }
          }).then(async (response) => ({
            status: response.status,
            headers: response.headers,
            body: await response.text()
          }))
        )

      // The server is up once it answers; a slow machine takes longer than any fixed wait.
      yield* Effect.tryPromise(() => fetch(`http://127.0.0.1:${port}/`)).pipe(
        Effect.retry({ schedule: Schedule.spaced("50 millis"), times: 100 })
      )
      const br = yield* get("/_next/static/chunks/a.js", "gzip, br")
      expect(br.headers.get("content-encoding")).toBe("br")
      expect(br.headers.get("content-type")).toBe("text/javascript; charset=utf-8")
      expect(br.headers.get("cache-control")).toBe(IMMUTABLE)
      expect(br.headers.get("vary")).toBe("Accept-Encoding")
      expect(br.body).toBe(script)
      const gzip = yield* get("/_next/static/chunks/a.js", "gzip")
      expect(gzip.headers.get("content-encoding")).toBe("gzip")
      expect(gzip.body).toBe(script)
      const identity = yield* get("/_next/static/chunks/a.js", "identity")
      expect(identity.headers.get("content-encoding")).toBeNull()
      expect(identity.body).toBe(script)
      // Without a compressed copy beside it, the file as it is.
      const plain = yield* get("/_next/static/chunks/plain.js", "br")
      expect([plain.headers.get("content-encoding"), plain.body]).toEqual([null, "1"])
      expect((yield* get("/_next/static/chunks/missing.js", "br")).status).toBe(404)
      expect((yield* get("/_next/static/chunks/link.js", "identity")).status).toBe(404)
      expect((yield* get("/link.txt", "identity")).body).not.toContain("mine")
      // A folder is no file: a 404, not a response cut off while it is read.
      expect((yield* get("/_next/static/chunks", "br")).status).toBe(404)
      expect((yield* get("/_next/static/chunks/", "identity")).status).toBe(404)
      // A browser that has it (a hard reload revalidates even an immutable file): 304, nothing sent again.
      const etag = br.headers.get("etag") ?? ""
      expect(etag).not.toBe("")
      const again = yield* get("/_next/static/chunks/a.js", "gzip, br", { "If-None-Match": etag })
      expect([again.status, again.body, again.headers.get("cache-control")]).toEqual([304, "", IMMUTABLE])
      expect((yield* get("/_next/static/chunks/a.js", "gzip, br", { "If-None-Match": '"other"' })).status).toBe(200)
      // A path sent as it is (fetch would resolve the dots first): nothing outside the scripts' folder.
      const raw = (path: string) =>
        Effect.promise(
          () =>
            new Promise<number>((resolve, reject) => {
              const request = httpGet({ host: "127.0.0.1", port, path }, (response) => {
                response.resume()
                resolve(response.statusCode ?? 0)
              })
              request.on("error", reject)
            })
        )
      expect(yield* raw("/_next/static/../../index.html")).toBe(404)
      expect(yield* raw("/_next/static/%2e%2e/chunks/../../index.html")).toBe(404)
      expect([400, 404]).toContain(yield* raw("/_next/static/%E0%A4%A"))
      // The pages: checked with the server every time, so an upgrade never leaves a page naming old scripts.
      const page = yield* get("/", "br")
      expect([page.status, page.headers.get("cache-control"), page.body]).toEqual([
        200,
        REVALIDATE,
        "<html>status</html>"
      ])
      expect((yield* get("/settings/", "br")).body).toBe("<html>status</html>")
      yield* Fiber.interrupt(server)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )
})
