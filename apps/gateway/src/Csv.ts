/** Writing CSV (RFC 4180) that PointsList.ts's `parseDelimited` reads back as it was written. */

/**
 * Whether a spreadsheet would read `text` as a formula: it starts with `=`, `+`, `-` or `@` (after spaces), or a
 * tab or carriage return, and is not a plain number (`-5`, `+3.2` stay numbers). OWASP, CSV injection.
 */
const isFormula = (text: string) =>
  /^\s*[=+\-@]|^[\t\r]/.test(text) && !(text.trim() !== "" && Number.isFinite(Number(text)))

/**
 * A separator inside a field with a formula start after it. A spreadsheet that splits on another separator than the
 * file was written with (a semicolon in many locales) ignores the quotes there and starts a cell in the middle of a
 * field. `'*` is what guards it already.
 */
const INNER_FORMULA = /([;,\t\r\n]\s*)('*)(?=[=+\-@])/g
const INNER_GUARDED = /([;,\t\r\n]\s*)'('*)(?=[=+\-@])/g

/** Whether `field` reads as guarded: one or more `'`, then a formula. */
const isGuarded = (field: string) => {
  const rest = field.replace(/^'+/, "")
  return rest !== field && isFormula(rest)
}

/** A field as written, without the `'` `csvField` put before a formula (or before a field that looked guarded). */
export const withoutFormulaGuard = (field: string) => {
  // The guards inside first: one after a leading line break hides the formula the guard at the start is for.
  const text = field.replace(INNER_GUARDED, "$1$2")
  return isGuarded(text) ? text.slice(1) : text
}

/** One row as a line, without its line break: `separator` between the fields (a comma unless given). */
export const csvLine = (fields: ReadonlyArray<string | number>, separator = ",") => fields.map(csvField).join(separator)

/** Rows as CSV text, comma-separated, one line each. */
export const toCsv = (rows: ReadonlyArray<ReadonlyArray<string | number>>) =>
  `${rows.map((fields) => csvLine(fields)).join("\n")}\n`

/**
 * A CSV field: a formula gets a leading `'` (names a device or the broker sent end up in lists people open in a
 * spreadsheet; `parseDelimited` takes the `'` off again), and it is quoted when it holds a separator, a quote or a
 * line break.
 */
const csvField = (value: string | number) => {
  // A field that looks guarded already gets a guard too, so the reader's taking one off gives it back as it was.
  const inner = typeof value === "string" ? value.replace(INNER_FORMULA, "$1'$2") : String(value)
  const text = typeof value === "string" && (isFormula(value) || isGuarded(value)) ? `'${inner}` : inner
  return /[",;\t\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text
}
