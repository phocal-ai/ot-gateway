/**
 * Who may read a status page bound to the network: this machine, a browser that signed in, a script with the
 * password. The server's side of it (the routes, the cookie) is in StatusLogin.test.ts.
 */
import { describe, expect, it } from "@effect/vitest"
import { Option, Redacted } from "effect"
import {
  FORGET_MS,
  FREE_ATTEMPTS,
  isLocalRequest,
  issueSession,
  isValidSession,
  lockMsAfter,
  makeLoginThrottle,
  makeSessionKey,
  matchingSecret,
  pageAccess,
  readRefusal,
  SESSION_MS,
  sessionState
} from "../src/PageLogin.ts"

const none = Option.none<Redacted.Redacted>()
const password = Redacted.make("a-page-password")
const token = Redacted.make("an-edit-token-long-enough")
const now = 1_800_000_000_000
const key = new Uint8Array(32).fill(7)

describe("pageAccess", () => {
  it("asks nothing of its own machine on loopback, asks for a secret on the network, and is closed there without one", () => {
    // A loopback page too: its own machine reads without signing in, what a proxy forwards does not.
    const proxied = pageAccess("127.0.0.1", none, none)
    expect(proxied).toMatchObject({ _tag: "closed", message: expect.stringContaining("through a proxy") })
    expect(readRefusal(proxied, { local: true }, 0)).toBeUndefined()
    expect(readRefusal(proxied, { local: false }, 0)).toMatchObject({ _tag: "PageClosed" })
    expect(pageAccess("127.0.0.1", Option.some(password), none)).toMatchObject({ _tag: "login", secrets: [password] })
    expect(pageAccess("0.0.0.0", Option.some(password), none, key)).toEqual({
      _tag: "login",
      secrets: [password],
      sessionKey: key,
      signedOut: expect.anything()
    })
    expect(pageAccess("192.168.1.20", none, Option.some(token), key)).toEqual({
      _tag: "login",
      secrets: [token],
      sessionKey: key,
      signedOut: expect.anything()
    })
    expect(pageAccess("0.0.0.0", Option.some(password), Option.some(token), key)).toEqual({
      _tag: "login",
      secrets: [password, token],
      sessionKey: key,
      signedOut: expect.anything()
    })
    const closed = pageAccess("0.0.0.0", none, none)
    expect(closed).toMatchObject({ _tag: "closed", message: expect.stringContaining("secret set page-password") })
  })
})

describe("isLocalRequest", () => {
  it("takes a loopback peer that no proxy forwarded, and nothing else", () => {
    expect(isLocalRequest("127.0.0.1", {})).toBe(true)
    expect(isLocalRequest("127.3.2.1", {})).toBe(true)
    expect(isLocalRequest("::1", {})).toBe(true)
    expect(isLocalRequest("::ffff:127.0.0.1", {})).toBe(true)
    expect(isLocalRequest("192.168.1.7", {})).toBe(false)
    expect(isLocalRequest("172.17.0.1", {})).toBe(false)
    expect(isLocalRequest("127.0.0.1.example", {})).toBe(false)
    expect(isLocalRequest(undefined, {})).toBe(false)
    // A reverse proxy on the gateway connects from loopback for every client.
    expect(isLocalRequest("127.0.0.1", { "x-forwarded-for": "192.168.1.7" })).toBe(false)
    expect(isLocalRequest("127.0.0.1", { forwarded: "for=192.168.1.7" })).toBe(false)
    expect(isLocalRequest("::1", { "x-real-ip": "192.168.1.7" })).toBe(false)
    // A page bound to one LAN address: the CLI on the gateway asks it there, from that address.
    expect(isLocalRequest("192.168.1.20", {}, "192.168.1.20")).toBe(true)
    expect(isLocalRequest("::ffff:192.168.1.20", {}, "192.168.1.20")).toBe(true)
    expect(isLocalRequest("192.168.1.7", {}, "192.168.1.20")).toBe(false)
    expect(isLocalRequest("192.168.1.20", { "x-forwarded-for": "192.168.1.7" }, "192.168.1.20")).toBe(false)
    expect(isLocalRequest("0.0.0.0", {}, "0.0.0.0")).toBe(false)
  })
})

describe("sessions", () => {
  it("lasts 30 days, for the secret that signed it", () => {
    const session = issueSession(key, password, now)
    expect(isValidSession(session, [password], key, now)).toBe(true)
    expect(isValidSession(session, [token, password], key, now + SESSION_MS - 1)).toBe(true)
    expect(isValidSession(session, [password], key, now + SESSION_MS)).toBe(false)
    // A changed password ends every session.
    expect(isValidSession(session, [Redacted.make("another-password")], key, now)).toBe(false)
    expect(isValidSession(session, [], key, now)).toBe(false)
  })

  it("needs the gateway's own key: a cookie signed for the right password under another key is refused", () => {
    // Without the random key, anyone could sign a cookie for a guessed password and try it with no throttle.
    const forged = issueSession(makeSessionKey(), password, now)
    expect(isValidSession(forged, [password], key, now)).toBe(false)
    expect(makeSessionKey()).not.toEqual(makeSessionKey())
  })

  it("refuses a cookie that was changed or is no session", () => {
    const session = issueSession(key, password, now)
    const [expiresAt = "", signed = ""] = session.split(".")
    expect(isValidSession(`${Number(expiresAt) + 1}.${signed}`, [password], key, now)).toBe(false)
    expect(
      isValidSession(`${expiresAt}.${signed.replace(/.$/, (last) => (last === "0" ? "1" : "0"))}`, [password], key, now)
    ).toBe(false)
    for (const cookie of [undefined, "", ".", expiresAt, `${expiresAt}.`, `.${signed}`, "a.b", `1e99.${signed}`]) {
      expect([cookie, isValidSession(cookie, [password], key, now)]).toEqual([cookie, false])
    }
  })
})

