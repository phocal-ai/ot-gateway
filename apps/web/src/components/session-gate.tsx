"use client"
/**
 * The sign-in of a status page that listens on the network. It asks the gateway whether this browser must sign in
 * while the page loads as it always did: on loopback (and on the gateway's own machine) the answer is "open" and
 * nothing changes, not even the first paint. When the browser must sign in, the page gives way to the sign-in, and
 * starts afresh after it. Asked again whenever the page is shown again or a status poll got no answer, so a session
 * that ended (after 30 days, a restart of the gateway, or with a new password) brings the sign-in back instead of a page that says
 * "unreachable".
 */
import { type FormEvent, Fragment, type ReactNode, useCallback, useEffect, useState } from "react"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { forgetTokens, SESSION_KEY, storeToken } from "@/lib/editor-api"
import { fetchSession, SESSION_CHECK_EVENT, type Session, type SignIn, signIn, signOut, waitText } from "@/lib/session"

const Centered = ({ children }: { readonly children: ReactNode }) => (
  <main className="mx-auto flex min-h-dvh max-w-sm flex-col justify-center gap-4 p-4">{children}</main>
)

const problemText = (outcome: SignIn | undefined) =>
  outcome === undefined || outcome._tag === "signed-in"
    ? undefined
    : outcome._tag === "wrong"
      ? "Wrong password."
      : outcome._tag === "wait"
        ? `Too many wrong passwords. ${waitText(outcome.seconds)}`
        : outcome.message

const SignInForm = ({ onSignedIn }: { readonly onSignedIn: () => void }) => {
  const [password, setPassword] = useState("")
  const [busy, setBusy] = useState(false)
  const [outcome, setOutcome] = useState<SignIn | undefined>(undefined)
  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (busy || password === "") return
    setBusy(true)
    void signIn(password).then((result) => {
      setBusy(false)
      setOutcome(result)
      if (result._tag === "signed-in") onSignedIn()
    })
  }
  const problem = problemText(outcome)
  return (
    <Centered>
      <Card>
        <CardHeader>
          <CardTitle>OT Gateway</CardTitle>
          <CardDescription>Sign in to see this gateway.</CardDescription>
        </CardHeader>
        <CardContent>
          <form className="grid gap-3" onSubmit={submit}>
            <div className="grid gap-1.5">
              <label className="text-sm font-medium" htmlFor="page-password">
                Page password
              </label>
              <Input
                id="page-password"
                name="password"
                type="password"
                autoComplete="current-password"
                autoFocus
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                aria-invalid={problem !== undefined}
                aria-describedby={problem === undefined ? "page-password-help" : "page-password-problem"}
              />
              {problem === undefined ? null : (
                <p id="page-password-problem" role="alert" className="text-sm text-destructive">
                  {problem}
                </p>
              )}
            </div>
            <Button type="submit" disabled={busy || password === ""}>
              {busy ? "Signing in…" : "Sign in"}
            </Button>
            <p id="page-password-help" className="text-xs text-muted-foreground">
              OT_GATEWAY_PAGE_PASSWORD from the gateway&apos;s ot-gateway.env. This browser stays signed in for 30 days,
              or until the gateway restarts.
            </p>
          </form>
        </CardContent>
      </Card>
    </Centered>
  )
}

export const SessionGate = ({ children }: { readonly children: ReactNode }) => {
  const [session, setSession] = useState<Session>({ state: "checking" })
  /** Counts the sessions other tabs began or ended: the page below starts afresh with each. */
  const [tabsSession, setTabsSession] = useState(0)
  const [problem, setProblem] = useState<string | undefined>(undefined)
  const check = useCallback(() => {
    void fetchSession().then((next) => {
      // A session that ended (30 days, a restart, a new password) takes this tab's edit token with it, as signing out
      // does: whoever signs in next starts without it.
      if (next.state === "login" || next.state === "closed") storeToken(undefined)
      // A check that got no answer changes nothing once the page knows: the status poll says "unreachable" itself.
      setSession((previous) => (next.state === "unknown" && previous.state !== "checking" ? previous : next))
    })
  }, [])
  useEffect(() => {
    check()
    const onVisible = () => {
      if (document.visibilityState === "visible") check()
    }
    document.addEventListener("visibilitychange", onVisible)
    // Another tab signed in or out: what this one has open (a form with the edit token in it) goes, and it asks again.
    const onStorage = (event: StorageEvent) => {
      if (event.key !== SESSION_KEY) return
      setTabsSession((count) => count + 1)
      check()
    }
    window.addEventListener("storage", onStorage)
    // A poll that got no status: the session may have ended (30 days, a restart, a new password), so ask again.
    window.addEventListener(SESSION_CHECK_EVENT, check)
    return () => {
      document.removeEventListener("visibilitychange", onVisible)
      window.removeEventListener("storage", onStorage)
      window.removeEventListener(SESSION_CHECK_EVENT, check)
    }
  }, [check])

  if (session.state === "login") {
    return (
      <SignInForm
        onSignedIn={() => {
          // A new session starts without an edit token kept from an earlier one, in any tab.
          forgetTokens()
          setProblem(undefined)
          setSession({ state: "signed-in" })
        }}
      />
    )
  }
  if (session.state === "closed") {
    return (
      <Centered>
        <Card>
          <CardHeader>
            <CardTitle>OT Gateway</CardTitle>
            <CardDescription>This page is closed to other machines.</CardDescription>
          </CardHeader>
          <CardContent className="grid gap-3 text-sm">
            <p>{session.message}</p>
            <Button variant="outline" onClick={check}>
              Check again
            </Button>
          </CardContent>
        </Card>
      </Centered>
    )
  }
  return (
    <>
      <Fragment key={tabsSession}>{children}</Fragment>
      {session.state === "signed-in" ? (
        <footer className="mx-auto flex max-w-6xl items-center justify-end gap-3 px-4 pb-6 sm:px-8">
          {problem === undefined ? null : (
            <p role="alert" className="text-sm text-destructive">
              {problem}
            </p>
          )}
          <Button
            variant="ghost"
            size="sm"
            className="text-muted-foreground"
            onClick={() => {
              // The edit token goes with the session: the next person here signs in to read only. The other tabs hear
              // of it once the gateway ended the session, and go to the sign-in too.
              storeToken(undefined)
              setProblem(undefined)
              void signOut().then((why) => {
                if (why !== undefined) return setProblem(why)
                forgetTokens()
                setSession({ state: "login" })
              })
            }}
          >
            Sign out
          </Button>
        </footer>
      ) : null}
    </>
  )
}
