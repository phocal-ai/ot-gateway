/**
 * What to check when the gateway has no broker connection, by what the connection attempt said (`broker.lastError`,
 * or a broker test's `error`): one table, first match wins, so a new case is one row. For the status page's Broker
 * card and its Broker form, as `Hints.ts` is for devices; pure, so it is tested on its own.
 */
import type { Hint } from "./Hints.ts"

/** What the page knows about the broker settings, to make a check say the actual value. */
export interface BrokerContext {
  /** `mqtt.url` as the gateway runs it. */
  readonly url: string
  /** `mqtt.username`, when the config sets one. */
  readonly username?: string | undefined
  /** The password's variable and whether it has a value, when the config names one. */
  readonly password?: { readonly variable: string; readonly set: boolean } | undefined
}

/** A checklist for a broker failure: the hint, and what kind it is, so the page can point at the right field. */
export interface BrokerHint extends Hint {
  /**
   * `password`: none is set. `login`: the broker turned the user or password away. `address`: the host or port.
   * `tls`: encryption on one side only, or a certificate. `session`: the broker dropped or refused this client.
   * `unknown`: no rule matched.
   */
  readonly kind: "password" | "login" | "address" | "tls" | "session" | "unknown"
}

interface BrokerRule {
  readonly error: RegExp
  readonly kind: BrokerHint["kind"]
  readonly meaning: string
  readonly checks: (context: BrokerContext, address: BrokerAddressParts | undefined) => ReadonlyArray<string>
}

interface BrokerAddressParts {
  readonly tls: boolean
  readonly host: string
  readonly port: number
}

/** `mqtt://host:1883` in parts; undefined for a URL that is none. */
export const brokerAddressParts = (url: string): BrokerAddressParts | undefined => {
  const parsed = URL.parse(url)
  if (parsed === null || (parsed.protocol !== "mqtt:" && parsed.protocol !== "mqtts:")) return undefined
  const tls = parsed.protocol === "mqtts:"
  const port = parsed.port === "" ? (tls ? 8883 : 1883) : Number(parsed.port)
  return { tls, host: parsed.hostname, port }
}

const loopbackHosts: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "[::1]", "::1"])

/** The port and the scheme disagree with the convention (1883 plain, 8883 TLS): the usual one-sided TLS. */
const schemeCheck = (address: BrokerAddressParts | undefined): ReadonlyArray<string> =>
  address === undefined
    ? []
    : address.tls && address.port === 1883
      ? [
          "The address says mqtts:// (TLS) on port 1883, which is usually the port without TLS: use mqtt:// there, or the broker's TLS port (usually 8883)."
        ]
      : !address.tls && address.port === 8883
        ? [
            "The address says mqtt:// (no TLS) on port 8883, which is usually the TLS port: use mqtts:// there, or the broker's port without TLS (usually 1883)."
          ]
        : []

const loopbackCheck = (address: BrokerAddressParts | undefined): ReadonlyArray<string> =>
  address !== undefined && loopbackHosts.has(address.host)
    ? [
        `${address.host} is the gateway's own machine: does the broker run there? A broker on another machine needs that machine's address.`
      ]
    : []

const where = (address: BrokerAddressParts | undefined) =>
  address === undefined ? "the broker's address" : `${address.host}, port ${address.port}`

const userCheck = (context: BrokerContext) =>
  context.username === undefined
    ? "The settings name no user: does the broker need a login? Then set the user name and the password."
    : `Is ${context.username} the user the broker knows, spelled exactly (capitals count)?`

const passwordCheck = (context: BrokerContext) =>
  context.password === undefined
    ? "No password is sent. If the broker needs one, type it into the Broker settings."
    : context.password.set
      ? "Is the password the broker's for this user? Type it in again in the Broker settings: it is never shown, so a typo cannot be seen."
      : "No password is set yet: type it into the Broker settings."

