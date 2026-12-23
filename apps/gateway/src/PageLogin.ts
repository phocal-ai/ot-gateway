/**
 * Who may read the status page and its API. On loopback (the default) the page is reached on the machine or through
 * an SSH tunnel, and it is open. Bound to the network (`status.bindAddress: "0.0.0.0"`, to open it from a phone),
 * it answers nothing but the sign-in to another machine:
 *
 * - **A page password**, `OT_GATEWAY_PAGE_PASSWORD` in `ot-gateway.env` (`ot-gateway secret set page-password`).
 *   The page asks for it once and gets a session cookie for 30 days. The edit token signs in too: whoever may
 *   change the gateway may read it.
 * - **No secret, no page.** Without a password or an edit token the page is closed to the network and says how to
 *   set one: values, topics and device addresses are never open to every machine on a building's network.
 * - **This machine stays in.** A request from a loopback address, or from the page's own bind address, that no
 *   proxy forwarded (the CLI, `curl`, an SSH tunnel) needs no sign-in, as on a loopback page. A reverse proxy on
 *   the gateway must send a forwarding header (`X-Forwarded-For`), or what it forwards counts as this machine's.
 * - **Scripts** send the password as `Authorization: Bearer <password>`, as the CLI does with `--url`.
 * - **Slow guessing.** After five wrong passwords in a row, typed into the page or sent as a bearer, the next try
 *   waits, 1 s doubling to 60 s, for everyone. A browser that is signed in reads on.
 *
 * The login protects reading. A change still goes through the edit guard (EditGuard.ts) and needs the edit token.
 * The page is plain HTTP: the password and the cookie cross the network unencrypted, as the page's data does.
 *
 * The session is the cookie itself: when it ends and an HMAC of that under a key made from the secret and a random
 * key the gateway draws when it starts (`sessionKey`) and keeps nowhere else. Without that random key a cookie could
 * be signed by anyone for a guessed password and tried with no throttle, and a sniffed cookie could be cracked
 * offline. The gateway keeps no list of sessions; a restart or a changed secret ends every one, and the page asks
 * again. A cookie's end is wall-clock time: a clock that steps forward ends a session early.
 */
import { Config, Option, Redacted } from "effect"
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import { EDIT_TOKEN_VARIABLE, isLoopbackAddress, MIN_EDIT_TOKEN_LENGTH } from "./EditGuard.ts"

/** The variable that holds the status page's password. */
export const PAGE_PASSWORD_VARIABLE = "OT_GATEWAY_PAGE_PASSWORD"

/** The page the CLI's page password is kept for (`http(s)://host:port`): it is sent to that origin and no other. */
export const PAGE_URL_VARIABLE = "OT_GATEWAY_PAGE_URL"

/** The shortest page password the gateway takes: a shorter one counts as not set. */
export const MIN_PAGE_PASSWORD_LENGTH = 8

/** `OT_GATEWAY_PAGE_PASSWORD` as it is set, when it is not empty. */
export const pagePasswordAsSet = Config.Redacted(PAGE_PASSWORD_VARIABLE).pipe(
  Config.option,
  Config.map(Option.filter((password) => Redacted.value(password) !== ""))
)

/** Whether a password as set is long enough to be one. */
export const isUsablePassword = (password: Redacted.Redacted) =>
  Redacted.value(password).length >= MIN_PAGE_PASSWORD_LENGTH

/** `OT_GATEWAY_PAGE_PASSWORD`, when it is set and long enough. */
export const pagePassword = pagePasswordAsSet.pipe(Config.map(Option.filter(isUsablePassword)))

/** How the page answers a machine that is not this one. */
export type PageAccess =
  /** The demo (simulated values, no config): no sign-in. */
  | { readonly _tag: "open" }
  /**
   * With a secret: a request that is not this machine's own signs in with one of them. Sessions are signed with
   * `sessionKey` too, random for each start of the gateway.
   */
  | {
      readonly _tag: "login"
      readonly secrets: ReadonlyArray<Redacted.Redacted>
      readonly sessionKey: Uint8Array
      /** Sessions signed out before they expired: refused from then on, though their signature holds. */
      readonly signedOut?: SignedOut
    }
  /** Without a secret: nothing is served to a request that is not this machine's own. */
  | { readonly _tag: "closed"; readonly message: string }

export const closedMessage = (bindAddress: string) =>
  `The status page listens on ${bindAddress} and has no password, so it is closed to other machines. ` +
  `On the gateway, run ot-gateway secret set page-password and restart it (or set ${PAGE_PASSWORD_VARIABLE} in ` +
  `ot-gateway.env, ${MIN_PAGE_PASSWORD_LENGTH} characters or more); the page then asks for it once.`

