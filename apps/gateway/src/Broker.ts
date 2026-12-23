/**
 * The broker in a config, from the command line, so no MQTT client of its own is needed on the machine:
 *
 * - `ot-gateway broker` connects, says which MQTT the broker speaks and what it allows, and sends a message
 *   through it and back.
 * - `ot-gateway publish` sends one message, retained or not; an empty retained one clears the topic.
 *
 * Both connect with a client id of their own, so they run next to the gateway without taking its session.
 */
import { topicPrefixOf } from "@ot-gateway/core"
import type { GatewayConfig, MqttSettings, Network } from "@ot-gateway/core"
import {
  type ConnectionInfo,
  makeMqttClient,
  type MqttClientOptions,
  MqttConnectionError,
  type MqttRejected,
  brokerSocket,
  readBrokerPassword
} from "@ot-gateway/mqtt"
import { Deferred, Effect, Option, Random, Result, Schema } from "effect"
import { dirname, resolve } from "node:path"
import { envSource } from "./EnvFile.ts"
import { composeFolderOf } from "./Folder.ts"
import { configFileOf } from "./LoadConfig.ts"
import { plural } from "./Words.ts"

/** Where `--broker` takes the password from, as the config's `mqtt.passwordEnv` would name it. */
export const BROKER_PASSWORD_ENV = "OT_GATEWAY_BROKER_PASSWORD"

/** The broker `OT_GATEWAY_BROKER_PASSWORD` is kept for: `--broker` sends it to that broker and no other. */
export const BROKER_URL_ENV = "OT_GATEWAY_BROKER_URL"

/** The variable a config names for the broker password unless a person chose another (`init`). */
export const DEFAULT_PASSWORD_ENV = "MQTT_PASSWORD"

/** How long the first dial may take, past the client's own connect timeout, before the command gives up. */
const DIAL_TIMEOUT = "15 seconds"
/** How long the round trip of `broker` waits for its message to come back. */
const ROUND_TRIP_TIMEOUT = "5 seconds"

/**
 * Why a broker command failed, for scripts and agents (`code` in `--json`): nothing answered at the address
 * (`broker-unreachable`), something did but not in time (`broker-timeout`), the broker turned the login away
 * (`broker-login-refused`) or the connection (`broker-refused`), the round trip's message did not come back
 * (`no-round-trip`), the broker went away during a `watch` (`broker-lost`), or the password variable the config
 * names is not set (`password-unset`) or holds something not kept for this broker (`broker-password-held`), or a file of `mqtt.tls` cannot be used (`tls-file-unusable`), so nothing was
 * sent. Over TLS, the broker's certificate did not pass (`broker-certificate`), or the broker asked for a client
 * certificate and did not get one it accepts (`client-certificate`).
 */
/** A broker's host and port, the port by its scheme when the URL leaves it out (1883, or 8883 for TLS). */
export const brokerEndpoint = (url: URL) =>
  `${url.hostname.toLowerCase()}:${url.port === "" ? (url.protocol === "mqtts:" ? "8883" : "1883") : url.port}`

/** Whether two broker URLs name the same broker: the same scheme (mqtt or mqtts), host and port. */
export const sameBroker = (a: string, b: string) => {
  const first = URL.parse(a)
  const second = URL.parse(b)
  return (
    first !== null &&
    second !== null &&
    first.protocol === second.protocol &&
    brokerEndpoint(first) === brokerEndpoint(second)
  )
}

export const BrokerFailureCode = Schema.Literals([
  "broker-unreachable",
  "broker-timeout",
  "broker-login-refused",
  "broker-refused",
  "no-round-trip",
  "broker-lost",
  "password-unset",
  "broker-password-held",
  "tls-file-unusable",
  "broker-certificate",
  "client-certificate",
  "usage"
])
export type BrokerFailureCode = typeof BrokerFailureCode.Type

export class BrokerCommandError extends Schema.TaggedError<BrokerCommandError>()("BrokerCommandError", {
  message: Schema.String,
  code: Schema.optionalKey(BrokerFailureCode),
  /** What to check next, one sentence. */
  hint: Schema.optionalKey(Schema.String)
}) {}

