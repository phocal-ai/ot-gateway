/**
 * The core `Publisher` service over an MQTT 5 broker connection.
 *
 * The connection opens in the background when the layer is built and is
 * kept open (with reconnects) for the layer's lifetime, so a broker that is
 * down at startup delays publishing but does not stop the gateway.
 */
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem"
import * as NodeSocket from "@effect/platform-node/NodeSocket"
import {
  readCertificateFile,
  type MqttSettings,
  mqttPasswordWarning,
  type Network,
  offlinePayload,
  Publisher,
  PublishError
} from "@ot-gateway/core"
import { Config, type Duration, Effect, Layer, type Redacted, Schema } from "effect"
import { isIP } from "node:net"
import { X509Certificate } from "node:crypto"
import { hostname } from "node:os"
import { createSecureContext } from "node:tls"
import { makeMqttClient, MqttPublishError } from "./Client.ts"
import type { ConnectionInfo, MqttClient, MqttClientOptions } from "./Client.ts"

/**
 * `mqtt.url` (or another setting) cannot be used. `setting` says which kind when it is not the URL: the password
 * variable that is not set, or a file of `mqtt.tls` that cannot be read or is not what its key says.
 */
export class MqttSettingsError extends Schema.TaggedError<MqttSettingsError>()("MqttSettingsError", {
  message: Schema.String,
  setting: Schema.optionalKey(Schema.Literals(["password", "tls"]))
}) {}

/**
 * The broker password from the variable `mqtt.passwordEnv` names, or undefined when it names none. An unset
 * variable fails with a message that names it and the file it goes in, instead of Effect's bare config error.
 * Shared by the publisher and the CLI's broker commands.
 */
export const readBrokerPassword = (
  settings: Pick<MqttSettings, "passwordEnv">
): Effect.Effect<Redacted.Redacted | undefined, MqttSettingsError> =>
  Effect.gen(function* () {
    const name = settings.passwordEnv
    if (name === undefined) return undefined
    return yield* Config.Redacted(name).pipe(
      Effect.catchTag("ConfigError", () =>
        Effect.fail(
          new MqttSettingsError({
            setting: "password",
            message: `${name} is not set: the config's mqtt.passwordEnv names it. Put the broker password in ot-gateway.env (${name}=...), or in /etc/ot-gateway/gateway.env under systemd.`
          })
        )
      )
    )
  })

export interface BrokerAddress {
  readonly tls: boolean
  readonly host: string
  readonly port: number
}

/** Parse `mqtt://host[:port]` (default 1883) or `mqtts://host[:port]` (TLS, default 8883). */
export const parseBrokerUrl = (url: string): Effect.Effect<BrokerAddress, MqttSettingsError> =>
  Effect.gen(function* () {
    const parsed = URL.parse(url)
    if (parsed === null) return yield* new MqttSettingsError({ message: "mqtt.url is not a URL" })
    if (parsed.protocol !== "mqtt:" && parsed.protocol !== "mqtts:") {
      return yield* new MqttSettingsError({
        message: `mqtt.url must start with mqtt:// or mqtts://, got ${parsed.protocol}//`
      })
    }
    if (parsed.username !== "" || parsed.password !== "") {
      return yield* new MqttSettingsError({
        message: "mqtt.url must not contain credentials; use mqtt.username and mqtt.passwordEnv"
      })
    }
    const tls = parsed.protocol === "mqtts:"
    // URL keeps IPv6 hosts in brackets; the socket wants them bare.
    const host = parsed.hostname.replace(/^\[(.*)\]$/, "$1")
    if (host === "") return yield* new MqttSettingsError({ message: "mqtt.url has no host" })
    return { tls, host, port: parsed.port === "" ? (tls ? 8883 : 1883) : Number(parsed.port) }
  })

/** What `mqtt.tls` adds to the TLS connection: PEM text read from its files, and the name to check. */
export interface BrokerTlsOptions {
  readonly ca?: string
  readonly cert?: string
  readonly key?: string
  readonly servername?: string
}

/** Whether a PEM block is a certificate Node can read. */
const isCertificate = (block: string) => {
  try {
    return new X509Certificate(block).subject !== undefined
  } catch {
    return false
  }
}

const tlsFileError = (key: string, path: string, problem: string) =>
  new MqttSettingsError({ setting: "tls", message: `mqtt.tls.${key}: ${path} ${problem}` })