/** The same for a page on this machine only: what is not its own request came through a proxy. */
export const PROXIED_CLOSED_MESSAGE =
  "This request came through a proxy, and the status page has no password, so it is closed to everything but the " +
  "gateway's own machine. On the gateway, run ot-gateway secret set page-password and restart it; the page then asks " +
  "for it once."

/** A key for signing sessions: 32 random bytes, drawn once for each start of the gateway. */
export const makeSessionKey = (): Uint8Array => randomBytes(32)

/** The most signed-out sessions kept: past it the oldest goes (it still expires on its own within 30 days). */
export const MAX_SIGNED_OUT = 1024

/** Cookies signed out before they expired, each until its own expiry; at most `MAX_SIGNED_OUT`, in memory. */
export interface SignedOut {
  readonly add: (cookie: string, nowMs: number) => void
  readonly has: (cookie: string, nowMs: number) => boolean
}

/** A session cookie's expiry, the Unix ms before its dot. */
const expiryOf = (cookie: string) => Number(cookie.slice(0, Math.max(cookie.indexOf("."), 0)))

export const makeSignedOut = (): SignedOut => {
  const cookies = new Map<string, number>()
  const prune = (nowMs: number) => {
    for (const [cookie, expiresAt] of cookies) if (expiresAt <= nowMs) cookies.delete(cookie)
  }
  return {
    add: (cookie, nowMs) => {
      prune(nowMs)
      if (cookies.size >= MAX_SIGNED_OUT) {
        const oldest = cookies.keys().next()
        if (oldest.done !== true) cookies.delete(oldest.value)
      }
      cookies.set(cookie, expiryOf(cookie))
    },
    has: (cookie, nowMs) => {
      const expiresAt = cookies.get(cookie)
      return expiresAt !== undefined && expiresAt > nowMs
    }
  }
}

/**
 * How the page answers a request that is not this machine's own (`isLocalRequest`). It holds on a loopback page too:
 * a reverse proxy on the gateway reaches it for clients anywhere, and says so with a forwarding header.
 */
export const pageAccess = (
  bindAddress: string,
  password: Option.Option<Redacted.Redacted>,
  editToken: Option.Option<Redacted.Redacted>,
  sessionKey: Uint8Array = makeSessionKey()
): PageAccess => {
  // An edit token too short to edit with (`MIN_EDIT_TOKEN_LENGTH`) does not sign in either.
  const token = Option.filter(editToken, (each) => Redacted.value(each).length >= MIN_EDIT_TOKEN_LENGTH)
  const secrets = [...Option.toArray(password), ...Option.toArray(token)]
  return secrets.length === 0
    ? { _tag: "closed", message: isLoopbackAddress(bindAddress) ? PROXIED_CLOSED_MESSAGE : closedMessage(bindAddress) }
    : { _tag: "login", secrets, sessionKey, signedOut: makeSignedOut() }
}

/** A peer address of this machine itself: `127.x.x.x`, `::1`, or the first as an IPv4-mapped IPv6 address. */
export const isLoopbackPeer = (address: string) => {
  const peer = address.toLowerCase().replace(/^::ffff:/, "")
  return peer === "::1" || /^127(\.\d{1,3}){3}$/.test(peer)
}

/** The headers a reverse proxy adds: a request that carries one came from elsewhere, whatever its peer address. */
const FORWARDED_HEADERS = ["forwarded", "x-forwarded-for", "x-forwarded-host", "x-real-ip"] as const

/**
 * Whether a request comes from this machine itself: a loopback peer, or one at the page's own address (the CLI on
 * the gateway asks a page bound to one LAN address there, and no other machine has that address), and no proxy's
 * header. A reverse proxy on the gateway connects from loopback for every client, so what it forwards is never
 * local.
 */
export const isLocalRequest = (
  remoteAddress: string | undefined,
  headers: Readonly<Record<string, unknown>>,
  bindAddress?: string
) => {
  if (remoteAddress === undefined) return false
  const peer = remoteAddress.toLowerCase().replace(/^::ffff:/, "")
  const own = bindAddress !== undefined && bindAddress !== "0.0.0.0" && bindAddress !== "::" && peer === bindAddress
  return (isLoopbackPeer(peer) || own) && FORWARDED_HEADERS.every((name) => headers[name] === undefined)
}

/** The session cookie's name. */
export const SESSION_COOKIE = "ot_gateway_session"

/** How long a sign-in lasts: 30 days. */
export const SESSION_MS = 30 * 24 * 3_600_000

const digest = (text: string) => createHash("sha256").update(text).digest()

/** Equal texts, compared in constant time (over their hashes, so the length does not show either). */
const sameText = (given: string, expected: string) => timingSafeEqual(digest(given), digest(expected))