/**
 * Why the variable `settings.passwordEnv` names is not sent to the broker, or undefined when it may be. The gateway's
 * own container may write the config, which names both, so the file alone does not decide which of a shell's variables
 * goes where: the value comes from the env file beside the config (or the one `OT_GATEWAY_ENV_FILE` names), or the
 * shell set a variable that is there for a broker password (`MQTT_PASSWORD`, `OT_GATEWAY_BROKER_PASSWORD`), or bound
 * another to this broker with `OT_GATEWAY_BROKER_URL`. Settings that come from no config file are the caller's own.
 */
export const configPasswordHeld = (
  settings: MqttSettings,
  env: Readonly<Record<string, string | undefined>> = process.env,
  sources: (name: string) => string | undefined = envSource
): BrokerCommandError | undefined => {
  const name = settings.passwordEnv
  const config = configFileOf(settings)
  if (name === undefined || config === undefined || (env[name] ?? "") === "") return undefined
  const file = sources(name)
  if (file === undefined) {
    if (name === DEFAULT_PASSWORD_ENV || name === BROKER_PASSWORD_ENV) return undefined
    const bound = env[BROKER_URL_ENV]
    if (bound !== undefined && sources(BROKER_URL_ENV) === undefined && sameBroker(bound, settings.url))
      return undefined
    return new BrokerCommandError({
      code: "broker-password-held",
      message: `${name} is not sent to the broker of ${config}: it is a variable of this shell, not of the gateway's env file`,
      hint: `put the broker password in ot-gateway.env next to the config (ot-gateway secret set broker-password), or set ${BROKER_URL_ENV} to the broker ${name} is for`
    })
  }
  const named = env["OT_GATEWAY_ENV_FILE"]
  const beside =
    dirname(file) === dirname(config) ||
    dirname(file) === composeFolderOf(config) ||
    (named !== undefined && named !== "" && resolve(named) === file)
  return beside
    ? undefined
    : new BrokerCommandError({
        code: "broker-password-held",
        message: `${name} is not sent to the broker of ${config}: its value is from ${file}, another gateway's folder`,
        hint: "put this gateway's broker password in ot-gateway.env next to its config: ot-gateway secret set broker-password"
      })
}

/** Six hex digits, so two commands at once never share a client id. */
const randomSuffix = Effect.map(Random.nextIntBetween(0, 0xffffff), (value) => value.toString(16).padStart(6, "0"))

/**
 * A client of the config's broker, with its credentials and MQTT version, under a client id of its own
 * (`ot-gateway-<role>-<suffix>`). Shared by `watch`, `broker` and `publish`.
 */
export const brokerClient = Effect.fn("brokerClient")(function* (
  settings: MqttSettings,
  role: string,
  options: Omit<MqttClientOptions, "clientId" | "username" | "password" | "protocolVersion"> = {},
  /** Connect through this network instead of Node's (a simulation); TLS is then the network's business. */
  network?: Pick<Network, "tcp">
) {
  const held = configPasswordHeld(settings)
  if (held !== undefined) return yield* held
  const password = yield* readBrokerPassword(settings).pipe(
    // The message already says where the password goes, for the status page, which shows only the message.
    Effect.catchTag("MqttSettingsError", (error) =>
      Effect.fail(
        new BrokerCommandError({
          message: error.message,
          code: "password-unset",
          hint: `put the broker password in ot-gateway.env next to the config (${settings.passwordEnv ?? "NAME"}=...), or in /etc/ot-gateway/gateway.env under systemd`
        })
      )
    )
  )
  const socket = yield* brokerSocket(settings, { network, openTimeout: "10 seconds" }).pipe(
    Effect.catchTag("MqttSettingsError", (error) =>
      Effect.fail(
        error.setting === "tls"
          ? new BrokerCommandError({
              message: error.message,
              code: "tls-file-unusable",
              hint: "mqtt.tls names PEM files: caFile the CA certificate, certFile and keyFile the client certificate and its key, next to the config"
            })
          : error
      )
    )
  )
  return yield* makeMqttClient(socket, {
    ...options,
    clientId: `ot-gateway-${role}-${yield* randomSuffix}`,
    protocolVersion: settings.version,
    ...(settings.username === undefined ? {} : { username: settings.username }),
    ...(password === undefined ? {} : { password })
  })
})

