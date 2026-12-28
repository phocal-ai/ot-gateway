"use client"

/**
 * The Settings tab's last card: the certificate files the config names, until when each is valid, and who issued it.
 * Last on the page, since it comes with the status and not with the config: nothing moves when it arrives. Nothing
 * for a config that names no certificate, or a gateway before it listed them.
 */
import { certificateSentence, certificateState } from "@ot-gateway/api"
import { useGateway } from "@/components/gateway-shell"
import { statusOf } from "@/components/live"
import { Badge } from "@/components/ui/badge"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { capitalized, certificateTitle } from "@/lib/certificates"

const badges = {
  ok: { variant: "success", text: "valid" },
  expiring: { variant: "warning", text: "runs out soon" },
  expired: { variant: "destructive", text: "expired" },
  "not-yet-valid": { variant: "warning", text: "not valid yet" }
} as const

export const CertificatesCard = () => {
  const status = statusOf(useGateway())
  const certificates = status?.certificates ?? []
  if (status === undefined || certificates.length === 0) return null
  return (
    <Card>
      <CardHeader>
        <CardTitle>Certificates</CardTitle>
      </CardHeader>
      <CardContent>
        <ul className="divide-y text-sm">
          {certificates.map((certificate) => {
            const badge = badges[certificateState(certificate, status.now)]
            return (
              <li
                className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-4 gap-y-1 py-3 first:pt-0 last:pb-0"
                key={certificate.use}
              >
                <div className="min-w-0">
                  <p className="font-medium">{certificateTitle(certificate.use)}</p>
                  <p className="tabular-nums">
                    {capitalized(certificateSentence(certificate, status.now).replace(/^is /, ""))}
                  </p>
                  <p className="font-mono text-xs break-all text-muted-foreground">{certificate.file}</p>
                  <p className="text-xs break-words text-muted-foreground">
                    Issued to {certificate.subject} · by {certificate.issuer}
                  </p>
                </div>
                <Badge variant={badge.variant}>{badge.text}</Badge>
              </li>
            )
          })}
        </ul>
      </CardContent>
    </Card>
  )
}
