/**
 * A status page bound to the network, over real HTTP: closed without a secret, a sign-in with the page password,
 * the session cookie, a script's bearer, and the wait after wrong passwords. A request counts as another machine's
 * here by the header a reverse proxy adds, since a test can only connect from loopback.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { describe, expect, it } from "@effect/vitest"
import { makeHealthRegistry, parseConfig } from "@ot-gateway/core"
import { Effect, Fiber, Option, Redacted, Schedule } from "effect"
import { type IncomingHttpHeaders, request as httpRequest } from "node:http"
import { createServer } from "node:net"
import { type AuditInput, type AuditLog, noAuditLog } from "../src/Audit.ts"
import { gatewayEventsLayer } from "../src/Events.ts"
import { type PageAccess, pageAccess } from "../src/PageLogin.ts"
import { makeStatusState, SECURITY_HEADERS, serveStatus } from "../src/Status.ts"
import type { ConfigEditor } from "../src/ConfigEditor.ts"

const config = parseConfig(
  JSON.stringify({ site: "s", building: "b", mqtt: { url: "mqtt://broker" }, status: {}, devices: [] })
)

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

interface Answer {
  readonly status: number
  readonly body: string
  readonly cookie: string | undefined
  readonly headers: IncomingHttpHeaders
}

/** One request to the page on `port`; `remote` adds a proxy's header, so it counts as another machine's. */
const ask = (
  port: number,
  options: {
    readonly method?: "GET" | "POST"
    readonly path: string
    readonly remote?: boolean
    readonly headers?: Readonly<Record<string, string>>
    readonly body?: string
  }
) =>
  Effect.tryPromise(
    () =>
      new Promise<Answer>((resolve, reject) => {
        const sent = httpRequest(
          {
            host: "127.0.0.1",
            port,
            path: options.path,
            method: options.method ?? "GET",
            headers: {
              ...(options.remote === false ? {} : { "x-forwarded-for": "192.168.1.77" }),
              ...(options.body === undefined ? {} : { "content-type": "application/json" }),
              ...options.headers
            }
          },
          (response) => {
            let body = ""
            response.setEncoding("utf8")
            response.on("data", (chunk: string) => (body += chunk))
            response.on("end", () =>
              resolve({
                status: response.statusCode ?? 0,
                body,
                cookie: response.headers["set-cookie"]?.[0],
                headers: response.headers
              })
            )
          }
        )
        sent.on("error", reject)
        sent.end(options.body)
      })
  )

/** The page on a free port with `page` as its access, until the test's scope closes; answers once it listens. */
const served = (page: PageAccess, editor?: ConfigEditor, bindAddress = "0.0.0.0", audit?: AuditLog) =>
  Effect.gen(function* () {
    const port = yield* freePort
    const state = makeStatusState(yield* config, makeHealthRegistry([]), 500)
    const server = yield* serveStatus(
      { bindAddress, port, webRoot: "/nonexistent" },
      state,
      undefined,
      editor,
      undefined,
      page,
      audit
    ).pipe(Effect.provide([NodeServices.layer, gatewayEventsLayer()]), Effect.forkChild)
    yield* Effect.addFinalizer(() => Fiber.interrupt(server))
    yield* ask(port, { path: "/api/session" }).pipe(
      Effect.filterOrFail((answer) => answer.status === 200),
      Effect.retry({ schedule: Schedule.spaced("50 millis") }),
      Effect.timeout("5 seconds")
    )
    return port
  })

const fromPage = (port: number) => ({
  origin: `http://192.168.1.20:${port}`,
  host: `192.168.1.20:${port}`,
  "x-ot-gateway": "1"
})

const login = (port: number, password: string, headers: Readonly<Record<string, string>> = fromPage(port)) =>
  ask(port, { method: "POST", path: "/api/login", headers, body: JSON.stringify({ password }) })

const secrets = pageAccess("0.0.0.0", Option.some(Redacted.make("a-page-password")), Option.none())

