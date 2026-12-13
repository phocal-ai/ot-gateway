"use client"
/**
 * A test write in a point's panel, for a point that takes commands: type a value (or pick on or off), confirm it,
 * and the gateway sends it through its command guard, as a command on the point's `$set` topic goes: within the
 * limits, logged, listed among the device's commands. For commissioning, to see that a command arrives; a consumer
 * sends its commands over MQTT.
 */
import type { PointInfo } from "@ot-gateway/api"
import { Effect } from "effect"
import { useState } from "react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { testWrite, type Outcome } from "@/lib/setup-api"
import { unitLabel } from "@/lib/status"
import { typedValue, valueText, writeResultText } from "@/lib/write-test"
import type { WriteTest as WriteResult } from "@ot-gateway/api"

type Step =
  | { readonly _tag: "ask" }
  | { readonly _tag: "confirm"; readonly value: number | boolean }
  | { readonly _tag: "sending"; readonly value: number | boolean }
  | { readonly _tag: "done"; readonly outcome: Outcome<WriteResult> }

export const WriteTest = ({
  point,
  onOff
}: {
  readonly point: PointInfo
  /** The point reads true or false: it takes on or off, not a number. */
  readonly onOff: boolean
}) => {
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
    <section className="flex flex-col gap-2">
      <h3 className="text-sm font-medium">Send a value</h3>
      <p className="text-xs text-muted-foreground">
        Writes to the device once, through the command guard
        {point.limits === undefined ? "" : `, within ${point.limits.min} to ${point.limits.max}`}, and is logged like a
        command on <span className="font-mono break-all">{point.topic}/$set</span>.
      </p>
      {step._tag === "confirm" || step._tag === "sending" ? (
        <div className="grid gap-2 rounded-md border p-3" role="group" aria-label="Confirm the write">
          <p className="text-sm break-words">
            Write <strong>{valueText(step.value, point.unit)}</strong> to <span className="font-mono">{target}</span> (
            {point.source})? The device applies it at once.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" onClick={() => send(step.value)} disabled={step._tag === "sending"}>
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
      ) : onOff ? (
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
            const typed = typedValue(text, point.limits)
            if ("error" in typed) setProblem(typed.error)
            else ask(typed.value)
          }}
        >
          <div className="grid min-w-0 flex-1 gap-1">
            <label className="sr-only" htmlFor={inputId}>
              Value{point.unit === undefined ? "" : ` in ${unitLabel(point.unit)}`}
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