/** The CONNACK reason codes that turn a login away (MQTT 5 §3.2.2.2; 3.1.1's return codes 4 and 5 map to them). */
const loginRefusals = new Set([0x86, 0x87, 0x8c])

/** Where the broker password comes from, for a hint: the env var the config names, or that it names none. */
const passwordSource = (settings: Pick<MqttSettings, "username" | "passwordEnv">) =>
  settings.passwordEnv === undefined
    ? "the config sets no mqtt.passwordEnv, so no password is sent"
    : `the password is read from ${settings.passwordEnv}`

type BrokerLogin = Pick<MqttSettings, "url" | "username" | "passwordEnv" | "tls">

/** The broker's certificate did not pass: which of `mqtt.tls` settles it. */
const brokerCertificateHint = (reason: string, settings: BrokerLogin) => {
  if (/for another name/.test(reason)) {
    return "use a name the certificate is for in mqtt.url, or keep the address there and name it in mqtt.tls.serverName"
  }
  if (/expired|not valid yet/.test(reason)) {
    return "check this machine's clock first (date): one that is off makes a valid certificate look expired. Otherwise the broker needs a new certificate"
  }
  return settings.tls?.caFile === undefined
    ? "a broker with a certificate from a private CA needs that CA's certificate here: put the PEM file next to the config and name it in mqtt.tls.caFile"
    : `${settings.tls.caFile} is not the CA that signed the broker's certificate: mqtt.tls.caFile takes the CA certificate (the root, with any intermediate the broker does not send), in PEM`
}

/** The broker turned the TLS connection away with an alert about the client's certificate. */
const clientCertificateHint = (settings: BrokerLogin) =>
  settings.tls?.certFile === undefined
    ? "the broker asks for a client certificate: put it and its key next to the config and name them in mqtt.tls.certFile and mqtt.tls.keyFile"
    : `the broker does not accept ${settings.tls.certFile}: it must be signed by a CA the broker trusts for clients, and not be expired`

/** A connection the broker turned away (CONNACK 0x80 or above), as a code and a hint. */
export const refusalFailure = (error: MqttRejected, settings: BrokerLogin) =>
  loginRefusals.has(error.reasonCode)
    ? {
        code: "broker-login-refused" as const,
        hint: `check mqtt.username (${settings.username ?? "not set"}) and the password: ${passwordSource(settings)}`
      }
    : {
        code: "broker-refused" as const,
        hint: `the broker said why: ${error.message.replace(/^broker refused the connection: /, "")}`
      }

/**
 * A connection that did not open or did not answer, as a code and a hint. Its message comes from the socket
 * (`could not connect: connection refused by …`, `… host name … not found`, `… no answer from …`, `timed out opening
 * the connection`), the client (`no CONNACK in time`) or `firstDialOf` (`no answer within 15 seconds`).
 */