describe("readRefusal", () => {
  const login = pageAccess("0.0.0.0", Option.some(password), Option.some(token), key)
  const closed = pageAccess("0.0.0.0", none, none)
  const remote = { local: false }

  it("lets this machine read, whatever the page asks of the others", () => {
    expect(readRefusal(login, { local: true }, now)).toBeUndefined()
    expect(readRefusal(closed, { local: true }, now)).toBeUndefined()
    expect(sessionState(login, { local: true }, now)).toBe("open")
  })

  it("asks another machine to sign in, and takes its session", () => {
    expect(readRefusal(login, remote, now)).toMatchObject({ _tag: "LoginRequired" })
    expect(sessionState(login, remote, now)).toBe("login")
    const session = issueSession(key, password, now)
    expect(readRefusal(login, { ...remote, session }, now)).toBeUndefined()
    expect(sessionState(login, { ...remote, session }, now)).toBe("signed-in")
    expect(readRefusal(login, { ...remote, session }, now + SESSION_MS)).toMatchObject({ _tag: "LoginRequired" })
    // A bearer is a guess like a typed password: the server judges it through the throttle, not this rule.
  })

  it("serves nothing to another machine while the gateway has no secret", () => {
    expect(readRefusal(closed, remote, now)).toMatchObject({ _tag: "PageClosed" })
    expect(sessionState(closed, remote, now)).toBe("closed")
  })

  it("never refuses on an open page", () => {
    expect(readRefusal({ _tag: "open" }, remote, now)).toBeUndefined()
    expect(sessionState({ _tag: "open" }, remote, now)).toBe("open")
  })
})

describe("matchingSecret", () => {
  it("finds the secret a text equals, and none for an empty or wrong one", () => {
    expect(matchingSecret("an-edit-token-long-enough", [password, token])).toBe(token)
    expect(matchingSecret("a-page-password", [password, token])).toBe(password)
    expect(matchingSecret("", [password, token])).toBeUndefined()
    expect(matchingSecret("a-page-passwor", [password])).toBeUndefined()
  })
})

describe("the sign-in's throttle", () => {
  it("lets five wrong passwords through, then waits 1 s doubling to a minute", () => {
    expect(Array.from({ length: 13 }, (_, index) => lockMsAfter(index + 1))).toEqual([
      0, 0, 0, 0, 1000, 2000, 4000, 8000, 16_000, 32_000, 60_000, 60_000, 60_000
    ])
    expect(lockMsAfter(5000)).toBe(60_000)
  })

  it("waits from the last wrong password, reads nothing meanwhile, and forgets them after a right one", () => {
    const throttle = makeLoginThrottle()
    const secrets = [password, token]
    for (let attempt = 1; attempt < FREE_ATTEMPTS; attempt++) {
      expect(throttle.attempt("wrong", secrets, 100)).toEqual({ _tag: "wrong", lockMs: 0 })
    }
    expect(throttle.attempt("wrong", secrets, 100)).toEqual({ _tag: "wrong", lockMs: 1000 })
    // The right password too, and it does not count as a wrong one.
    expect(throttle.attempt("a-page-password", secrets, 600)).toEqual({ _tag: "throttled", waitMs: 500 })
    expect(throttle.attempt("wrong", secrets, 1100)).toEqual({ _tag: "wrong", lockMs: 2000 })
    expect(throttle.attempt("wrong", secrets, 3099)).toEqual({ _tag: "throttled", waitMs: 1 })
    expect(throttle.attempt("an-edit-token-long-enough", secrets, 3100)).toEqual({ _tag: "right", secret: token })
    expect(throttle.attempt("wrong", secrets, 3100)).toEqual({ _tag: "wrong", lockMs: 0 })
  })

  it("keeps counting guesses at the edit token when the page password comes between, until time has passed", () => {
    const throttle = makeLoginThrottle()
    const secrets = [password, token]
    for (let attempt = 0; attempt < FREE_ATTEMPTS; attempt++) throttle.attempt("wrong", secrets, 0)
    expect(throttle.attempt("a-page-password", secrets, 1000)).toEqual({ _tag: "right", secret: password })
    expect(throttle.attempt("wrong", secrets, 1000)).toEqual({ _tag: "wrong", lockMs: 2000 })
    expect(throttle.attempt("wrong", secrets, 1000 + 10 * FORGET_MS)).toEqual({ _tag: "wrong", lockMs: 0 })
    // With no edit token there is nothing else to guess.
    const alone = makeLoginThrottle()
    for (let attempt = 0; attempt < FREE_ATTEMPTS; attempt++) alone.attempt("wrong", [password], 0)
    alone.attempt("a-page-password", [password], 1000)
    expect(alone.attempt("wrong", [password], 1000)).toEqual({ _tag: "wrong", lockMs: 0 })
  })
})