describe("a status page bound to the network", () => {
  it.live("sends its security headers with every answer: the shell, data, a refusal, a sign-in and a 404", () =>
    Effect.gen(function* () {
      const port = yield* served(secrets)
      const answers = [
        yield* ask(port, { path: "/" }),
        yield* ask(port, { path: "/api/status", remote: false }),
        yield* ask(port, { path: "/api/status" }),
        yield* login(port, "a-page-password"),
        yield* ask(port, { path: "/no-such-page", remote: false }),
        yield* ask(port, { path: "/api/status", remote: false, headers: { host: "evil.example" } })
      ]
      expect(answers.map((answer) => answer.status)).toEqual([200, 200, 401, 200, 404, 421])
      for (const answer of answers) {
        for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
          expect([answer.status, name, answer.headers[name]]).toEqual([answer.status, name, value])
        }
      }
    }).pipe(Effect.scoped)
  )

  it.live("answers another machine only after it signed in, and this machine always", () =>
    Effect.gen(function* () {
      const port = yield* served(secrets)
      expect(JSON.parse((yield* ask(port, { path: "/api/session" })).body)).toEqual({ state: "login" })
      for (const path of ["/api/status", "/api/config", "/api/logs", "/api/points", "/api/config/file"]) {
        const refused = yield* ask(port, { path })
        expect([path, refused.status, JSON.parse(refused.body)._tag]).toEqual([path, 401, "LoginRequired"])
      }
      // The router reads these as /api/status too (case, repeated slashes, percent-escapes): so does the gate.
      for (const path of [
        "/API/status",
        "/Api/config",
        "//api/status",
        "/%61pi/status",
        "/api//logs",
        "/%41PI/points"
      ]) {
        expect([path, (yield* ask(port, { path })).status]).toEqual([path, 401])
      }
      for (const path of ["/api;x", "/api#x"]) expect([path, (yield* ask(port, { path })).status]).toEqual([path, 401])
      // A request target that is not a path is never taken for a file of the page.
      for (const path of ["*", "*api/status", "http://a:99999/api/status", "http://a:99999/api/session"]) {
        expect([path, (yield* ask(port, { path })).status]).toEqual([path, 401])
      }
      for (const path of ["/API/session", "/api/SESSION", "//api/session"]) {
        expect([path, (yield* ask(port, { path })).status]).toEqual([path, 401])
      }
      // A write needs the sign-in on every path, before its edit token is looked at.
      for (const path of ["/", "/no-such-page", "/api/config/check"]) {
        const refused = yield* ask(port, { method: "POST", path, headers: fromPage(port), body: "{}" })
        expect([path, refused.status, JSON.parse(refused.body)._tag]).toEqual([path, 401, "LoginRequired"])
      }
      // The page's shell holds no data, and is what shows the sign-in.
      expect((yield* ask(port, { path: "/" })).status).toBe(200)
      // The CLI on the gateway, curl, an SSH tunnel: no sign-in.
      expect((yield* ask(port, { path: "/api/status", remote: false })).status).toBe(200)
      expect(JSON.parse((yield* ask(port, { path: "/api/session", remote: false })).body)).toEqual({ state: "open" })

      const wrong = yield* login(port, "not-the-password")
      expect([wrong.status, JSON.parse(wrong.body)._tag, wrong.cookie]).toEqual([401, "LoginFailed", undefined])
      const signedIn = yield* login(port, "a-page-password")
      expect([signedIn.status, JSON.parse(signedIn.body)]).toEqual([200, { state: "signed-in" }])
      expect(signedIn.cookie).toMatch(/^ot_gateway_session=\d+\.[0-9a-f]{64}; .*HttpOnly/)
      expect(signedIn.cookie).toContain("SameSite=Strict")
      expect(signedIn.cookie).toContain("Max-Age=2592000")
      const cookie = (signedIn.cookie ?? "").split(";")[0] ?? ""
      expect((yield* ask(port, { path: "/api/status", headers: { cookie } })).status).toBe(200)
      expect(JSON.parse((yield* ask(port, { path: "/api/session", headers: { cookie } })).body)).toEqual({
        state: "signed-in"
      })
      // A script sends the password itself.
      const bearer = { authorization: "Bearer a-page-password" }
      expect((yield* ask(port, { path: "/api/status", headers: bearer })).status).toBe(200)
      expect((yield* ask(port, { path: "/api/status", headers: { authorization: "Bearer no" } })).status).toBe(401)

      const out = yield* ask(port, { method: "POST", path: "/api/logout", headers: { ...fromPage(port), cookie } })
      expect([out.status, JSON.parse(out.body)]).toEqual([200, { state: "login" }])
      expect(out.cookie).toMatch(/^ot_gateway_session=;/)
      // A copy of the cookie kept elsewhere is refused from now on, though it has not expired.
      expect((yield* ask(port, { path: "/api/status", headers: { cookie } })).status).toBe(401)
      expect(JSON.parse((yield* ask(port, { path: "/api/session", headers: { cookie } })).body)).toEqual({
        state: "login"
      })
    }).pipe(Effect.scoped)
  )

  it.live("tells the audit log who signed in, who failed to and who read with the password, never the password", () =>
    Effect.gen(function* () {
      const entries: Array<AuditInput> = []
      const audit: AuditLog = { ...noAuditLog("a test"), record: (entry) => entries.push(entry) }
      const port = yield* served(secrets, undefined, "0.0.0.0", audit)
      yield* login(port, "not-the-password")
      const signedIn = yield* login(port, "a-page-password")
      const cookie = (signedIn.cookie ?? "").split(";")[0] ?? ""
      yield* ask(port, { path: "/api/status", headers: { authorization: "Bearer a-page-password" } })
      yield* ask(port, { path: "/api/status", headers: { authorization: "Bearer not-the-password" } })
      yield* ask(port, { method: "POST", path: "/api/logout", headers: { ...fromPage(port), cookie } })
      // The same cookie again signs nobody out: an old one cannot fill the record.
      yield* ask(port, { method: "POST", path: "/api/logout", headers: { ...fromPage(port), cookie } })
      expect(entries.map(({ type, result }) => `${type} ${result}`)).toEqual([
        "sign-in refused",
        "sign-in ok",
        "password-sent ok",
        "sign-in refused",
        "sign-out ok"
      ])
      for (const entry of entries) {
        expect(entry.source).toEqual({ via: "network", address: "127.0.0.1", forwardedFor: "192.168.1.77" })
      }
      expect(JSON.stringify(entries)).not.toContain("the-password")
      expect(JSON.stringify(entries)).not.toContain("a-page-password")
    }).pipe(Effect.scoped)
  )

  it.live("takes a sign-in only from the page itself, and only as a password in JSON", () =>
    Effect.gen(function* () {
      const port = yield* served(secrets)
      const page = fromPage(port)
      const elsewhere = yield* login(port, "a-page-password", { ...page, origin: "http://evil.example" })
      expect([elsewhere.status, elsewhere.cookie]).toEqual([403, undefined])
      const noHeader = yield* login(port, "a-page-password", { origin: page.origin, host: page.host })
      expect([noHeader.status, noHeader.cookie]).toEqual([403, undefined])
      for (const body of ["", "{", "[]", '{"password": 1}', JSON.stringify({ password: "x".repeat(5000) })]) {
        const refused = yield* ask(port, { method: "POST", path: "/api/login", headers: page, body })
        expect([body.slice(0, 20), refused.status, refused.cookie]).toEqual([body.slice(0, 20), 400, undefined])
      }
      // None of those was a wrong password: the right one still signs in at once.
      expect((yield* login(port, "a-page-password")).status).toBe(200)
    }).pipe(Effect.scoped)
  )

  it.live("makes the sign-in wait after five wrong passwords in a row, the right one included", () =>
    Effect.gen(function* () {
      const port = yield* served(secrets)
      for (let attempt = 1; attempt <= 5; attempt++) {
        expect([attempt, (yield* login(port, `wrong-${attempt}`)).status]).toEqual([attempt, 401])
      }
      const throttled = yield* login(port, "a-page-password")
      expect([throttled.status, JSON.parse(throttled.body)._tag, throttled.cookie]).toEqual([
        429,
        "LoginThrottled",
        undefined
      ])
      // A bearer waits like a typed password, the right one too.
      const bearer = yield* ask(port, { path: "/api/status", headers: { authorization: "Bearer a-page-password" } })
      expect([bearer.status, JSON.parse(bearer.body)._tag]).toEqual([429, "LoginThrottled"])
    }).pipe(Effect.scoped)
  )

  it.live("counts wrong bearers as wrong passwords, and lets a browser that is signed in read on", () =>
    Effect.gen(function* () {
      const port = yield* served(secrets)
      const signedIn = yield* login(port, "a-page-password")
      const cookie = (signedIn.cookie ?? "").split(";")[0] ?? ""
      for (let attempt = 1; attempt <= 5; attempt++) {
        const wrong = yield* ask(port, { path: "/api/status", headers: { authorization: `Bearer guess-${attempt}` } })
        expect([attempt, wrong.status]).toEqual([attempt, 401])
      }
      const sixth = yield* ask(port, { path: "/api/status", headers: { authorization: "Bearer guess-6" } })
      expect(sixth.status).toBe(429)
      expect((yield* login(port, "a-page-password")).status).toBe(429)
      expect((yield* ask(port, { path: "/api/status", headers: { cookie } })).status).toBe(200)
      // Asking whether to sign in is no guess: a bearer there is not looked at.
      expect(
        JSON.parse((yield* ask(port, { path: "/api/session", headers: { authorization: "Bearer x" } })).body)
      ).toEqual({
        state: "login"
      })
    }).pipe(Effect.scoped)
  )

  it.live("judges sign-ins whose bodies arrive late one by one, so only five wrong ones are looked at", () =>
    Effect.gen(function* () {
      const port = yield* served(secrets)
      // Twelve at once: each is judged in one step after its body is read, so the sixth already waits.
      const answers = yield* Effect.all(
        Array.from({ length: 12 }, (_, index) => login(port, `wrong-${index}`)),
        { concurrency: "unbounded" }
      )
      const statuses = answers.map((answer) => answer.status)
      expect(statuses.filter((status) => status === 401).length).toBe(5)
      expect(statuses.filter((status) => status === 429).length).toBe(7)
    }).pipe(Effect.scoped)
  )

  it.live("is closed to another machine while the gateway has no secret, and says how to set one", () =>
    Effect.gen(function* () {
      const port = yield* served(pageAccess("0.0.0.0", Option.none(), Option.none()))
      const session = JSON.parse((yield* ask(port, { path: "/api/session" })).body)
      expect(session).toMatchObject({ state: "closed", message: expect.stringContaining("secret set page-password") })
      const refused = yield* ask(port, { path: "/api/status" })
      expect([refused.status, JSON.parse(refused.body)._tag]).toEqual([403, "PageClosed"])
      expect((yield* login(port, "anything-at-all")).status).toBe(403)
      expect((yield* ask(port, { path: "/api/status", remote: false })).status).toBe(200)
    }).pipe(Effect.scoped)
  )

  it.live("stays open when the caller says so (the demo)", () =>
    Effect.gen(function* () {
      const port = yield* served({ _tag: "open" })
      expect((yield* ask(port, { path: "/api/status" })).status).toBe(200)
      expect(JSON.parse((yield* ask(port, { path: "/api/session" })).body)).toEqual({ state: "open" })
    }).pipe(Effect.scoped)
  )
})

