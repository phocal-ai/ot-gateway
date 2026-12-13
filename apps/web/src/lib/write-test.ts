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

export type WriteKind = "binary" | "multi-state" | "number"

/**
 * The number typed, or why it cannot be sent: not a plain decimal (no exponent, no comma, nothing that could be read
 * as another number than was meant), not a state (a whole number from 1) for a multi-state point, or outside the
 * point's limits.
 */
export const typedValue = (
  text: string,
  kind: WriteKind,
  limits: Limits | undefined
): { readonly value: number } | { readonly error: string } => {
  const trimmed = text.trim()
  if (trimmed === "") return { error: "Enter a value." }
  if (!/^-?\d+(\.\d+)?$/.test(trimmed)) return { error: "Enter a number, with a point for decimals." }
  const value = Number(trimmed)
  if (kind === "multi-state" && (!Number.isInteger(value) || value < 1)) {
    return { error: "Enter a whole number from 1: the state." }
  }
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
  const silent = result.reason === "timeout" || result.reason === "no-result"
  return result.written === "unknown"
    ? {
        ok: false,
        text: `${silent ? "No answer" : "The write failed"} (${why}). The device may have applied it: check the value it reads next.`
      }
    : { ok: false, text: `Not written (${why}). Nothing changed on the device.` }
}