/** One of them, or which config key names a file that cannot be read, and why. */
const readTlsFile = (key: "caFile" | "certFile" | "keyFile", path: string) =>
  readCertificateFile(path).pipe(
    Effect.mapError((error) =>
      tlsFileError(
        key,
        path,
        error.reason._tag === "NotFound"
          ? "does not exist. A relative path starts at the config's folder; under Docker Compose that folder is the one mounted into the container"
          : error.reason._tag === "PermissionDenied"
            ? "may not be read by the user the gateway runs as (user 1000 in the container)"
            : `could not be read: ${error.message}`
      )
    )
  )

/**
 * The files `mqtt.tls` names, read once: the CA certificates, and the client certificate with its key. Each
 * problem names the config key and the file, because Node's own errors for them (`error:1E08010C:DECODER
 * routines::unsupported`) name neither, and it would throw them only when the connection opens. A broker
 * connection keeps what was read here: a renewed certificate is picked up when the gateway restarts.
 */
export const readBrokerTls = Effect.fn("readBrokerTls")(function* (settings: Pick<MqttSettings, "tls">) {
  const tls = settings.tls
  if (tls === undefined) return {} satisfies BrokerTlsOptions
  const certificateBlock = /-----BEGIN CERTIFICATE-----/
  const keyBlock = /-----BEGIN [A-Z ]*PRIVATE KEY-----/
  const ca = tls.caFile === undefined ? undefined : yield* readTlsFile("caFile", tls.caFile)
  if (tls.caFile !== undefined && ca !== undefined && !certificateBlock.test(ca)) {
    return yield* tlsFileError("caFile", tls.caFile, "holds no certificate in PEM (-----BEGIN CERTIFICATE-----)")
  }
  const cert = tls.certFile === undefined ? undefined : yield* readTlsFile("certFile", tls.certFile)
  if (tls.certFile !== undefined && cert !== undefined && !certificateBlock.test(cert)) {
    return yield* tlsFileError("certFile", tls.certFile, "holds no certificate in PEM (-----BEGIN CERTIFICATE-----)")
  }
  // Without a keyFile the key is in the certificate's file, as one PEM file with both.
  const key = tls.keyFile === undefined ? cert : yield* readTlsFile("keyFile", tls.keyFile)
  if (tls.certFile !== undefined && key !== undefined) {
    const [setting, path] =
      tls.keyFile === undefined ? (["certFile", tls.certFile] as const) : (["keyFile", tls.keyFile] as const)
    if (!keyBlock.test(key)) {
      return yield* tlsFileError(
        setting,
        path,
        tls.keyFile === undefined
          ? "holds no private key: name the key's file in mqtt.tls.keyFile"
          : "holds no private key in PEM (-----BEGIN PRIVATE KEY-----)"
      )
    }
    if (/-----BEGIN ENCRYPTED PRIVATE KEY-----|Proc-Type: 4,ENCRYPTED/.test(key)) {
      return yield* tlsFileError(
        setting,
        path,
        "holds a key encrypted with a passphrase, which an unattended gateway has nobody to type: store the key without one (openssl pkey -in client.key -out client-plain.key) and keep the file readable by the gateway's user only"
      )
    }
  }
  const options: BrokerTlsOptions = {
    ...(ca === undefined ? {} : { ca }),
    ...(cert === undefined ? {} : { cert }),
    ...(key === undefined ? {} : { key }),
    ...(tls.serverName === undefined ? {} : { servername: tls.serverName })
  }
  // Node skips a CA certificate it cannot parse without a word, and the broker's certificate then fails as
  // untrusted: read each one here.
  for (const [setting, path, text] of [
    ["caFile", tls.caFile, ca],
    ["certFile", tls.certFile, cert]
  ] as const) {
    if (path === undefined || text === undefined) continue
    const blocks = text.match(/-----BEGIN CERTIFICATE-----[^]*?-----END CERTIFICATE-----/g) ?? []
    const broken = blocks.length === 0 || !blocks.every(isCertificate)
    if (broken) return yield* tlsFileError(setting, path, "holds a certificate that cannot be read: is the file whole?")
  }
  // What tls.connect would throw on when the connection opens, here and with the files' names: a certificate
  // that does not parse, a key that is not the certificate's.
  yield* Effect.try({
    try: () => createSecureContext({ ca, cert, key }),
    catch: (cause) => {
      const text = cause instanceof Error ? cause.message : String(cause)
      const files = [tls.caFile, tls.certFile, tls.keyFile].filter((file) => file !== undefined).join(", ")
      return new MqttSettingsError({
        setting: "tls",
        message:
          tls.certFile !== undefined && /key values mismatch/.test(text)
            ? tls.keyFile === undefined
              ? `mqtt.tls.certFile: the key in ${tls.certFile} is not the key of the certificate there`
              : `mqtt.tls.keyFile: ${tls.keyFile} does not hold the key of the certificate in ${tls.certFile}`
            : `mqtt.tls: ${files} cannot be used (${text})`
      })
    }
  })
  return options
})