const EDIT_TOKEN = "an-edit-token-long-enough"

/** An editor that only lets writes through: every handler behind the guard dies, which answers 500, not 403. */
const tokenEditor: ConfigEditor = {
  access: { allowed: true, auth: "token" },
  token: Option.some(Redacted.make(EDIT_TOKEN)),
  status: Effect.die("not in this test"),
  forgetCutOffSave: Effect.die("not in this test"),
  file: Effect.die("not in this test"),
  previous: Effect.die("not in this test"),
  check: () => Effect.die("not in this test"),
  save: () => Effect.die("not in this test"),
  betweenSaves: Effect.asSome
}

/** One check from the page, as a write: the edit guard judges it before the handler. */
const write = (
  port: number,
  options: { readonly token?: string; readonly remote?: boolean; readonly cookie?: string; readonly path?: string }
) =>
  ask(port, {
    method: "POST",
    path: options.path ?? "/api/config/check",
    ...(options.remote === undefined ? {} : { remote: options.remote }),
    headers: {
      ...fromPage(port),
      ...(options.cookie === undefined ? {} : { cookie: options.cookie }),
      ...(options.token === undefined ? {} : { authorization: `Bearer ${options.token}` })
    },
    body: JSON.stringify({ text: "{}" })
  })

const local = (port: number) => ({
  host: `127.0.0.1:${port}`,
  origin: `http://127.0.0.1:${port}`,
  "x-ot-gateway": "1"
})

