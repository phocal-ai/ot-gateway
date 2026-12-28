/** What the page makes of the gateway's answers about signing in. */
import { describe, expect, it } from "@effect/vitest"
import { afterEach, vi } from "vitest"
import { forgetTokens, readToken, storeToken } from "../src/lib/editor-api.ts"
import { sessionOf, signInOf, signOutProblem, waitText } from "../src/lib/session.ts"

describe("sessionOf", () => {
  it("reads the gateway's four states", () => {
    expect(sessionOf(200, { state: "open" })).toEqual({ state: "open" })
    expect(sessionOf(200, { state: "signed-in" })).toEqual({ state: "signed-in" })
    expect(sessionOf(200, { state: "login" })).toEqual({ state: "login" })
    expect(sessionOf(200, { state: "closed", message: "Run ot-gateway secret set page-password." })).toEqual({
      state: "closed",
      message: "Run ot-gateway secret set page-password."
    })
  })

  it("is unknown for a gateway that does not say, so the page goes on as before", () => {
    // A release before the sign-in answers the page's shell or 404.
    expect(sessionOf(404, undefined)).toEqual({ state: "unknown" })
    expect(sessionOf(200, undefined)).toEqual({ state: "unknown" })
    expect(sessionOf(200, { state: "something-new" })).toEqual({ state: "unknown" })
    expect(sessionOf(421, "Misdirected request")).toEqual({ state: "unknown" })
  })
})

describe("signInOf", () => {
  it("tells a sign-in from a wrong password, a wait and a closed page", () => {
    expect(signInOf(200, { state: "signed-in" })).toEqual({ _tag: "signed-in" })
    expect(signInOf(401, { _tag: "LoginFailed", message: "Wrong password." })).toEqual({ _tag: "wrong" })
    expect(signInOf(429, { _tag: "LoginThrottled", message: "Too many.", seconds: 7.2 })).toEqual({
      _tag: "wait",
      seconds: 8
    })
    expect(signInOf(403, { _tag: "PageClosed", message: "No password." })).toEqual({
      _tag: "closed",
      message: "No password."
    })
    expect(signInOf(403, { _tag: "LoginRefused", message: "Not from the page." })).toEqual({
      _tag: "failed",
      message: "Not from the page."
    })
    expect(signInOf(502, undefined)).toEqual({ _tag: "failed", message: "The gateway answered 502." })
    // 200 with something else is no sign-in.
    expect(signInOf(200, "<html>")).toEqual({ _tag: "failed", message: "The gateway answered 200." })
  })
})

describe("waitText", () => {
  it("says seconds under a minute and minutes from there", () => {
    expect(waitText(1)).toBe("Try again in 1 s.")
    expect(waitText(59)).toBe("Try again in 59 s.")
    expect(waitText(60)).toBe("Try again in 1 min.")
  })
})

describe("signOutProblem", () => {
  it("is signed out only when the gateway said so", () => {
    expect(signOutProblem(200)).toBeUndefined()
    expect(signOutProblem(403)).toContain("answered 403")
    expect(signOutProblem(undefined)).toContain("still signed in")
  })
})

const storage = () => {
  const values = new Map<string, string>()
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key)
  }
}

describe("the edit token", () => {
  afterEach(() => vi.unstubAllGlobals())

  it("ends with the session in every tab of the browser", () => {
    const localStorage = storage()
    const [a, b] = [
      { localStorage, sessionStorage: storage() },
      { localStorage, sessionStorage: storage() }
    ]
    vi.stubGlobal("window", b)
    storeToken("typed in b")
    expect(readToken()).toBe("typed in b")
    // Signed out in the other tab.
    vi.stubGlobal("window", a)
    forgetTokens()
    vi.stubGlobal("window", b)
    expect(readToken()).toBeUndefined()
    storeToken("typed again")
    expect(readToken()).toBe("typed again")
  })
})
