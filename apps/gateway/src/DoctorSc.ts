/**
 * `doctor` on BACnet/SC: the certificate files of `bacnet.sc` (readable, the certificate issued by the site's CA,
 * valid now and for a while yet), then the hub (does it take a node with this certificate, and if not why), then
 * each `bacnet-sc` device through it. An expired certificate stops every value, so it is a warning weeks before.
 */
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem"
import {
  awaitHub,
  hubRoundWait,
  makeBacnetScNetwork,
  parseScNodeAddress,
  readScTls,
  type ScHubConnector,
  type ScHubStatus
} from "@ot-gateway/bacnet"
import type { BacnetScDevice, BacnetScSettings, GatewayConfig, Network } from "@ot-gateway/core"
import { Clock, Duration, Effect, type Scope } from "effect"
import { X509Certificate } from "node:crypto"
import { deviceFailure, type Finding } from "./Doctor.ts"

/** How many days before a certificate runs out doctor warns about it. */
export const EXPIRY_WARNING_DAYS = 30
const DAY_MS = 86_400_000
/** How long one device may take to answer through the hub. */
const DEVICE_DEADLINE = "8 seconds"

const certificates = (text: string) =>
  (text.match(/-----BEGIN CERTIFICATE-----[^]*?-----END CERTIFICATE-----/g) ?? []).flatMap((block) => {
    try {
      return [new X509Certificate(block)]
    } catch {
      return []
    }
  })

/** Most certificates between the gateway's and the site's CA. */
const MAX_CHAIN = 8

/** Whether `issuer` signed `subject`: its name as the issuer, and its key verifies the signature. */
const issuedBy = (subject: X509Certificate) => (issuer: X509Certificate) =>
  subject.checkIssued(issuer) && subject.verify(issuer.publicKey)

/**
 * The certificates from the one above `leaf` up to an authority of `caFile`: intermediates from the certFile's own
 * chain, each issued by the next, the last by the site's CA. Undefined when the chain does not end at the site's CA,
 * however many certificates the certFile carries.
 */
const trustPath = (
  leaf: X509Certificate,
  chain: ReadonlyArray<X509Certificate>,
  authorities: ReadonlyArray<X509Certificate>
): ReadonlyArray<X509Certificate> | undefined => {
  const path: Array<X509Certificate> = []
  let current = leaf
  for (let hop = 0; hop < MAX_CHAIN; hop++) {
    const anchor = authorities.find(issuedBy(current))
    if (anchor !== undefined) return [...path, anchor]
    const next = chain.find((candidate) => !path.includes(candidate) && issuedBy(current)(candidate))
    if (next === undefined) return undefined
    path.push(next)
    current = next
  }
  return undefined
}

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10)

/** How a certificate stands at `now` (wall-clock milliseconds): what a finding says about it. */
export const validityOf = (
  certificate: Pick<X509Certificate, "validFrom" | "validTo">,
  now: number
): { readonly status: "ok" | "warn" | "fail"; readonly code?: string; readonly text: string } => {
  const from = Date.parse(certificate.validFrom)
  const to = Date.parse(certificate.validTo)
  if (now < from) return { status: "fail", code: "sc-certificate-not-yet-valid", text: `valid only from ${day(from)}` }
  if (now >= to) return { status: "fail", code: "sc-certificate-expired", text: `expired on ${day(to)}` }
  const days = Math.floor((to - now) / DAY_MS)
  return days < EXPIRY_WARNING_DAYS
    ? { status: "warn", code: "sc-certificate-expiring", text: `runs out on ${day(to)}, in ${days} days` }
    : { status: "ok", text: `valid until ${day(to)}` }
}

/**
 * The certificate files: readable and usable together, the gateway's certificate issued by the site's CA (or an
 * intermediate in its file), and both valid today and for `EXPIRY_WARNING_DAYS` more.
 */