describe("a page on this machine only", () => {
  const tokenless: ConfigEditor = {
    ...tokenEditor,
    access: { allowed: true, auth: "none" },
    token: Option.none(),
    check: () => Effect.succeed({ valid: true, issues: [] })
  }

  it.live("asks what a proxy forwards to sign in, and takes its writes only with a token", () =>
    Effect.gen(function* () {
      const page = pageAccess("127.0.0.1", Option.some(Redacted.make("a-page-password")), Option.none())
      const port = yield* served(page, tokenless, "127.0.0.1")
      const headers = local(port)
      expect((yield* ask(port, { path: "/api/status", headers, remote: false })).status).toBe(200)
      expect((yield* ask(port, { path: "/api/status", headers })).status).toBe(401)
      const { cookie = "" } = yield* login(port, "a-page-password", headers)
      const signedIn = { ...headers, cookie: cookie.split(";")[0] ?? "" }
      expect((yield* ask(port, { path: "/api/status", headers: signedIn })).status).toBe(200)
      const check = { method: "POST" as const, path: "/api/config/check", body: JSON.stringify({ text: "{}" }) }
      const refused = yield* ask(port, { ...check, headers: signedIn })
      expect(refused).toMatchObject({ status: 403, body: expect.stringContaining("OT_GATEWAY_EDIT_TOKEN") })
      expect((yield* ask(port, { ...check, headers, remote: false })).status).toBe(200)
    }).pipe(Effect.scoped)
  )
})

