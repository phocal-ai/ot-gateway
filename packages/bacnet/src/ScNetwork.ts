/**
 * The gateway as a BACnet/SC node (ASHRAE 135-2020, Annex AB) from its config: the certificate files of `bacnet.sc`
 * read and checked once, the hub connector to the primary and failover hub, and the BACnet client on it, shared by
 * every `bacnet-sc` device.
 */
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem"
import { readCertificateFile, type BacnetScSettings, type Network } from "@ot-gateway/core"
import { Duration, Effect, Schedule, Schema } from "effect"
import { createHash, X509Certificate } from "node:crypto"
import { createSecureContext } from "node:tls"
import { BvlcScSubprotocol } from "./BvlcSc.ts"
import { makeBacnetScClient } from "./Client.ts"
import {
  makeScHubConnector,
  type ScHubConnector,
  type ScHubConnectorOptions,
  type ScHubRole
} from "./ScHubConnector.ts"
import { dialWebSocket, openWebSocket, parseWebSocketUrl, type WebSocketTls } from "./WebSocket.ts"

/** A file or a value of `bacnet.sc` that cannot be used; `message` names the key and the file. */
export class ScSettingsError extends Schema.TaggedError<ScSettingsError>()("ScSettingsError", {
  setting: Schema.String,
  message: Schema.String
}) {}

/** The largest NPDU the gateway takes: an APDU of 1476 octets (clause 6.2.4's largest) and the longest NPCI. */
const MAX_NPDU_LENGTH = 1497
/** The largest BVLC-SC message: that NPDU, the BVLC header and room for header options. */
const MAX_BVLC_LENGTH = 1600

const settingError = (setting: string, path: string, problem: string) =>
  new ScSettingsError({ setting, message: `bacnet.sc.${setting}: ${path} ${problem}` })

const certificates = (text: string) => text.match(/-----BEGIN CERTIFICATE-----[^]*?-----END CERTIFICATE-----/g) ?? []

const isCertificate = (block: string) => {
  try {
    return new X509Certificate(block).subject !== undefined
  } catch {
    return false
  }
}