export const connectionFailure = (error: MqttConnectionError, settings: BrokerLogin) => {
  // The socket's text: `could not connect: host name … not found`, `could not connect: no answer from …`.
  const reason = error.message.replace(/^could not connect(: )?/, "")
  if (/^host name .* not found/.test(reason)) {
    return { code: "broker-unreachable" as const, hint: `check the host name in mqtt.url (${settings.url})` }
  }
  if (reason.startsWith("the server's certificate ")) {
    return { code: "broker-certificate" as const, hint: brokerCertificateHint(reason, settings) }
  }
  // An alert about the handshake's certificates (RFC 8446 §6.2); any other alert is the broker's own business.
  if (/the server refused the TLS connection: .*(certificate|unknown ca|access denied)/.test(error.message)) {
    return { code: "client-certificate" as const, hint: clientCertificateHint(settings) }
  }
  // Alert 40 says only that the handshake failed. Under TLS 1.2 it is what a broker that requires a client
  // certificate answers to none (RFC 5246 §7.4.6); it is also what no shared protocol version or cipher gives.
  if (/the server refused the TLS connection: handshake failure/.test(error.message)) {
    return settings.tls?.certFile === undefined
      ? {
          code: "client-certificate" as const,
          hint: `${clientCertificateHint(settings)}. A broker that shares no TLS version or cipher with the gateway answers the same`
        }
      : {
          code: "broker-unreachable" as const,
          hint: "the broker refused the TLS handshake without a reason: it shares no TLS version or cipher with the gateway (TLS 1.2 and 1.3 are offered), or it does not take the client certificate; its log says which"
        }
  }
  if (/the server does not speak TLS on this port/.test(reason)) {
    return {
      code: "broker-unreachable" as const,
      hint: `mqtt.url (${settings.url}) asks for TLS and the broker answers without it there: its TLS port is usually 8883, or use mqtt:// for a broker without TLS`
    }
  }
  if (/^(no answer|no CONNACK|timed out)/.test(reason)) {
    return {
      code: "broker-timeout" as const,
      hint: "something is in the way or answers other than MQTT: a firewall, the wrong port, or TLS on one side only (mqtts:// for TLS, usually port 8883)"
    }
  }
  // Neither side said why: a port without TLS resets a handshake it cannot read, and a broker that checks client
  // certificates after the handshake closes on one it does not accept.
  if (
    /^connection closed|ECONNRESET|ended the connection during the TLS handshake/.test(error.message) &&
    URL.parse(settings.url)?.protocol === "mqtts:"
  ) {
    return {
      code: "broker-unreachable" as const,
      hint: `the broker ended the connection during the TLS handshake or right after it. Its port may be one without TLS (mqtt://, or its TLS port, usually 8883); or it asks for client certificates and ${
        settings.tls?.certFile === undefined
          ? "got none (mqtt.tls.certFile, mqtt.tls.keyFile)"
          : `does not accept ${settings.tls.certFile}`
      }`
    }
  }
  return {
    code: "broker-unreachable" as const,
    hint: `is the broker running and listening there? Check mqtt.url (${settings.url}); ot-gateway demo runs a test broker on this machine`
  }
}

/** The first dial's outcome, as one error a person can read. Shared by `watch --seconds`, `broker` and `publish`. */
export const firstDialOf = (
  client: { readonly firstDial: Effect.Effect<void, MqttConnectionError | MqttRejected> },
  settings: BrokerLogin
) =>
  client.firstDial.pipe(
    Effect.timeoutOrElse({
      duration: DIAL_TIMEOUT,
      orElse: () => Effect.fail(new MqttConnectionError({ message: `no answer within ${DIAL_TIMEOUT}` }))
    }),
    Effect.catchTags({
      MqttConnectionError: (error) => Effect.fail(dialError(error, connectionFailure(error, settings), settings)),
      MqttRejected: (error) => Effect.fail(dialError(error, refusalFailure(error, settings), settings))
    })
  )

/** The socket's message starts with "could not connect" itself: say it once, with the URL. */
const dialError = (
  error: { readonly message: string },
  failure: { readonly code: BrokerFailureCode; readonly hint: string },
  settings: BrokerLogin
) =>
  new BrokerCommandError({
    message: `could not connect to ${settings.url}: ${error.message.replace(/^could not connect(: )?/, "")}`,
    ...failure
  })

export interface BrokerReport extends ConnectionInfo {
  /** False when the round trip's message did not come back: the gateway could not read what it publishes. */
  readonly ok: boolean
  readonly broker: string
  /** How long a QoS 1 message took to the broker and back; absent when it did not come back. */
  readonly roundTripMs?: number
  readonly roundTripTopic: string
  readonly warnings: ReadonlyArray<string>
}

/** The prefix of a round-trip topic (`{prefix}/$gateway/...`), where the gateway publishes. */
const topicRoot = (topic: string) => topic.slice(0, Math.max(0, topic.indexOf("/$gateway/")))