/** The secret `given` equals, if any. Every secret is compared, so the time does not say which one is set. */
export const matchingSecret = (given: string, secrets: ReadonlyArray<Redacted.Redacted>) => {
  let found: Redacted.Redacted | undefined
  for (const secret of secrets) {
    if (sameText(given, Redacted.value(secret)) && found === undefined) found = secret
  }
  return found
}

/** The HMAC of `expiresAt` under a key made from the gateway's random `sessionKey` and `secret`. */
const signature = (sessionKey: Uint8Array, secret: Redacted.Redacted, expiresAt: string) => {
  const key = createHmac("sha256", sessionKey)
    .update("ot-gateway status page session v2\0")
    .update(Redacted.value(secret))
    .digest()
  return createHmac("sha256", key).update(expiresAt).digest("hex")
}

/** A session cookie's value for a sign-in with `secret` at `nowMs` (Unix ms): `<expires at>.<signature>`. */
export const issueSession = (sessionKey: Uint8Array, secret: Redacted.Redacted, nowMs: number) => {
  const expiresAt = String(Math.floor(nowMs) + SESSION_MS)
  return `${expiresAt}.${signature(sessionKey, secret, expiresAt)}`
}

/** Whether a session cookie was issued under `sessionKey` for one of `secrets` and has not ended. */
export const isValidSession = (
  cookie: string | undefined,
  secrets: ReadonlyArray<Redacted.Redacted>,
  sessionKey: Uint8Array,
  nowMs: number
) => {
  if (cookie === undefined) return false
  const dot = cookie.indexOf(".")
  const expiresAt = cookie.slice(0, Math.max(dot, 0))
  const signed = cookie.slice(dot + 1)
  if (!/^\d{1,16}$/.test(expiresAt) || !/^[0-9a-f]{64}$/.test(signed)) return false
  let valid = false
  for (const secret of secrets) {
    if (sameText(signed, signature(sessionKey, secret, expiresAt))) valid = true
  }
  return valid && Number(expiresAt) > nowMs
}

/** The password a script sent as `Authorization: Bearer <password>`. */
export const bearerOf = (authorization: string | undefined) =>
  authorization?.startsWith("Bearer ") === true ? authorization.slice("Bearer ".length) : undefined

/** What a read is judged by. */
export interface ReadRequest {
  /** From this machine itself (`isLocalRequest`). */
  readonly local: boolean
  /** The session cookie's value, when the request has one. */
  readonly session?: string | undefined
}

/** A machine that may not read yet, and what the page shows it. */
export type ReadRefusal =
  | { readonly _tag: "LoginRequired"; readonly message: string }
  | { readonly _tag: "PageClosed"; readonly message: string }

export const LOGIN_REQUIRED_MESSAGE =
  "Sign in to read this gateway: open the status page and enter the page password, or send it as " +
  "Authorization: Bearer <password>."

/**
 * Why a read of the API is refused, or undefined when it may go on: this machine, or a browser with a session. A
 * password sent as a bearer is a guess like one typed into the page, so the server judges it through the throttle
 * (`LoginThrottle.attempt`), not here.
 */
export const readRefusal = (access: PageAccess, request: ReadRequest, nowMs: number): ReadRefusal | undefined => {
  if (access._tag === "open" || request.local) return undefined
  if (access._tag === "closed") return { _tag: "PageClosed", message: access.message }
  const signedOut = request.session !== undefined && access.signedOut?.has(request.session, nowMs) === true
  if (!signedOut && isValidSession(request.session, access.secrets, access.sessionKey, nowMs)) return undefined
  return { _tag: "LoginRequired", message: LOGIN_REQUIRED_MESSAGE }
}

/** What `GET /api/session` tells the page before it asks for anything else. */
export type SessionState = "open" | "signed-in" | "login" | "closed"

export const sessionState = (access: PageAccess, request: ReadRequest, nowMs: number): SessionState => {
  if (access._tag === "open") return "open"
  const refusal = readRefusal(access, request, nowMs)
  // This machine itself reads without a session: nothing to sign in to or out of.
  if (refusal === undefined) return request.local ? "open" : "signed-in"
  return refusal._tag === "PageClosed" ? "closed" : "login"
}

/** Wrong passwords in a row that cost nothing: a person's typos. */
export const FREE_ATTEMPTS = 5

/** The longest the sign-in waits after a wrong password. */
export const MAX_LOCK_MS = 60_000

/** How long the sign-in waits after the `failures`th wrong password in a row: 0 for the first five, then 1 s doubling. */
export const lockMsAfter = (failures: number) =>
  failures < FREE_ATTEMPTS ? 0 : Math.min(MAX_LOCK_MS, 1000 * 2 ** Math.min(failures - FREE_ATTEMPTS, 10))