export const certificateFindings = Effect.fn("certificateFindings")(function* (sc: BacnetScSettings) {
  const read = yield* readScTls(sc).pipe(Effect.provide(NodeFileSystem.layer), Effect.result)
  if (read._tag === "Failure") {
    return [
      {
        check: "bacnet-sc",
        status: "fail",
        subject: "certificate",
        message: read.failure.message,
        code: "sc-certificate-files",
        hint: "bacnet.sc names PEM files next to the config: caFile the site's CA, certFile and keyFile the gateway's certificate and its key, the key not encrypted"
      }
    ] satisfies ReadonlyArray<Finding>
  }
  const now = yield* Clock.currentTimeMillis
  const [leaf, ...chain] = certificates(read.success.cert)
  const authorities = certificates(read.success.ca)
  const findings: Array<Finding> = []
  if (leaf === undefined) return findings
  const path = trustPath(leaf, chain, authorities)
  if (path === undefined) {
    findings.push({
      check: "bacnet-sc",
      status: "fail",
      subject: "certificate",
      message: `the gateway's certificate (${sc.certFile}) was not issued by the CA in ${sc.caFile}`,
      code: "sc-certificate-untrusted",
      hint: "the hub takes only certificates from the site's CA: ask the site's integrator for a certificate issued by it, or for the CA that issued this one"
    })
  }
  const leafValidity = validityOf(leaf, now)
  findings.push({
    check: "bacnet-sc",
    status: leafValidity.status,
    subject: "certificate",
    message: `the gateway's certificate ${leafValidity.text}`,
    ...(leafValidity.code === undefined ? {} : { code: leafValidity.code }),
    ...(leafValidity.status === "ok"
      ? {}
      : {
          hint:
            leafValidity.code === "sc-certificate-not-yet-valid"
              ? "is this machine's clock right? Otherwise the certificate was issued for later"
              : "ask the site's integrator for a new certificate from the site's CA, put it in place of the old one and restart the gateway"
        })
  })
  // The authorities the certificate's chain goes through: an old CA left in the file for a rollover is not one.
  for (const authority of path ?? []) {
    const validity = validityOf(authority, now)
    if (validity.status === "ok") continue
    findings.push({
      check: "bacnet-sc",
      status: validity.status,
      subject: "certificate",
      message: `the CA that issued the gateway's certificate (${authority.subject.replaceAll("\n", ", ")}) ${validity.text}`,
      ...(validity.code === undefined ? {} : { code: validity.code }),
      hint: "the hub checks the gateway's certificate against it: ask the site's integrator for a certificate from the CA's current one"
    })
  }
  return findings
})

/** What to check when the hub did not take the gateway, by the connector's words. */
export const hubHint = (failure: string): string =>
  /certificate|handshake|alert|tls|ssl/i.test(failure)
    ? "the TLS handshake failed: was the gateway's certificate issued by the site's CA, is bacnet.sc.caFile the CA of the hub's certificate, and does the hub take TLS 1.3?"
    : /refused|ECONNREFUSED/i.test(failure)
      ? "nothing accepts connections there: is the hub's BACnet/SC function on, at the port in the URI?"
      : /duplicate/i.test(failure)
        ? "another node holds the gateway's VMAC or UUID: leave bacnet.sc.vmac out, or give another"
        : "is the hub up, does bacnet.sc.primaryHubUri name it (wss://host:port), and does a firewall let its TCP port through?"

/**
 * Where a node of its own stands once it has waited for the hub: on it (primary or failover), or why not. Still
 * connecting after the wait says so, with the primary's failure when it had one.
 */
export const hubOutcome = Effect.fn("hubOutcome")(function* (
  connector: ScHubConnector,
  within: Duration.Duration
): Effect.fn.Return<
  | { readonly _tag: "on"; readonly status: Extract<ScHubStatus, { readonly _tag: "Connected" }> }
  | { readonly _tag: "off"; readonly reason: string }
> {
  yield* awaitHub(connector, within)
  const status = yield* connector.status
  switch (status._tag) {
    case "Connected":
      return { _tag: "on", status }
    case "Disconnected":
      return { _tag: "off", reason: status.lastFailure }
    case "Connecting":
      return {
        _tag: "off",
        reason:
          status.lastFailure === undefined
            ? `no answer from the hub within ${Duration.format(within)}`
            : `${status.lastFailure}, and no other hub took it within ${Duration.format(within)}`
      }
  }
})

/**
 * The hub, then each device through it. Doctor joins the hub as a node of its own, with a UUID and VMAC of its own,
 * so a running gateway keeps its connection.
 */
