"use client"
/**
 * A test write in a point's panel, for a point that takes commands: type a value (or pick on or off), confirm it,
 * and the gateway sends it through its command guard, as a command on the point's `$set` topic goes: within the
 * limits, logged, listed among the device's commands. For commissioning, to see that a command arrives; a consumer
 * sends its commands over MQTT. It needs what editing needs: where editing is off the panel says why, and where it
 * takes the edit token, the token is asked for here.
 */
import type { PointInfo } from "@ot-gateway/api"
import type { EditStatus } from "@ot-gateway/api"
import { Effect, Result } from "effect"
import { useEffect, useState } from "react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { fetchEditStatus, readToken, storeToken } from "@/lib/editor-api"
import { testWrite, type Outcome } from "@/lib/setup-api"
import { settle, unitLabel } from "@/lib/status"
import { typedValue, valueText, type WriteKind, writeResultText } from "@/lib/write-test"
import type { WriteTest as WriteResult } from "@ot-gateway/api"

type Step =
  | { readonly _tag: "ask" }
  | { readonly _tag: "confirm"; readonly value: number | boolean }
  | { readonly _tag: "sending"; readonly value: number | boolean }
  | { readonly _tag: "done"; readonly outcome: Outcome<WriteResult> }

export const WriteTest = ({
  point,
  kind
}: {
  readonly point: PointInfo
  /** What the command guard takes for it: on or off, a state (a whole number from 1), or a number. */
  readonly kind: WriteKind
}) => {
  const [edit, setEdit] = useState<EditStatus>()
  const [token, setToken] = useState(() => readToken() ?? "")
  useEffect(() => {
    let cancelled = false
    void settle(fetchEditStatus).then((result) => {
      if (!cancelled && Result.isSuccess(result)) setEdit(result.success)
    })
    return () => {
      cancelled = true
    }
  }, [])
  const [text, setText] = useState("")
  const [step, setStep] = useState<Step>({ _tag: "ask" })
  const [problem, setProblem] = useState<string>()
  const target = `${point.device}/${point.id}`
  const ask = (value: number | boolean) => {
    setProblem(undefined)
    setStep({ _tag: "confirm", value })
  }
  const send = (value: number | boolean) => {
    setStep({ _tag: "sending", value })
    if (edit?.auth === "token") storeToken(token)
    void Effect.runPromise(testWrite(point.device, point.id, value)).then((outcome) =>
      setStep({ _tag: "done", outcome })
    )
  }
  const inputId = `write-${point.device}-${point.id}`
  const result =
    step._tag !== "done"
      ? undefined
      : step.outcome._tag === "ok"
        ? writeResultText(step.outcome.value, point.unit)
        : {
            ok: false,
            text: step.outcome._tag === "busy" ? `Try again in a moment: ${step.outcome.message}` : step.outcome.message
          }
  return (
    <section className="flex flex-col gap-2" data-keeps-point="">
      <h3 className="text-sm font-medium">Send a value</h3>
      <p className="text-xs text-muted-foreground">
        Writes to the device once, through the command guard
        {point.limits === undefined ? "" : `, within ${point.limits.min} to ${point.limits.max}`}, and is logged like a
        command on <span className="font-mono break-all">{point.topic}/$set</span>.
      </p>
      {edit !== undefined && !edit.enabled ? (
        <p className="text-sm break-words text-muted-foreground">
          Not from this page as it is opened: {edit.reason ?? "editing is off"}
          {edit.fix === undefined ? "" : ` ${edit.fix}`}
        </p>
      ) : step._tag === "confirm" || step._tag === "sending" ? (
        <div className="grid gap-2 rounded-md border p-3" role="alertdialog" aria-label="Confirm the write">
          <p className="text-sm break-words">
            Write <strong>{valueText(step.value, point.unit)}</strong> to <span className="font-mono">{target}</span> (
            {point.source})? The device applies it at once.
          </p>
          {edit?.auth === "token" ? (
            <div className="grid gap-1.5">
              <label className="text-sm font-medium" htmlFor={`${inputId}-token`}>
                Edit token
              </label>
              <Input
                id={`${inputId}-token`}
                type="password"
                value={token}
                autoComplete="off"
                onChange={(event) => setToken(event.target.value)}
                disabled={step._tag === "sending"}
              />
              <p className="text-xs text-muted-foreground">
                The value of OT_GATEWAY_EDIT_TOKEN: this page is open from another machine.
              </p>
            </div>
          ) : null}
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              autoFocus
              onClick={() => send(step.value)}
              disabled={step._tag === "sending" || (edit?.auth === "token" && token.trim() === "")}
            >
              {step._tag === "sending" ? "Writing…" : "Write it"}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => setStep({ _tag: "ask" })}
              disabled={step._tag === "sending"}
            >
              Cancel
            </Button>
          </div>
        </div>
      ) : kind === "binary" ? (
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="outline" onClick={() => ask(true)}>
            Send on…
          </Button>
          <Button size="sm" variant="outline" onClick={() => ask(false)}>
            Send off…
          </Button>
        </div>
      ) : (
        <form
          className="flex flex-wrap items-start gap-2"
          onSubmit={(event) => {
            event.preventDefault()
            const typed = typedValue(text, kind, point.limits)
            if ("error" in typed) setProblem(typed.error)
            else ask(typed.value)
          }}
        >
          <div className="grid min-w-0 flex-1 gap-1">
            <label className="sr-only" htmlFor={inputId}>
              {kind === "multi-state" ? "State" : "Value"}
              {point.unit === undefined ? "" : ` in ${unitLabel(point.unit)}`}
            </label>
            <Input
              id={inputId}
              inputMode="decimal"
              value={text}
              placeholder={
                point.limits === undefined
                  ? "Value"
                  : `${point.limits.min} to ${point.limits.max}${point.unit === undefined ? "" : ` ${unitLabel(point.unit)}`}`
              }
              autoComplete="off"
              onChange={(event) => {
                setText(event.target.value)
                setProblem(undefined)
              }}
              aria-invalid={problem !== undefined}
              aria-describedby={problem === undefined ? undefined : `${inputId}-problem`}
            />
            {problem === undefined ? null : (
              <p id={`${inputId}-problem`} className="text-xs text-destructive" role="alert">
                {problem}
              </p>
            )}
          </div>
          <Button type="submit" size="sm" variant="outline">
            Send…
          </Button>
        </form>
      )}
      {result === undefined ? null : (
        <p
          className={`text-sm break-words ${result.ok ? "text-success" : "text-destructive"}`}
          role={result.ok ? "status" : "alert"}
        >
          {result.text}
        </p>
      )}
    </section>
  )
}
