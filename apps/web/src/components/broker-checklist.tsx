"use client"
/**
 * What to check when the gateway has no broker connection: what the last attempt means in a sentence, the things
 * to check, most likely first (`brokerWhatToCheck`, by the attempt's own words), and where to go next. On the
 * Status tab's Broker details, the setup guide's broker step and under a failed test in the Broker form.
 */
import { type BrokerContext, type BrokerHint, brokerWhatToCheck, type EditStatus } from "@ot-gateway/api"
import Link from "next/link"
import { type ReactNode, useEffect, useState } from "react"
import { fetchEditStatus } from "@/lib/editor-api"
import { fetchConfig, settle } from "@/lib/status"

/** The broker settings the checks name: the user from the running config, the password's state from the editor. */
export const brokerContextOf = (
  url: string,
  username: string | undefined,
  edit: Pick<EditStatus, "password"> | undefined
): BrokerContext => ({ url, username, password: edit?.password })

/**
 * The running broker settings, asked for once when a checklist shows: until they come (or if they do not), the
 * checks are the ones that need only the address.
 */
export const useBrokerContext = (url: string): { readonly context: BrokerContext; readonly canEdit: boolean } => {
  const [known, setKnown] = useState<{ readonly context: BrokerContext; readonly canEdit: boolean }>({
    context: { url },
    canEdit: false
  })
  useEffect(() => {
    let cancelled = false
    void Promise.all([settle(fetchConfig), settle(fetchEditStatus)]).then(([config, edit]) => {
      if (cancelled) return
      const mqtt =
        config._tag === "Success" ? config.success.sections.find((section) => section.key === "mqtt") : undefined
      const username = mqtt?.entries.find((entry) => entry.key === "username")?.value
      const status = edit._tag === "Success" ? edit.success : undefined
      setKnown({
        context: brokerContextOf(url, typeof username === "string" ? username : undefined, status),
        canEdit: status?.enabled === true
      })
    })
    return () => {
      cancelled = true
    }
  }, [url])
  return known
}

/** What the link to the Broker form says, by what is wrong. */
export const settingsActionLabel = (kind: BrokerHint["kind"]) =>
  kind === "password" ? "Set the password" : kind === "login" ? "Check the login" : "Open the broker settings"

export const BrokerChecklist = ({
  error,
  context,
  children
}: {
  /** What the last attempt said; the general list without it. */
  readonly error: string | undefined
  readonly context: BrokerContext
  /** Where to go next: links or buttons under the list. */
  readonly children?: ReactNode
}) => {
  const hint = brokerWhatToCheck(error, context)
  return (
    <div className="grid gap-2 rounded-md border px-3 py-2 text-sm" data-broker-hint={hint.kind}>
      <p className="font-medium">{hint.meaning}</p>
      <ol className="grid list-decimal gap-1 pl-5 text-muted-foreground">
        {hint.checks.map((check) => (
          <li className="break-words" key={check}>
            {check}
          </li>
        ))}
      </ol>
      {children === undefined ? null : <div className="flex flex-wrap gap-x-4 gap-y-1">{children}</div>}
    </div>
  )
}

const link = "underline underline-offset-4"

/**
 * The checklist with its links, for a page that is not the Broker form: the form (when this page may edit) and the
 * gateway's log.
 */
export const BrokerHelp = ({ url, error }: { readonly url: string; readonly error: string | undefined }) => {
  const { context, canEdit } = useBrokerContext(url)
  const hint = brokerWhatToCheck(error, context)
  return (
    <BrokerChecklist context={context} error={error}>
      {canEdit ? (
        <Link className={link} href="/settings/?broker=1">
          {settingsActionLabel(hint.kind)} →
        </Link>
      ) : null}
      <Link className={link} href="/logs/">
        See the log →
      </Link>
    </BrokerChecklist>
  )
}
