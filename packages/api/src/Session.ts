/**
 * Signing in to a status page that listens on the network. On loopback the page is open; bound to the network, the
 * gateway answers another machine's `/api/*` only after a sign-in with the page password
 * (`OT_GATEWAY_PAGE_PASSWORD`), which sets a session cookie for 30 days. These three paths are the ones it answers
 * before that, outside the typed API: the page asks `GET /api/session` first, and shows its sign-in when it must.
 */
import { Schema } from "effect"

/** `GET`: whether this browser must sign in (`SessionAnswer`). */
export const SESSION_PATH = "/api/session"
/** `POST {"password": "…"}` from the page itself (same origin, `X-OT-Gateway: 1`): 200 and the cookie, or why not. */
export const LOGIN_PATH = "/api/login"
/** `POST` from the page itself: the cookie is cleared. */
export const LOGOUT_PATH = "/api/logout"

/**
 * `open`: no sign-in here (a loopback page, the gateway's own machine, the demo). `signed-in`: this browser has a
 * session. `login`: it must sign in. `closed`: the gateway has no password yet, and `message` says how to set one.
 */
export const SessionAnswer = Schema.Struct({
  state: Schema.Literals(["open", "signed-in", "login", "closed"]),
  message: Schema.optionalKey(Schema.String)
})
export type SessionAnswer = typeof SessionAnswer.Type

/** A sign-in's body. */
export const LoginRequest = Schema.Struct({ password: Schema.String.pipe(Schema.check(Schema.isMaxLength(1024))) })

/**
 * Why a sign-in or a read was refused. `LoginFailed`: a wrong password (401). `LoginThrottled`: too many wrong ones,
 * try again in `seconds` (429). `LoginRefused`: not from the page, or not a password (403, 400). `LoginRequired`
 * (401) and `PageClosed` (403) are what every other `/api/*` answers a machine that has not signed in.
 */
export const SessionRefusal = Schema.Struct({
  _tag: Schema.Literals(["LoginFailed", "LoginThrottled", "LoginRefused", "LoginRequired", "PageClosed"]),
  message: Schema.String,
  seconds: Schema.optionalKey(Schema.Number)
})
export type SessionRefusal = typeof SessionRefusal.Type