/** One of them, or which config key names a file that cannot be read, and why. */
const readScFile = (setting: "caFile" | "certFile" | "keyFile", path: string) =>
  readCertificateFile(path).pipe(
    Effect.mapError((error) =>
      settingError(
        setting,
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
 * The files `bacnet.sc` names, read once and checked: the site's CA, the gateway's certificate and its key. Each
 * problem names the config key and the file, because Node's own errors for them name neither and would come only
 * when the hub is dialed. A renewed certificate is picked up when the gateway restarts.
 */
export const readScTls = Effect.fn("readScTls")(function* (
  sc: Pick<BacnetScSettings, "caFile" | "certFile" | "keyFile">
) {
  const ca = yield* readScFile("caFile", sc.caFile)
  const caBlocks = certificates(ca)
  if (caBlocks.length === 0) {
    return yield* settingError("caFile", sc.caFile, "holds no certificate in PEM (-----BEGIN CERTIFICATE-----)")
  }
  if (!caBlocks.every(isCertificate)) {
    return yield* settingError("caFile", sc.caFile, "holds a certificate that cannot be read: is the file whole?")
  }
  const cert = yield* readScFile("certFile", sc.certFile)
  const certBlocks = certificates(cert)
  if (certBlocks.length === 0) {
    return yield* settingError("certFile", sc.certFile, "holds no certificate in PEM (-----BEGIN CERTIFICATE-----)")
  }
  if (!certBlocks.every(isCertificate)) {
    return yield* settingError("certFile", sc.certFile, "holds a certificate that cannot be read: is the file whole?")
  }
  // Without a keyFile the key is in the certificate's file, as one PEM file with both.
  const key = sc.keyFile === undefined ? cert : yield* readScFile("keyFile", sc.keyFile)
  const [keySetting, keyPath] = sc.keyFile === undefined ? ["certFile", sc.certFile] : ["keyFile", sc.keyFile]
  if (!/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(key)) {
    return yield* settingError(
      keySetting,
      keyPath,
      sc.keyFile === undefined
        ? "holds no private key: name the key's file in bacnet.sc.keyFile"
        : "holds no private key in PEM (-----BEGIN PRIVATE KEY-----)"
    )
  }
  if (/-----BEGIN ENCRYPTED PRIVATE KEY-----|Proc-Type: 4,ENCRYPTED/.test(key)) {
    return yield* settingError(
      keySetting,
      keyPath,
      "holds a key encrypted with a passphrase, which an unattended gateway has nobody to type: store the key without one (openssl pkey -in gateway.key -out gateway-plain.key) and keep the file readable by the gateway's user only"
    )
  }
  // What the dial would fail on, here and with the files' names: a key that is not the certificate's.
  yield* Effect.try({
    try: () => createSecureContext({ minVersion: "TLSv1.3", ca, cert, key }),
    catch: (cause) => {
      const text = cause instanceof Error ? cause.message : String(cause)
      return /key values mismatch/.test(text)
        ? settingError(keySetting, keyPath, `does not hold the key of the certificate in ${sc.certFile}`)
        : new ScSettingsError({
            setting: "certFile",
            message: `bacnet.sc: ${[sc.caFile, sc.certFile, sc.keyFile].filter((file) => file !== undefined).join(", ")} cannot be used (${text})`
          })
    }
  })
  return { ca, cert, key } satisfies WebSocketTls
})

/** The gateway that a device UUID is made for: one per site, building and gateway id. */
export interface ScIdentity {
  readonly site: string
  readonly building: string
  readonly gateway: string
}

/** The 16 octets of a UUID written as text. */
const uuidOctets = (uuid: string): Uint8Array =>
  Uint8Array.from(uuid.replaceAll("-", "").match(/../g) ?? [], (h) => parseInt(h, 16))

/**
 * The device UUID (AB.1.5.3): the configured one, or one made from the gateway's identity, the same on every start.
 * Made ones are RFC 9562 version 8 (custom): the first 16 octets of SHA-256 over the identity, with the version and
 * variant bits set.
 */
export const scUuidFor = (uuid: string | undefined, identity: ScIdentity): Uint8Array => {
  if (uuid !== undefined) return uuidOctets(uuid)
  const bytes = createHash("sha256")
    .update(`ot-gateway/bacnet-sc/${identity.site}/${identity.building}/${identity.gateway}`)
    .digest()
    .subarray(0, 16)
  const out = Uint8Array.from(bytes)
  out[6] = ((out[6] ?? 0) & 0x0f) | 0x80
  out[8] = ((out[8] ?? 0) & 0x3f) | 0x80
  return out
}

/** A UUID's 16 octets as text, `xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx`. */
export const formatUuid = (uuid: Uint8Array): string => {
  const hex = Array.from(uuid, (byte) => byte.toString(16).padStart(2, "0")).join("")
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

export interface BacnetScNetworkOptions {
  /** The node's device UUID when `sc.uuid` names none. A node of its own beside the gateway draws a new one each time. */
  readonly uuid: string
  readonly requestTimeoutMs: number
  readonly retries: number
  /**
   * Dial the hubs through this network instead of Node's TLS (a simulation): a plain WebSocket over its TCP, and
   * no certificate files are read.
   */
  readonly network?: Pick<Network, "tcp">
  /** Whether the node counts in the gateway's BACnet/SC metrics (default true); a node of its own beside it does not. */
  readonly metrics?: boolean
}

const hubUrl = (setting: "primaryHubUri" | "failoverHubUri", text: string) =>
  Effect.mapError(
    Effect.fromResult(parseWebSocketUrl(text)),
    (message) => new ScSettingsError({ setting, message: `bacnet.sc.${setting}: ${message}` })
  )

/**
 * The gateway's BACnet/SC node for as long as the current scope lives: the certificate files read and checked
 * (failing with `ScSettingsError` when one cannot be used), the hub connector, which keeps connecting to the
 * primary and failover hubs on its own, and the BACnet client on it.
 */
export const makeBacnetScNetwork = Effect.fn("makeBacnetScNetwork")(function* (
  sc: BacnetScSettings,
  options: BacnetScNetworkOptions
) {
  const primary = yield* hubUrl("primaryHubUri", sc.primaryHubUri)
  const failover = sc.failoverHubUri === undefined ? undefined : yield* hubUrl("failoverHubUri", sc.failoverHubUri)
  const wsOptions = {
    protocols: [BvlcScSubprotocol.Hub],
    maxMessageBytes: MAX_BVLC_LENGTH,
    handshakeTimeout: "10 seconds"
  } as const
  const urlOf = (hub: ScHubRole) => (hub === "primary" || failover === undefined ? primary : failover)
  const network = options.network
  // Over TLS with the certificate files; on a simulated network, a plain WebSocket over its TCP.
  const dial: ScHubConnectorOptions["dial"] =
    network === undefined
      ? yield* Effect.map(
          readScTls(sc).pipe(Effect.provide(NodeFileSystem.layer)),
          (tls) => (hub: ScHubRole) => dialWebSocket(urlOf(hub), tls, { ...wsOptions, openTimeout: "10 seconds" })
        )
      : (hub) => {
          const url = urlOf(hub)
          return Effect.flatMap(network.tcp({ host: url.host, port: url.port, openTimeout: "10 seconds" }), (socket) =>
            openWebSocket(socket, { ...wsOptions, host: url.hostHeader, path: url.path })
          )
        }
  const connector = yield* makeScHubConnector({
    dial,
    hasFailover: failover !== undefined,
    uuid: uuidOctets(sc.uuid ?? options.uuid),
    ...(sc.vmac === undefined ? {} : { vmac: vmacOf(sc.vmac) }),
    maxBvlcLength: MAX_BVLC_LENGTH,
    maxNpduLength: MAX_NPDU_LENGTH,
    connectWaitTimeout: "10 seconds",
    disconnectWaitTimeout: "5 seconds",
    heartbeatTimeout: Duration.seconds(sc.heartbeatTimeoutSeconds),
    minimumReconnect: "2 seconds",
    maximumReconnect: "5 minutes",
    ...(options.metrics === undefined ? {} : { metrics: options.metrics })
  })
  const client = yield* makeBacnetScClient(connector, {
    requestTimeout: Duration.millis(options.requestTimeoutMs),
    retries: options.retries
  })
  return { connector, client }
})

/** One dial's deadlines end to end: the TCP and TLS open, the WebSocket handshake and the Connect-Accept. */
const DIAL_SECONDS = 10 + 10 + 10

/**
 * How long a node that has just started may wait for a whole round of attempts: past one dial's deadlines, and past
 * both hubs' with a failover, so a primary that drops packets still leaves time for the failover to take the node.
 */
export const hubRoundWait = (sc: Pick<BacnetScSettings, "failoverHubUri">): Duration.Duration =>
  Duration.seconds((sc.failoverHubUri === undefined ? 1 : 2) * DIAL_SECONDS + 2)

/**
 * Wait, up to `within`, until the hub connector has an outcome: the hub took the node, or a whole round of attempts
 * failed. Requests sent before then fail at once, so a node that has just started waits here before its first ones.
 */
export const awaitHub = (connector: ScHubConnector, within: Duration.Input): Effect.Effect<void> =>
  connector.status.pipe(
    Effect.repeat({ until: (status) => status._tag !== "Connecting", schedule: Schedule.spaced("100 millis") }),
    Effect.timeoutOrElse({ duration: within, orElse: () => Effect.void }),
    Effect.asVoid
  )

const vmacOf = (text: string) => Uint8Array.from(text.split(":"), (octet) => Number.parseInt(octet, 16))
