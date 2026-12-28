/**
 * The TLS certificates the gateway uses (`certificates` in `/api/status`), and how one stands today: shared by the
 * gateway's own warning, `ot-gateway status` and `doctor`, and the status page, so all of them warn on the same day.
 */
import { Schema } from "effect"

/**
 * One certificate file of the config, as the gateway read it when its config started. A file with several is one entry:
 * the gateway's own certificate is the first of its file; of a CA file it is the one that is valid longest of those valid
 * now, since neither an old CA beside its successor nor a successor before its first day stops anything. Of the site's
 * BACnet/SC CA file it is the one that issued the gateway's certificate.
 */
export const CertificateStatus = Schema.Struct({
  /**
   * What it is for: `broker-client` and `broker-ca` (`mqtt.tls`), `bacnet-sc` and `bacnet-sc-ca` (`bacnet.sc`),
   * `status-page` (`status.tls`). Text, not literals, so an older CLI reads a newer gateway's.
   */
  use: Schema.String,
  /** The config key that names the file, such as `mqtt.tls.certFile`. */
  setting: Schema.String,
  /** The file, as the gateway reads it. */
  file: Schema.String,
  /** Who it was issued to and by, one line each, such as `CN=gateway-1, O=Example`. */
  subject: Schema.String,
  issuer: Schema.String,
  /** Unix ms from when and until when it is valid. */
  validFrom: Schema.Number,
  validTo: Schema.Number
})
export type CertificateStatus = typeof CertificateStatus.Type

/** How many days before a certificate runs out the gateway starts to warn. */
export const CERTIFICATE_WARNING_DAYS = 30
const DAY_MS = 86_400_000

export type CertificateState = "ok" | "expiring" | "expired" | "not-yet-valid"

/** How a certificate stands at `now` (wall-clock ms, since its dates are). */
export const certificateState = (
  certificate: Pick<CertificateStatus, "validFrom" | "validTo">,
  now: number
): CertificateState =>
  now < certificate.validFrom
    ? "not-yet-valid"
    : now >= certificate.validTo
      ? "expired"
      : certificate.validTo - now < CERTIFICATE_WARNING_DAYS * DAY_MS
        ? "expiring"
        : "ok"

/** The certificate's day as `2027-03-01`, in UTC, as certificates are dated. */
export const certificateDay = (ms: number) => new Date(ms).toISOString().slice(0, 10)

const names: Readonly<Record<string, string>> = {
  "broker-client": "the gateway's certificate for the broker",
  "broker-ca": "the broker's CA certificate",
  "bacnet-sc": "the gateway's BACnet/SC certificate",
  "bacnet-sc-ca": "the site's BACnet/SC CA certificate",
  "status-page": "the status page's certificate"
}

/** What a certificate is for, in words, as a sentence starts. */
export const certificateName = (use: string) => names[use] ?? `the certificate for ${use}`

/** What to say after `certificateName`: `is valid until 2027-03-01`, `runs out on 2027-03-01, in 12 days`, `expired on …` or `is valid only from …`. */
export const certificateSentence = (certificate: Pick<CertificateStatus, "validFrom" | "validTo">, now: number) => {
  switch (certificateState(certificate, now)) {
    case "ok":
      return `is valid until ${certificateDay(certificate.validTo)}`
    case "expiring": {
      const days = Math.floor((certificate.validTo - now) / DAY_MS)
      const left = days === 0 ? "in less than a day" : days === 1 ? "in 1 day" : `in ${days} days`
      return `runs out on ${certificateDay(certificate.validTo)}, ${left}`
    }
    case "expired":
      return `expired on ${certificateDay(certificate.validTo)}`
    case "not-yet-valid":
      return `is valid only from ${certificateDay(certificate.validFrom)}`
  }
}

/** The certificates that need a look at `now`: running out, expired or not valid yet. */
export const certificatesToCheck = (certificates: ReadonlyArray<CertificateStatus> | undefined, now: number) =>
  (certificates ?? []).filter((certificate) => certificateState(certificate, now) !== "ok")

/** What to do about a certificate that needs a look. */
export const certificateHint = (
  certificate: Pick<CertificateStatus, "validFrom" | "validTo" | "setting">,
  now: number
) =>
  certificateState(certificate, now) === "not-yet-valid"
    ? "is this machine's clock right? Otherwise the certificate was issued for later"
    : `put a new certificate in place of the file ${certificate.setting} names, with its key where it has one, and restart the gateway`
