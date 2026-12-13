"use client"
/**
 * Undo on the Settings tab: back to the config from before the last change, whoever made it (this page, an
 * `ot-gateway` command), as `ot-gateway config undo` does. The dialog asks the gateway what going back changes
 * (`/api/config/previous`) and shows it before anything is written; "Go back and apply" then saves the previous
 * text like any other save: checked, refused when the file changed meanwhile, applied without a restart and rolled
 * back when it does not start. The config it replaces becomes the backup, so a second undo brings the change back.
 */
import type { ConfigPrevious, EditStatus } from "@ot-gateway/api"
import { Effect } from "effect"
import { useEffect, useState } from "react"
import { DetailDialog } from "@/components/detail-dialog"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { hourMinute, undoneMessage } from "@/lib/editor"
import { fetchPrevious, readToken, type SaveOutcome, saveConfig, storeToken } from "@/lib/editor-api"
import { fileName } from "@/lib/settings"
import { settle } from "@/lib/status"

type Load =
  | { readonly _tag: "loading" }
  | { readonly _tag: "failed"; readonly message: string }
  | { readonly _tag: "ready"; readonly previous: ConfigPrevious }

type Saving =
  | { readonly _tag: "idle" }
  | { readonly _tag: "saving" }
  | { readonly _tag: "done"; readonly outcome: Exclude<SaveOutcome, { readonly _tag: "saved" }> }

export const UndoDialog = ({
  edit,
  onDone
}: {
  readonly edit: EditStatus
  /** Closed: `undone` says it went back, so the page reads the running config again. */
  readonly onDone: (undone: string | undefined) => void
}) => {
  const [load, setLoad] = useState<Load>({ _tag: "loading" })
  const [saving, setSaving] = useState<Saving>({ _tag: "idle" })
  const [token, setToken] = useState(() => readToken() ?? "")
  const busy = saving._tag === "saving"

  const ask = () => {
    setLoad({ _tag: "loading" })
    setSaving({ _tag: "idle" })
    void settle(fetchPrevious).then((result) =>
      setLoad(
        result._tag === "Success"
          ? { _tag: "ready", previous: result.success }
          : { _tag: "failed", message: result.failure.message }
      )
    )
  }
  // Asked once, when the dialog opens.
  // oxlint-disable-next-line react-hooks/exhaustive-deps
  useEffect(ask, [])

  const previous = load._tag === "ready" ? load.previous : undefined
  const goBack = () => {
    if (previous?.text === undefined || previous.etag === undefined) return
    if (edit.auth === "token") storeToken(token)
    setSaving({ _tag: "saving" })
    void Effect.runPromise(saveConfig(previous.text, previous.etag)).then((outcome) => {
      if (outcome._tag === "saved") return onDone(undoneMessage(outcome.saved.applied, hourMinute(Date.now())))
      setSaving({ _tag: "done", outcome })
    })
  }
  const outcome = saving._tag === "done" ? saving.outcome : undefined
  const backup = `${fileName(edit.path)}.bak`

  return (
    <DetailDialog
      closeOnBackdrop={false}
      morph={false}
      onClose={() => {
        if (!busy) onDone(undefined)
      }}
      title="Undo the last change"
    >
      <div className="grid gap-4 text-sm">
        {load._tag === "loading" ? (
          <p className="text-muted-foreground">Reading the config from before the last change…</p>
        ) : load._tag === "failed" ? (
          <p className="break-words text-destructive">
            The config from before the last change could not be read: {load.message}
          </p>
        ) : previous?.available !== true ? (
          <p className="break-words">{previous?.reason ?? "There is nothing to go back to."}</p>
        ) : (
          <>
            <p>
              The gateway keeps the config from before the last change as <code className="font-mono">{backup}</code>,
              whether this page or an <code className="font-mono">ot-gateway</code> command made it. Going back to it
              changes:
            </p>
            {previous.changes.length === 0 ? (
              <p className="text-muted-foreground">
                Nothing the gateway runs differently: the two files differ only in how they are written.
              </p>
            ) : (
              <ul className="list-disc pl-5 break-words" data-testid="undo-changes">
                {previous.changes.map((change) => (
                  <li key={change}>{change}</li>
                ))}
              </ul>
            )}
            <p className="text-xs text-muted-foreground">
              {(previous.restartNeeded ?? []).length === 0
                ? "The gateway applies it without a restart, as it does a save."
                : `It is saved now; the ${(previous.restartNeeded ?? []).join(" and ")} takes effect when the gateway restarts, the rest at once.`}{" "}
              The config it replaces becomes the backup: a second undo brings the change back.
            </p>
            {edit.auth === "token" ? (
              <div className="grid gap-1.5">
                <label className="text-sm font-medium" htmlFor="undo-token">
                  Edit token
                </label>
                <Input
                  id="undo-token"
                  type="password"
                  autoComplete="off"
                  value={token}
                  onChange={(event) => setToken(event.target.value)}
                  disabled={busy}
                />
              </div>
            ) : null}
          </>
        )}
        {outcome === undefined ? null : outcome._tag === "conflict" ? (
          <div className="grid gap-2">
            <p className="text-destructive">
              The config file changed since this opened (another browser, or an edit by hand), so nothing was written.
            </p>
            <div>
              <Button size="sm" variant="outline" onClick={ask}>
                Look again
              </Button>
            </div>
          </div>
        ) : outcome._tag === "invalid" ? (
          <div className="break-words text-destructive">
            <p>Not written: the config from before has problems this release names.</p>
            <ul className="list-disc pl-5">
              {outcome.issues.map((issue) => (
                <li key={`${issue.path.join(".")}:${issue.message}`}>
                  {issue.path.length === 0 ? issue.message : `${issue.path.join(".")}: ${issue.message}`}
                </li>
              ))}
            </ul>
          </div>
        ) : (
          <p className="break-words text-destructive">
            {outcome._tag === "refused" ? "Refused: " : "Not applied: "}
            {outcome.message}
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          {previous?.available === true ? (
            <Button size="sm" onClick={goBack} disabled={busy || outcome?._tag === "conflict"}>
              {busy ? "Going back and applying…" : "Go back and apply"}
            </Button>
          ) : null}
          <Button size="sm" variant="ghost" onClick={() => onDone(undefined)} disabled={busy}>
            {previous?.available === true || load._tag === "loading" ? "Cancel" : "Close"}
          </Button>
        </div>
      </div>
    </DetailDialog>
  )
}