describe("the edit token on a page bound to the network", () => {
  // A machine that is not signed in never gets this far: its bearer is a sign-in guess, counted by the sign-in.
  // These are the guesses of one that is, with the page password.
  const withToken = pageAccess(
    "0.0.0.0",
    Option.some(Redacted.make("a-page-password")),
    Option.some(Redacted.make(EDIT_TOKEN))
  )
  it.live("makes wrong tokens from another machine wait, never a write without one or this machine's", () =>
    Effect.gen(function* () {
      const port = yield* served(withToken, tokenEditor)
      const cookie = ((yield* login(port, "a-page-password")).cookie ?? "").split(";")[0] ?? ""
      // Writes without a token are no guesses: as many as a form's checks while typing.
      for (let i = 0; i < 8; i++) expect((yield* write(port, { cookie })).status).toBe(403)
      // This machine's wrong tokens are not counted either.
      for (let i = 0; i < 8; i++) expect((yield* write(port, { token: "wrong", remote: false })).status).toBe(403)
      // A wrong token counts whatever path it is sent to.
      for (const path of ["/api/config/check", "*api/config/check", "http://a:99999/api/config", "/no-such-page"])
        expect((yield* write(port, { cookie, token: "wrong", path })).status).toBe(403)
      expect((yield* write(port, { cookie, token: "wrong" })).status).toBe(403)
      const waiting = yield* write(port, { cookie, token: EDIT_TOKEN })
      expect([waiting.status, JSON.parse(waiting.body).message, waiting.headers["retry-after"]]).toEqual([
        403,
        "Too many wrong edit tokens. Try again in 1 s.",
        "1"
      ])
      // This machine, or an SSH tunnel, is not made to wait: the right token goes through to the handler.
      expect((yield* write(port, { token: EDIT_TOKEN, remote: false })).status).not.toBe(403)
    }).pipe(Effect.scoped)
  )
})