/** The rules, most specific first: the first whose pattern matches the error is the one shown. */
export const brokerHintRules: ReadonlyArray<BrokerRule> = [
  {
    error: /is not set\b/,
    kind: "password",
    meaning: "The broker settings name a login, but the gateway has no password for it, so it does not dial.",
    checks: () => [
      "Type the password into the Broker settings and save: the gateway connects with it at once.",
      "If the broker takes connections without a login, clear the user name in the Broker settings and save: the gateway then sends no login."
    ]
  },
  {
    error: /bad user name or password|not authorized|bad authentication method/i,
    kind: "login",
    meaning: "The broker answers, but turns the login away: the user name or the password is not what it expects.",
    checks: (context) => [
      userCheck(context),
      passwordCheck(context),
      "Does the broker allow this user to connect, and with this client id (its access rules)?"
    ]
  },
  {
    error: /does not speak MQTT 5|unsupported protocol version/i,
    kind: "session",
    meaning: "The broker answers, but does not speak the MQTT version the gateway asked for.",
    checks: () => [
      'Set the MQTT version in the Broker settings to "5, or 3.1.1 if the broker needs it", or to 3.1.1.',
      "Is it an MQTT broker at all at this address, not another service on the same port?"
    ]
  },
  {
    error: /client identifier not valid/i,
    kind: "session",
    meaning: "The broker answers, but refuses the gateway's client id.",
    checks: () => [
      "Does the broker allow clients by id? Set the client id in the Broker settings to one it allows.",
      "Some brokers take only short ids, or only letters and digits."
    ]
  },
  {
    error: /session taken over|same client id/i,
    kind: "session",
    meaning: "Another client connects with the same client id, so the broker drops this gateway each time.",
    checks: () => [
      "Does a second gateway, or a copy of this one (an old container, a test on a laptop), run with the same config?",
      "Give each gateway a client id of its own in the Broker settings."
    ]
  },
  {
    error: /\bbanned\b|server busy|server unavailable|quota exceeded|connection rate exceeded/i,
    kind: "session",
    meaning: "The broker answers, but does not take this connection right now.",
    checks: () => [
      "Is the broker overloaded or still starting? The gateway keeps trying.",
      "Does the broker limit connections for this user or address (a quota, a ban after failed logins)?"
    ]
  },
  {
    error: /certificate|self[- ]signed|altname|handshake|\bSSL\b|\bTLS\b|wrong version number|EPROTO/i,
    kind: "tls",
    meaning: "The gateway reaches the address, but the encrypted (TLS) connection cannot be set up.",
    checks: (_context, address) => [
      ...schemeCheck(address),
      "Does the broker's certificate name the host in the address, and is it still valid? The gateway's clock must be right too.",
      "A broker with a certificate from a private authority needs that authority given to the gateway.",
      "Does the broker speak TLS on this port at all? mqtt:// is for a port without it."
    ]
  },
  {
    error: /host name .{0,255} not found|ENOTFOUND|EAI_AGAIN/i,
    kind: "address",
    meaning: "The gateway cannot find the broker's host name.",
    checks: (_context, address) => [
      `Is the host name spelled right${address === undefined ? "" : ` (${address.host})`}?`,
      "Can the gateway's machine look names up (DNS)? The broker's IP address in its place works without.",
      "A name that only another network knows (a VPN, an office network) is not found from here."
    ]
  },
  {
    error: /connection refused/i,
    kind: "address",
    meaning: "The broker's machine answers, but nothing takes connections on that port.",
    checks: (_context, address) => [
      `Is the broker running, and listening on ${where(address)}?`,
      ...loopbackCheck(address),
      ...schemeCheck(address),
      "Does the broker listen on the network, not only on its own machine (its listener or bind address)?"
    ]
  },
  {
    error: /unreachable|no route to/i,
    kind: "address",
    meaning: "The gateway's machine has no way to the broker's address.",
    checks: (_context, address) => [
      "Is the gateway's network up: cable or Wi-Fi, an address, a gateway to other networks?",
      `Is the address right${address === undefined ? "" : ` (${address.host})`}, and is the broker's machine switched on?`,
      "Is the broker on a network this machine reaches (another VLAN, a VPN that is down)?"
    ]
  },
  {
    error: /no CONNACK|timed out|no answer|expected CONNACK|unreadable CONNACK/i,
    kind: "address",
    meaning: "Nothing answers as an MQTT broker at the address in time.",
    checks: (_context, address) => [
      `Is the address right, and the broker's machine switched on (${where(address)})?`,
      ...schemeCheck(address),
      "Is a firewall between the gateway and the broker dropping the port?",
      "TLS on one side only looks like this too: mqtts:// for a TLS port (usually 8883), mqtt:// for one without (usually 1883)."
    ]
  },
  {
    error:
      /broker silent|connection closed|connection lost|closed by the peer|broker disconnected|PINGREQ|read failed|write failed/i,
    kind: "session",
    meaning: "The connection was there and broke: the broker closed it, or the network between them dropped.",
    checks: () => [
      "Did the broker restart, or its machine? The gateway keeps trying and connects again by itself.",
      "Is the network between the gateway and the broker steady (Wi-Fi, a mobile uplink, a VPN)?",
      "Does another client use the same client id? The broker then drops one of the two each time."
    ]
  }
]

const fallback = (address: BrokerAddressParts | undefined): BrokerHint => ({
  kind: "unknown",
  meaning: "The gateway has no connection to the broker.",
  checks: [
    `Is the broker running and reachable at ${where(address)}?`,
    "Are the user name and the password the broker's?",
    "The gateway's log says what each attempt answered."
  ]
})

/** How much of an error is searched for its cause. */
const MAX_ERROR_LENGTH = 1000

/**
 * What to check for a broker that does not connect. `error` is what the last attempt said; without one (not tried
 * yet, or an older gateway) the general list.
 */
export const brokerWhatToCheck = (error: string | undefined, context: BrokerContext): BrokerHint => {
  const address = brokerAddressParts(context.url)
  if (error === undefined) return fallback(address)
  // Without the host's own name: a broker called tls.example or lost.example is not a TLS or a session problem.
  // Cut: the broker may choose the text, and what tells the cause comes first.
  const said = error.slice(0, MAX_ERROR_LENGTH)
  const words = address === undefined || address.host === "" ? said : said.replaceAll(address.host, "the-host")
  const rule = brokerHintRules.find((candidate) => candidate.error.test(words))
  return rule === undefined
    ? fallback(address)
    : { kind: rule.kind, meaning: rule.meaning, checks: rule.checks(context, address) }
}