/**
 * The socket a broker connection dials: TCP for `mqtt://`, TLS for `mqtts://` with what `mqtt.tls` names (a
 * private CA, a client certificate, the name to check), or `network`'s in a simulation, where TLS is the
 * network's business. Shared by the publisher and the CLI's broker commands.
 */
export const brokerSocket = Effect.fn("brokerSocket")(function* (
  settings: Pick<MqttSettings, "url" | "tls">,
  options: { readonly network?: Pick<Network, "tcp"> | undefined; readonly openTimeout: Duration.Input }
) {
  const address = yield* parseBrokerUrl(settings.url)
  const { openTimeout } = options
  if (options.network !== undefined) {
    return yield* options.network.tcp({ host: address.host, port: address.port, openTimeout })
  }
  if (!address.tls) return yield* NodeSocket.makeNet({ host: address.host, port: address.port, openTimeout })
  // Node's files beside Node's socket: a simulation dials through `network` above and reads none.
  const tls = yield* readBrokerTls(settings).pipe(Effect.provide(NodeFileSystem.layer))
  return yield* NodeSocket.makeTls({
    host: address.host,
    port: address.port,
    // The name sent to the broker (SNI) and checked against its certificate. An IP address is no name to send
    // (RFC 6066 §3): Node then checks the certificate against the address itself.
    ...(isIP(address.host) === 0 ? { servername: address.host } : {}),
    ...tls,
    openTimeout
  })
})

export interface MqttPublisherOptions extends Pick<
  MqttClientOptions,
  | "keepAliveSeconds"
  | "connectTimeout"
  | "publishTimeout"
  | "waitForConnection"
  | "reconnectDelay"
  | "subscriptions"
  | "onMessage"
  | "onDisconnected"
  | "onRoundTrip"
> {
  /**
   * Announce the gateway on its health topic: `online` (rendered fresh by
   * `online`) on every connect, `offline` as the last will and on a clean
   * shutdown.
   */
  readonly health?: { readonly topic: string; readonly online: Effect.Effect<string> }
  /** Connect through this network instead of Node's (a simulation); TLS is then the network's business. */
  readonly network?: Pick<Network, "tcp">
  /** Told on every connect what the broker allowed, before the health message and the retained replay. */
  readonly onConnected?: (connection: ConnectionInfo) => Effect.Effect<void>
}

/** Client errors become the core `PublishError`. */
const translate = <A>(effect: Effect.Effect<A, MqttPublishError>): Effect.Effect<A, PublishError> =>
  effect.pipe(
    Effect.catchTag("MqttPublishError", (error) =>
      Effect.fail(
        new PublishError({
          topic: error.topic,
          reason: error.reason,
          message: error.message,
          ...(error.inFlight === undefined ? {} : { inFlight: error.inFlight })
        })
      )
    )
  )

/**
 * A `Publisher` from the gateway's `mqtt` settings. The password is read from
 * the environment variable named by `passwordEnv`, never from the file. The
 * client id defaults to `ot-gateway-<hostname>`.
 *
 * Retained messages that reached the broker are remembered (the latest per
 * topic) and published again after every reconnect, because a broker without
 * persistence loses them when it restarts. Values are not retained, so they
 * are never replayed.
 */