/** What a broker's limits mean for the gateway, one sentence each. */
export const brokerWarnings = (info: ConnectionInfo, roundTripMs: number | undefined, topic: string) => [
  ...(info.protocolVersion === "3.1.1"
    ? [
        "MQTT 3.1.1: the broker announces no limits, commands get no correlation data and messages no expiry (docs/configuration.md, mqtt.version)"
      ]
    : []),
  ...(info.retainAvailable
    ? []
    : ["the broker keeps no retained messages: $meta and health reach only clients connected at the time"]),
  ...(info.maximumQoS === 0
    ? ["the broker allows QoS 0 only: nothing confirms that a message arrived, so the buffer cannot help"]
    : []),
  ...(roundTripMs === undefined
    ? [
        `a message to ${topic} did not come back within ${ROUND_TRIP_TIMEOUT}: check the broker's access rules (ACL) for this user under ${topicRoot(topic)}/#; they must allow both publishing and subscribing there (the gateway subscribes for commands and its own retained messages)`
      ]
    : [])
]

/** `ot-gateway broker`: connect, report what the broker allows, send a message through it and back. */
export const checkBroker = Effect.fn("checkBroker")(function* (config: GatewayConfig, network?: Pick<Network, "tcp">) {
  const topic = `${topicPrefixOf(config)}/$gateway/${config.id}/check/${yield* randomSuffix}`
  const payload = "ot-gateway broker check"
  const received = yield* Deferred.make<number>()
  const client = yield* brokerClient(
    config.mqtt,
    "check",
    {
      subscriptions: [{ filter: topic, qos: 1 }],
      onMessage: (message) =>
        message.topic === topic
          ? Effect.flatMap(
              Effect.clockWith((clock) => clock.currentTimeMillis),
              (now) => Deferred.succeed(received, now)
            ).pipe(Effect.asVoid)
          : Effect.void
    },
    network
  )
  yield* firstDialOf(client, config.mqtt)
  const info = yield* client.connection
  if (info === undefined) {
    return yield* new BrokerCommandError({ message: `connected to ${config.mqtt.url}, then lost the connection` })
  }
  const sentAt = yield* Effect.clockWith((clock) => clock.currentTimeMillis)
  yield* client
    .publish(topic, payload, { qos: 1 })
    .pipe(
      Effect.mapError(
        (error) => new BrokerCommandError({ message: `${config.mqtt.url} did not take a message: ${error.message}` })
      )
    )
  const arrivedAt = yield* Deferred.await(received).pipe(Effect.timeoutOption(ROUND_TRIP_TIMEOUT))
  const roundTripMs = Option.match(arrivedAt, {
    onNone: () => undefined,
    onSome: (at) => Math.max(0, at - sentAt)
  })
  const report: BrokerReport = {
    ok: roundTripMs !== undefined,
    broker: config.mqtt.url,
    ...info,
    ...(roundTripMs === undefined ? {} : { roundTripMs }),
    roundTripTopic: topic,
    warnings: brokerWarnings(info, roundTripMs, topic)
  }
  return report
}, Effect.scoped)

const sizeText = (bytes: number) =>
  bytes >= 1024 * 1024
    ? `${Math.round(bytes / 1024 / 1024)} MiB`
    : bytes >= 1024
      ? `${Math.round(bytes / 1024)} KiB`
      : `${bytes} B`

/** `broker` for a person: the connection, what the broker allows, the round trip and the warnings. */
export const formatBrokerReport = (report: BrokerReport) =>
  [
    `${report.broker}: connected with MQTT ${report.protocolVersion}`,
    `  allows QoS ${report.maximumQoS}, ${report.retainAvailable ? "retained messages" : "NO retained messages"}, ${report.receiveMaximum} in flight, ${report.maximumPacketSize === undefined ? "packets of any size" : `packets up to ${sizeText(report.maximumPacketSize)}`}, keep-alive ${report.keepAliveSeconds} s`,
    report.roundTripMs === undefined
      ? `  round trip: NO ANSWER within ${ROUND_TRIP_TIMEOUT}`
      : `  round trip: ${report.roundTripMs} ms (QoS 1, through ${report.roundTripTopic})`,
    ...report.warnings.map((warning) => `  warning: ${warning}`)
  ].join("\n")

/** `broker`'s failure after its report: the message did not come back, so the gateway would not work as it should. */
export const roundTripFailure = (report: BrokerReport) =>
  new BrokerCommandError({
    message: `${report.broker}: a message to ${report.roundTripTopic} did not come back within ${ROUND_TRIP_TIMEOUT}; see the warning above`,
    code: "no-round-trip",
    hint: `check the broker's access rules (ACL) for this user under ${topicRoot(report.roundTripTopic)}/#: they must allow publishing and subscribing`
  })