export const askBacnetSc = Effect.fn("askBacnetSc")(function* (
  config: GatewayConfig,
  devices: ReadonlyArray<BacnetScDevice>,
  nextOf: (device: BacnetScDevice) => string | undefined,
  network: Network | undefined
): Effect.fn.Return<
  { readonly hub: ReadonlyArray<Finding>; readonly devices: ReadonlyArray<Finding> },
  never,
  Scope.Scope
> {
  const sc = config.bacnet.sc
  if (sc === undefined) return { hub: [], devices: [] }
  const { uuid: _uuid, vmac: _vmac, ...own } = sc
  const opened = yield* makeBacnetScNetwork(own, {
    identity: { site: config.site, building: config.building, gateway: `${config.id}/doctor` },
    requestTimeoutMs: config.bacnet.requestTimeoutMs,
    retries: config.bacnet.retries,
    ...(network === undefined ? {} : { network })
  }).pipe(Effect.result)
  const skipped = (why: string) =>
    devices.map((device): Finding => ({ check: "device", status: "skip", subject: device.id, message: why }))
  if (opened._tag === "Failure") {
    // The certificate finding already says what is wrong with the files.
    return { hub: [], devices: skipped("not asked: the BACnet/SC certificate files cannot be used") }
  }
  const { client, connector } = opened.success
  const outcome = yield* hubOutcome(connector, hubRoundWait(sc))
  if (outcome._tag === "off") {
    const reason = outcome.reason
    return {
      hub: [
        {
          check: "bacnet-sc",
          status: "fail",
          subject: "hub",
          message: `the BACnet/SC hub did not take the gateway: ${reason}`,
          code: "sc-hub-unreachable",
          hint: hubHint(reason)
        }
      ],
      devices: skipped("not asked: the gateway is not on the BACnet/SC hub")
    }
  }
  const status = outcome.status
  const uri = status.hub === "primary" ? sc.primaryHubUri : (sc.failoverHubUri ?? sc.primaryHubUri)
  const hub: Finding = {
    check: "bacnet-sc",
    status: status.hub === "primary" ? "ok" : "warn",
    subject: "hub",
    message:
      status.hub === "primary"
        ? `on the hub at ${uri}`
        : `on the failover hub at ${uri}: the primary did not take the gateway${status.primaryFailure === undefined ? "" : ` (${status.primaryFailure})`}`,
    ...(status.hub === "primary"
      ? {}
      : { code: "sc-hub-failover", hint: hubHint(status.primaryFailure ?? "the primary hub did not answer") })
  }
  const asked = yield* Effect.forEach(
    devices,
    (device): Effect.Effect<Finding> => {
      const fixed = device.vmac === undefined ? undefined : parseScNodeAddress(device.vmac)
      const where = fixed === undefined ? "through the hub" : `at VMAC ${fixed.vmac}`
      const notFound = `device ${device.deviceInstance} not found ${where}: no I-Am answered`
      return client.locate(device.deviceInstance, fixed === undefined ? {} : { target: { address: fixed } }).pipe(
        Effect.map((found): Finding => {
          if (found.conflicts.length > 0) {
            const nodes = [found, ...found.conflicts].map((node) => node.address.vmac).join(", ")
            return deviceFailure(
              device,
              "configuration",
              `${found.conflicts.length + 1} nodes answer as device ${device.deviceInstance}: VMACs ${nodes}; set the device's vmac, or give one of them another instance`,
              nextOf(device)
            )
          }
          return {
            check: "device",
            status: "ok",
            subject: device.id,
            message: `bacnet-sc device ${device.deviceInstance}: answered from VMAC ${found.address.vmac}`
          }
        }),
        Effect.catchTags({
          BacnetTimeout: () => Effect.succeed(deviceFailure(device, "connection", notFound, nextOf(device))),
          BacnetSocketError: (error) =>
            Effect.succeed(deviceFailure(device, "connection", error.message, nextOf(device)))
        }),
        Effect.timeoutOrElse({
          duration: DEVICE_DEADLINE,
          orElse: () => Effect.succeed(deviceFailure(device, "connection", notFound, nextOf(device)))
        })
      )
    },
    { concurrency: 4 }
  )
  return { hub: [hub], devices: asked }
})
