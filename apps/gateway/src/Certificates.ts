/**
 * The certificate files the config names (`mqtt.tls`, `bacnet.sc`, `status.tls`) with their dates, for the status and
 * `doctor`, and the gateway's own warning before one runs out: an expired one stops the broker connection, every
 * BACnet/SC device or the status page at a moment nobody is looking.
 *
 * Read when a config starts, as the connections read them, so the dates are those of the certificates in use: a file
 * replaced since counts after the restart that takes it. A file that cannot be read or holds no certificate is left
 * out here, since the connection that needs it says so.
 *
 * Of a CA file's certificates the one valid longest counts, of those valid now: an old CA kept beside its successor
 * stops nothing, and neither does a successor put there before its first day. Which one that is changes as the days
 * pass, so it is worked out at each look (`certificatesAt`). For BACnet/SC the gateway's own certificate says which CA
 * matters: the one that issued it, whatever else the file holds.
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
import { Clock, Effect, Metric, Schedule } from "effect"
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

/** Most certificates between the gateway's and the site's CA. */
const MAX_CHAIN = 8

/** Whether `issuer` signed `subject`: its name as the issuer, and its key verifies the signature. */
const issuedBy = (subject: X509Certificate) => (issuer: X509Certificate) =>
  subject.checkIssued(issuer) && subject.verify(issuer.publicKey)

/**
 * The steps from the certificate above `leaf` up to an authority of the CA file: intermediates from the certFile's own
 * chain, each issued by the next, the last by the site's CA. A step is every certificate that could be it: a CA renewed
 * with its key is there twice, and either will do. Undefined when the chain does not end at the site's CA, however many
 * certificates the certFile carries.
 */
export const trustPath = (
  leaf: X509Certificate,
  chain: ReadonlyArray<X509Certificate>,
  authorities: ReadonlyArray<X509Certificate>
): ReadonlyArray<ReadonlyArray<X509Certificate>> | undefined => {
  const path: Array<X509Certificate> = []
  let current = leaf
  for (let hop = 0; hop < MAX_CHAIN; hop++) {
    const anchors = authorities.filter(issuedBy(current))
    if (anchors.length > 0) return [...path.map((each) => [each]), anchors]
    const next = chain.find((candidate) => !path.includes(candidate) && issuedBy(current)(candidate))
    if (next === undefined) return undefined
    path.push(next)
    current = next
  }
  return undefined
}

type Dates = Pick<CertificateStatus, "validFrom" | "validTo">

/** Of certificates that can stand in for each other, the one that counts at `now`: the longest valid of those valid now, else the next to be valid, else the last that was. */
export const countingAt = <A extends Dates>(certificates: ReadonlyArray<A>, now: number): A | undefined => {
  const longest = certificates.toSorted((left, right) => right.validTo - left.validTo)
  return (
    longest.find((each) => each.validFrom <= now && now < each.validTo) ??
    longest.filter((each) => now < each.validFrom).toSorted((left, right) => left.validFrom - right.validFrom)[0] ??
    longest[0]
  )
}

interface CertificateFile {
  readonly use: string
  readonly setting: string
  readonly file: string
  /** A CA file: any of its certificates may count, not only the first. */
  readonly authority: boolean
}

/** A certificate file as it was read: the steps that all have to hold, each with the certificates that can be it. */
export interface CertificatesRead extends Pick<CertificateFile, "use" | "setting" | "file"> {
  readonly steps: ReadonlyArray<ReadonlyArray<Dates & Pick<CertificateStatus, "subject" | "issuer">>>
}

/** `use` of the status page's own certificate, which its server reads once, when the gateway starts. */
export const STATUS_PAGE_USE = "status-page"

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
      : [{ use: STATUS_PAGE_USE, setting: "status.tls.certFile", file: page.certFile, authority: false }])
  ]
}

/** A distinguished name on one line: Node puts each part on its own. */
const nameLine = (name: string) => peerText(name.replaceAll("\n", ", "), 200)

/** A certificate's dates in Unix ms. */
export const datesOf = (certificate: Pick<X509Certificate, "validFrom" | "validTo">): Dates => ({
  validFrom: Date.parse(certificate.validFrom),
  validTo: Date.parse(certificate.validTo)
})

/** What `doctor` makes of a certificate's state. */
export const certificateFindingStatus = {
  ok: "ok",
  expiring: "warn",
  expired: "fail",
  "not-yet-valid": "fail"
} as const satisfies Record<CertificateState, string>

/** The certificates of a file; none when it cannot be read. */
const certificatesOf = (file: string) =>
  readCertificateFile(file).pipe(
    Effect.map(certificatesIn),
    Effect.orElseSucceed((): ReadonlyArray<X509Certificate> => [])
  )

/** The certificate files of `config` that can be read. */
export const readCertificates = Effect.fn("readCertificates")(function* (config: GatewayConfig) {
  const read = yield* Effect.forEach(certificateFilesOf(config), ({ use, setting, file, authority }) =>
    Effect.gen(function* () {
      const found = yield* certificatesOf(file)
      if (found.length === 0) return []
      const [leaf, ...chain] =
        use === "bacnet-sc-ca" && config.bacnet.sc !== undefined ? yield* certificatesOf(config.bacnet.sc.certFile) : []
      const path = leaf === undefined ? undefined : trustPath(leaf, chain, found)
      const steps = path ?? [authority ? found : found.slice(0, 1)]
      return [
        {
          use,
          setting,
          file,
          steps: steps.map((step) =>
            step.map((each) => ({ subject: nameLine(each.subject), issuer: nameLine(each.issuer), ...datesOf(each) }))
          )
        } satisfies CertificatesRead
      ]
    })
  )
  return read.flat()
})

/** One entry for each file as it stands at `now`: of several steps, the one that fails first. */
export const certificatesAt = (read: ReadonlyArray<CertificatesRead>, now: number): ReadonlyArray<CertificateStatus> =>
  read.flatMap(({ use, setting, file, steps }) => {
    const [first] = steps
      .flatMap((step) => countingAt(step, now) ?? [])
      .toSorted(
        (left, right) => Number(right.validFrom > now) - Number(left.validFrom > now) || left.validTo - right.validTo
      )
    return first === undefined ? [] : [{ use, setting, file, ...first }]
  })

/** What the log last said of each certificate, kept for as long as the gateway runs: a config applied from the page does not repeat it. */
export type CertificatesSaid = Map<string, { readonly state: CertificateState; readonly validTo: number }>

/**
 * Says in the log when one of the certificates starts to run out, expires or is not valid yet, once for each, at the
 * start and as the days pass, and keeps `ot_gateway_certificate_expires_timestamp_seconds`. Runs until interrupted.
 */
export const watchCertificates = Effect.fnUntraced(function* (
  read: ReadonlyArray<CertificatesRead>,
  said: CertificatesSaid = new Map()
) {
  const check = Effect.gen(function* () {
    // Wall time, since a certificate's dates are: on a Pi whose clock is not set yet this says "not valid yet".
    const now = yield* Clock.currentTimeMillis
    for (const certificate of certificatesAt(read, now)) {
      yield* Metric.update(
        Metric.withAttributes(certificateExpires, { use: certificate.use }),
        certificate.validTo / 1000
      )
      const state = certificateState(certificate, now)
      const before = said.get(certificate.use)
      said.set(certificate.use, { state, validTo: certificate.validTo })
      if (state === (before?.state ?? "ok") && (state === "ok" || before?.validTo === certificate.validTo)) continue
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