/** What became of one try at the password. */
export type Attempt =
  /** Not looked at: the sign-in waits `waitMs` more after wrong ones. */
  | { readonly _tag: "throttled"; readonly waitMs: number }
  | { readonly _tag: "right"; readonly secret: Redacted.Redacted }
  /** Wrong; the next try waits `lockMs` (0 for the first few). */
  | { readonly _tag: "wrong"; readonly lockMs: number }

/**
 * Wrong passwords in a row, for everyone at once: an address is free to choose on a LAN, so counting per address
 * would slow nobody. Times are monotonic milliseconds.
 */
export interface LoginThrottle {
  /**
   * One try at `nowMs`: refused unread while the sign-in waits, else compared and counted, in one synchronous
   * step, so tries that arrive together cannot all be looked at before the first wrong one counts.
   */
  readonly attempt: (given: string, secrets: ReadonlyArray<Redacted.Redacted>, nowMs: number) => Attempt
}

/** How long until one wrong try fewer counts, where a right one does not clear them. */
export const FORGET_MS = 5 * 60_000

export const makeLoginThrottle = (): LoginThrottle => {
  let failures = 0
  let failedAt = 0
  let lockedUntil = 0
  return {
    attempt: (given, secrets, nowMs) => {
      if (lockedUntil > nowMs) return { _tag: "throttled", waitMs: lockedUntil - nowMs }
      const secret = matchingSecret(given, secrets)
      if (secret !== undefined) {
        // Only the last one, the strongest (`pageAccess`), starts the count over.
        if (secret === secrets.at(-1)) failures = 0
        lockedUntil = 0
        return { _tag: "right", secret }
      }
      failures = Math.max(0, failures - Math.floor((nowMs - failedAt) / FORGET_MS)) + 1
      failedAt = nowMs
      const lockMs = lockMsAfter(failures)
      lockedUntil = nowMs + lockMs
      return { _tag: "wrong", lockMs }
    }
  }
}

/**
 * Wrong edit tokens in a row, for each of a write's `senders`: its session of the page, so that one browser cannot keep
 * the others from saving with the right token, and its address, which counts ten to one, so that a new session does not
 * start over. Waited out as the sign-in does (`lockMsAfter`): five free, then 1 s doubling to a minute. Times are
 * monotonic milliseconds.
 */
export interface EditThrottle {
  /** How long a write must still wait before its token is looked at; 0 when it may be. */
  readonly waitMs: (sender: EditSender, nowMs: number) => number
  /** The write's token was judged: wrong counts, right starts the count over. The wait it starts, in ms. */
  readonly judged: (sender: EditSender, right: boolean, nowMs: number) => number
}

export interface EditSender {
  readonly address: string
  /** Its session, when it is one the gateway gave. */
  readonly session?: string | undefined
}

/** The senders the throttle remembers; past it the one that failed longest ago is forgotten. */
const MAX_SENDERS = 256
/** Wrong tokens from one address that count as one from one session. */
const PER_ADDRESS = 10

/** Each key of a sender and how many wrong tokens count as one for it; an address without a session is one. */
const keysOf = ({ address, session }: EditSender): ReadonlyArray<readonly [key: string, perCount: number]> =>
  session === undefined
    ? [[`address ${address}`, 1]]
    : [
        [`session ${session}`, 1],
        [`sessions of ${address}`, PER_ADDRESS]
      ]

export const makeEditThrottle = (): EditThrottle => {
  /** In the order of their last wrong token. */
  const senders = new Map<string, { readonly failures: number; readonly lockedUntil: number }>()
  const waitOf = (key: string, nowMs: number) => Math.max(0, (senders.get(key)?.lockedUntil ?? 0) - nowMs)
  const judge = (key: string, perCount: number, right: boolean, nowMs: number) => {
    const failures = (senders.get(key)?.failures ?? 0) + 1
    senders.delete(key)
    if (right) return 0
    const oldest = senders.size >= MAX_SENDERS ? senders.keys().next() : undefined
    if (oldest !== undefined && oldest.done !== true) senders.delete(oldest.value)
    const lockMs = lockMsAfter(Math.floor(failures / perCount))
    senders.set(key, { failures, lockedUntil: nowMs + lockMs })
    return lockMs
  }
  return {
    waitMs: (sender, nowMs) => Math.max(...keysOf(sender).map(([key]) => waitOf(key, nowMs))),
    judged: (sender, right, nowMs) =>
      Math.max(...keysOf(sender).map(([key, perCount]) => judge(key, perCount, right, nowMs)))
  }
}

/** The variables whose values sign in, for the messages that name them. */
export const LOGIN_VARIABLES = [PAGE_PASSWORD_VARIABLE, EDIT_TOKEN_VARIABLE] as const
