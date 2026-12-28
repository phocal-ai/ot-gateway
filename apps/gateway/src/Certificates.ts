/**
 * The certificate files the config names (`mqtt.tls`, `bacnet.sc`, `status.tls`) with their dates, for the status and
 * `doctor`, and the gateway's own warning before one runs out: an expired one stops the broker connection, every
 * BACnet/SC device or the status page at a moment nobody is looking.
 *
 * Read when a config starts, as the connections read them, so the dates are those of the certificates in use: a file
 * replaced since counts after the restart that takes it. A file that cannot be read or holds no certificate is left
 * out here, since the connection that needs it says so. No key is read.
 */
import {
  certificateHint,
  certificateName,
  certificateSentence,
  certificateState,
  type CertificateState,
  type CertificateStatus
} from "@ot-gateway/api"
import { certificateExpires, type GatewayConfig, peerText, readCertificateFile } from "@ot-gateway/core"
import { Clock, Effect, Metric, Option, Schedule } from "effect"
import { X509Certificate } from "node:crypto"

/** How often the gateway looks at the dates again. */
const CHECK_INTERVAL = "1 hour"

/** The certificates of a PEM text, in its order; a block Node cannot read is left out. */
export const certificatesIn = (text: string): ReadonlyArray<X509Certificate> =>
  (text.match(/-----BEGIN CERTIFICATE-----[^]*?-----END CERTIFICATE-----/g) ?? []).flatMap((block) => {
    try {
      return [new X509Certificate(block)]
    } catch {
      return []
    }
  })

interface CertificateFile {
  readonly use: string
  readonly setting: string
  readonly file: string
  /** A CA file: the one valid longest counts, not the first. */
  readonly authority: boolean
}

/** The files with certificates `config` names. A CA file is only the gateway's when the config names one. */
const certificateFilesOf = (config: GatewayConfig): ReadonlyArray<CertificateFile> => {
  const tls = config.mqtt.tls
  const sc = config.bacnet.sc
  const page = config.status?.tls
  return [
    ...(tls?.certFile === undefined
      ? []
      : [{ use: "broker-client", setting: "mqtt.tls.certFile", file: tls.certFile, authority: false }]),
    ...(tls?.caFile === undefined
      ? []
      : [{ use: "broker-ca", setting: "mqtt.tls.caFile", file: tls.caFile, authority: true }]),
    ...(sc === undefined
      ? []
      : [
          { use: "bacnet-sc", setting: "bacnet.sc.certFile", file: sc.certFile, authority: false },
          { use: "bacnet-sc-ca", setting: "bacnet.sc.caFile", file: sc.caFile, authority: true }
        ]),
    ...(page === undefined
      ? []
      : [{ use: "status-page", setting: "status.tls.certFile", file: page.certFile, authority: false }])
  ]
}

/** A distinguished name on one line: Node puts each part on its own. */
const nameLine = (name: string) => peerText(name.replaceAll("\n", ", "), 200)

/** The certificate files of `config` that can be read, one entry each. */
export const readCertificates = Effect.fn("readCertificates")(function* (config: GatewayConfig) {
  const read = yield* Effect.forEach(certificateFilesOf(config), ({ use, setting, file, authority }) =>
    readCertificateFile(file).pipe(
      Effect.option,
      Effect.map((text): ReadonlyArray<CertificateStatus> => {
        const found = certificatesIn(Option.getOrElse(text, () => ""))
        const [first, ...others] = found
        if (first === undefined) return []
        const counts = authority
          ? others.reduce((last, each) => (Date.parse(each.validTo) > Date.parse(last.validTo) ? each : last), first)
          : first
        return [
          {
            use,
            setting,
            file,
            subject: nameLine(counts.subject),
            issuer: nameLine(counts.issuer),
            validFrom: Date.parse(counts.validFrom),
            validTo: Date.parse(counts.validTo)
          }
        ]
      })
    )
  )
  return read.flat()
})

/**
 * Says in the log when one of `certificates` starts to run out, expires or is not valid yet, once for each, at the start
 * and as the days pass, and keeps `ot_gateway_certificate_expires_timestamp_seconds`. Runs until interrupted.
 */
export const watchCertificates = Effect.fnUntraced(function* (certificates: ReadonlyArray<CertificateStatus>) {
  const said = new Map<string, CertificateState>()
  const check = Effect.gen(function* () {
    // Wall time, since a certificate's dates are: on a Pi whose clock is not set yet this says "not valid yet".
    const now = yield* Clock.currentTimeMillis
    for (const certificate of certificates) {
      yield* Metric.update(
        Metric.withAttributes(certificateExpires, { use: certificate.use }),
        certificate.validTo / 1000
      )
      const state = certificateState(certificate, now)
      const before = said.get(certificate.use) ?? "ok"
      said.set(certificate.use, state)
      if (state === before) continue
      const message = `${certificateName(certificate.use)} ${certificateSentence(certificate, now)}`
      const annotated = Effect.annotateLogs({
        setting: certificate.setting,
        file: certificate.file,
        ...(state === "ok" ? {} : { fix: certificateHint(certificate, now) })
      })
      if (state === "ok") yield* Effect.logInfo(message).pipe(annotated)
      else yield* (state === "expired" ? Effect.logError(message) : Effect.logWarning(message)).pipe(annotated)
    }
  })
  yield* check.pipe(Effect.repeat(Schedule.spaced(CHECK_INTERVAL)))
})
