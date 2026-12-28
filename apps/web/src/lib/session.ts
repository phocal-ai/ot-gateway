/**
 * Signing in to a status page that listens on the network (`@ot-gateway/api`, Session.ts). The page asks the
 * gateway first whether this browser must sign in, before any poll starts, and shows the sign-in when it must. The
 * session is a cookie the browser keeps and sends by itself; the page never sees it, and keeps no password.
 */
import {
  EDIT_HEADER,
  EDIT_HEADER_VALUE,
  LOGIN_PATH,
  LOGOUT_PATH,
  SESSION_PATH,
  SessionAnswer,
  SessionRefusal
} from "@ot-gateway/api"
import { Option, Schema } from "effect"

/**
 * What the page shows: `checking` until the gateway said, the gateway's own four states, and `unknown` when it did
 * not say (unreachable, or a release before the sign-in): the page then goes on as it always did.
 */
export type Session =
  | { readonly state: "checking" | "open" | "signed-in" | "login" | "unknown" }
  | { readonly state: "closed"; readonly message: string }

/** Fired on `window` by the status poll when it got no status: the sign-in asks the gateway whether it must show. */
export const SESSION_CHECK_EVENT = "ot-gateway-session-check"

const decodeAnswer = Schema.decodeUnknownOption(SessionAnswer)
const decodeRefusal = Schema.decodeUnknownOption(SessionRefusal)

/** The session a `GET /api/session` answer means; anything but the gateway's own answer is `unknown`. */
export const sessionOf = (status: number, body: unknown): Session => {
  const answer = status === 200 ? decodeAnswer(body) : Option.none()
  if (Option.isNone(answer)) return { state: "unknown" }
  return answer.value.state === "closed"
    ? { state: "closed", message: answer.value.message ?? "This gateway has no page password yet." }
    : { state: answer.value.state }
}

/** What became of a sign-in. */
export type SignIn =
  | { readonly _tag: "signed-in" }
  | { readonly _tag: "wrong" }
  /** Too many wrong passwords: the next try counts in `seconds`. */
  | { readonly _tag: "wait"; readonly seconds: number }
  | { readonly _tag: "closed"; readonly message: string }
  | { readonly _tag: "failed"; readonly message: string }

/** The outcome a `POST /api/login` answer means. */
export const signInOf = (status: number, body: unknown): SignIn => {
  if (status === 200 && Option.isSome(decodeAnswer(body))) return { _tag: "signed-in" }
  const refusal = decodeRefusal(body)
  if (Option.isNone(refusal)) return { _tag: "failed", message: `The gateway answered ${status}.` }
  const { _tag, message, seconds } = refusal.value
  if (_tag === "LoginFailed") return { _tag: "wrong" }
  if (_tag === "LoginThrottled") return { _tag: "wait", seconds: Math.max(1, Math.ceil(seconds ?? 1)) }
  if (_tag === "PageClosed") return { _tag: "closed", message }
  return { _tag: "failed", message }
}

/** `Try again in 12 s.`, `Try again in 1 min.`: how long the sign-in waits. */
export const waitText = (seconds: number) =>
  seconds < 60 ? `Try again in ${seconds} s.` : `Try again in ${Math.ceil(seconds / 60)} min.`

const pageHeaders = { [EDIT_HEADER]: EDIT_HEADER_VALUE, "content-type": "application/json" }

const answerOf = async (response: Response) => {
  const body: unknown = await response.json().catch(() => undefined)
  return { status: response.status, body }
}

/** Whether this browser must sign in, within three seconds; `unknown` when the gateway does not say. */
export const fetchSession = async (): Promise<Session> => {
  try {
    const response = await fetch(SESSION_PATH, { cache: "no-store", signal: AbortSignal.timeout(3000) })
    const { status, body } = await answerOf(response)
    return sessionOf(status, body)
  } catch {
    return { state: "unknown" }
  }
}

export const signIn = async (password: string): Promise<SignIn> => {
  try {
    const response = await fetch(LOGIN_PATH, {
      method: "POST",
      headers: pageHeaders,
      body: JSON.stringify({ password }),
      signal: AbortSignal.timeout(5000)
    })
    const { status, body } = await answerOf(response)
    return signInOf(status, body)
  } catch {
    return { _tag: "failed", message: "The gateway did not answer." }
  }
}

/** What to say when a sign-out did not reach its end: the browser still holds the session. */
export const signOutProblem = (status: number | undefined) =>
  status !== undefined && status >= 200 && status < 300
    ? undefined
    : `Not signed out: the gateway ${status === undefined ? "did not answer" : `answered ${status}`}. This browser is still signed in; try again.`

/** Ends the session at the gateway, which clears the cookie; why not, when it did not. */
export const signOut = async (): Promise<string | undefined> => {
  try {
    const response = await fetch(LOGOUT_PATH, {
      method: "POST",
      headers: pageHeaders,
      signal: AbortSignal.timeout(5000)
    })
    return signOutProblem(response.status)
  } catch {
    return signOutProblem(undefined)
  }
}