export interface PublishCommandOptions {
  readonly retain: boolean
  readonly qos: 0 | 1
}

/**
 * `ot-gateway publish`: one message to the config's broker. With QoS 1 it returns once the broker confirmed it.
 * An empty retained payload clears what the broker keeps on the topic (MQTT 5 §3.3.1.3).
 */
export const publishOnce = Effect.fn("publishOnce")(function* (
  config: GatewayConfig,
  topic: string,
  payload: string,
  options: PublishCommandOptions
) {
  // A message goes to one topic: + and # are for subscribing (MQTT 5.0, 4.7.1), and a broker drops the client for it.
  if (topic === "" || /[+#]/.test(topic)) {
    return yield* new BrokerCommandError({
      message: topic === "" ? "the topic is empty" : `${topic}: a topic to publish to has no wildcards (+ or #)`,
      code: "usage",
      hint: "name one topic in full, one call for each; diff lists the stale topics a config change left on the broker"
    })
  }
  const client = yield* brokerClient(config.mqtt, "publish")
  yield* firstDialOf(client, config.mqtt)
  // The client lowers the QoS to what the broker's CONNACK allows: report the one that was used.
  const connection = yield* client.connection
  const qos: 0 | 1 = options.qos === 1 && (connection?.maximumQoS ?? 1) === 1 ? 1 : 0
  yield* client
    .publish(topic, payload, { qos: options.qos, retain: options.retain })
    .pipe(Effect.mapError((error) => new BrokerCommandError({ message: `${topic}: ${error.message}` })))
  return {
    ok: true as const,
    broker: config.mqtt.url,
    topic,
    bytes: new TextEncoder().encode(payload).length,
    qos,
    ...(qos === options.qos ? {} : { requestedQos: options.qos }),
    retain: options.retain,
    cleared: options.retain && payload === ""
  }
}, Effect.scoped)

/** A point read once, as `read --publish` sends it: the topic and the value with its unit. */
export interface ReadingToSend {
  readonly topic: string
  readonly value: number | boolean | string
  /** A multi-state point's state by name, and what the device says is off about the value, as the gateway sends them. */
  readonly text?: string
  readonly quality?: ReadonlyArray<string>
  readonly unit?: string
}

/**
 * `ot-gateway read --publish`: each value read once to its point's topic, in the gateway's value message (`value`,
 * `unit`, `ts`), QoS 1 and not retained, as the gateway sends a read. `$meta` is left to the gateway. A topic the
 * broker refuses does not stop the others: what was not sent is returned with why.
 */
export const publishReadings = Effect.fn("publishReadings")(function* (
  config: GatewayConfig,
  readings: ReadonlyArray<ReadingToSend>,
  ts: number
) {
  const client = yield* brokerClient(config.mqtt, "read")
  yield* firstDialOf(client, config.mqtt)
  const failed = yield* Effect.forEach(
    readings,
    (reading) =>
      client
        .publish(
          reading.topic,
          JSON.stringify({
            value: reading.value,
            ...(reading.text === undefined ? {} : { text: reading.text }),
            ...(reading.quality === undefined ? {} : { quality: reading.quality }),
            ...(reading.unit === undefined ? {} : { unit: reading.unit }),
            ts
          }),
          { qos: 1, retain: false }
        )
        .pipe(
          Effect.result,
          Effect.map((result) =>
            Result.isSuccess(result) ? [] : [{ topic: reading.topic, message: result.failure.message }]
          )
        ),
    { concurrency: 16 }
  )
  const notSent = failed.flat()
  return { broker: config.mqtt.url, sent: readings.length - notSent.length, failed: notSent }
}, Effect.scoped)

/** `publish` for a person, one line. */
export const formatPublished = (result: Effect.Success<ReturnType<typeof publishOnce>>) =>
  result.cleared
    ? `cleared the retained message on ${result.topic}`
    : `published ${plural(result.bytes, "byte")} to ${result.topic} (QoS ${result.qos}${result.requestedQos === undefined ? "" : ": the broker allows QoS 0 only"}${result.retain ? ", retained" : ""})`