export const MqttPublisher = (
  settings: MqttSettings,
  options: MqttPublisherOptions = {}
): Layer.Layer<Publisher, MqttSettingsError> =>
  Layer.effect(
    Publisher,
    Effect.gen(function* () {
      const address = yield* parseBrokerUrl(settings.url)
      const password = yield* readBrokerPassword(settings)
      // Once per layer, not per connection: reconnects happen inside the client.
      const passwordWarning = mqttPasswordWarning(settings)
      if (passwordWarning !== undefined) {
        yield* Effect.logWarning(passwordWarning).pipe(
          Effect.annotateLogs({ broker: `${address.host}:${address.port}`, tls: address.tls })
        )
      }
      const socket = yield* brokerSocket(settings, {
        network: options.network,
        openTimeout: options.connectTimeout ?? "10 seconds"
      })
      const { health, network: _network, onConnected, ...clientOptions } = options
      // The latest retained payload per topic, tagged with the connection it went out on.
      const retained = new Map<string, { readonly payload: string; readonly connection: number }>()
      let connection = 0

      const publishRetained = Effect.fnUntraced(function* (client: MqttClient, topic: string, payload: string) {
        yield* client.publish(topic, payload, { retain: true })
        // A PUBACK arrives on the connection the message went out on, and a dropped
        // connection fails its publishes, so the current connection is the right one.
        // An empty retained message clears the topic: replaying it on each reconnect would only grow the map.
        if (payload === "") retained.delete(topic)
        else retained.set(topic, { payload, connection })
      })

      // Each message on its own: one the broker refuses must not keep the others off it.
      // If the connection drops meanwhile, this is interrupted and the next connect starts over.
      const onConnect = Effect.fnUntraced(function* (client: MqttClient) {
        connection++
        const info = yield* client.connection
        if (info !== undefined && onConnected !== undefined) yield* onConnected(info)
        if (health !== undefined) {
          yield* publishRetained(client, health.topic, yield* health.online).pipe(
            Effect.catchTag("MqttPublishError", (error) =>
              Effect.logWarning("announcing the gateway failed").pipe(Effect.annotateLogs({ error: error.message }))
            )
          )
        }
        // Only what went out on earlier connections; anything since is already on this broker.
        const replay = [...retained].filter(
          ([topic, entry]) => topic !== health?.topic && entry.connection < connection
        )
        if (replay.length === 0) return
        // Bounded by the broker's Receive Maximum inside the client as well.
        const outcomes = yield* Effect.forEach(
          replay,
          ([topic, entry]) =>
            client.publish(topic, entry.payload, { retain: true }).pipe(
              Effect.as(true),
              Effect.catchTag("MqttPublishError", (error) =>
                Effect.logWarning("replaying a retained message failed").pipe(
                  Effect.annotateLogs({ topic: error.topic, error: error.message }),
                  Effect.as(false)
                )
              )
            ),
          { concurrency: 16 }
        )
        const replayed = outcomes.filter(Boolean).length
        yield* Effect.logInfo("replayed retained messages").pipe(
          Effect.annotateLogs({ count: replayed, failed: outcomes.length - replayed })
        )
      })

      const client = yield* makeMqttClient(socket, {
        ...clientOptions,
        clientId: settings.clientId ?? `ot-gateway-${hostname()}`,
        protocolVersion: settings.version,
        ...(settings.username === undefined ? {} : { username: settings.username }),
        ...(password === undefined ? {} : { password }),
        ...(health === undefined
          ? {}
          : { will: { topic: health.topic, payload: offlinePayload("connection-lost"), qos: 1, retain: true } }),
        onConnect
      })
      if (health !== undefined) {
        // Runs before the client's scope closes, so the goodbye goes out ahead of DISCONNECT.
        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            if (!(yield* client.isConnected)) return
            yield* client.publish(health.topic, offlinePayload("shutdown"), { retain: true })
          }).pipe(
            Effect.timeoutOrElse({
              duration: "2 seconds",
              orElse: () =>
                Effect.fail(
                  new MqttPublishError({ topic: health.topic, reason: "unavailable", message: "no PUBACK in time" })
                )
            }),
            // DISCONNECT follows and discards the will, so the retained health message keeps saying online: log why.
            Effect.catchTag("MqttPublishError", (error) =>
              Effect.logWarning("publishing offline at shutdown failed").pipe(
                Effect.annotateLogs({ error: error.message })
              )
            )
          )
        )
      }
      yield* Effect.logInfo("MQTT publisher started").pipe(
        Effect.annotateLogs({ broker: `${address.host}:${address.port}`, tls: address.tls })
      )
      return Publisher.of({
        publish: (topic, payload, publishOptions) => {
          if (publishOptions?.qos === 2)
            return Effect.fail(new PublishError({ topic, reason: "rejected", message: "QoS 2 is not supported" }))
          const qos = publishOptions?.qos === undefined ? {} : { qos: publishOptions.qos }
          const correlation =
            publishOptions?.correlationData === undefined ? {} : { correlationData: publishOptions.correlationData }
          return publishOptions?.retain === true
            ? translate(publishRetained(client, topic, payload))
            : translate(client.publish(topic, payload, { ...qos, ...correlation }))
        }
      })
    })
  )
