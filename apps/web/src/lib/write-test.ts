/**
 * The point panel's test write (components/write-test.tsx): what a typed value is for the point, and how the
 * gateway's answer reads. The gateway's command guard decides; the checks here only spare a request.
 */
import type { WriteTest } from "@ot-gateway/api"
import { formatValue, unitLabel } from "./status"

export interface Limits {
  readonly min: number
  readonly max: number
}

/** The number typed, or why it cannot be sent: not a number, or outside the point's limits. */
export const typedValue = (
  text: string,
  limits: Limits | undefined
): { readonly value: number } | { readonly error: string } => {
  const trimmed = text.trim().replace(",", ".")
  if (trimmed === "") return { error: "Enter a value." }
  const value = Number(trimmed)
  if (!Number.isFinite(value)) return { error: "Enter a number." }
  if (limits !== undefined && (value < limits.min || value > limits.max)) {
    return { error: `Outside this point's limits: ${limits.min} to ${limits.max}.` }
  }
  return { value }
}

/** The value to write with its unit, exactly as it goes out (never rounded): `21.5 °C`, `on`. */
export const valueText = (value: number | boolean | null, unit: string | undefined) =>
  typeof value === "number"
    ? `${value}${unit === undefined ? "" : ` ${unitLabel(unit)}`}`
    : formatValue(value ?? undefined)

/** What became of a test write, in a sentence, and whether it is good news. */
export const writeResultText = (
  result: WriteTest,
  unit: string | undefined
): { readonly ok: boolean; readonly text: string } => {
  if (result.status === "written") {
    return {
      ok: true,
      text: `Written: ${valueText(result.value ?? null, unit)}. The device took it; the next read shows what it holds now.`
    }
  }
  const why = `${result.reason ?? result.status}${result.message === undefined ? "" : `: ${result.message}`}`
  return result.written === "unknown"
    ? { ok: false, text: `No answer (${why}). The device may have applied it: check the value it reads next.` }
    : { ok: false, text: `Not written (${why}). Nothing changed on the device.` }
}
