/**
 * Numbers on the page, in one convention whatever the browser's locale: the page is in English, so `en-US`
 * (1,500.25: comma groups, dot decimals), as `settings.ts` already writes. The browser's own locale would mix
 * `1.500` and `1.50` in one column in a German browser.
 */
const grouped = new Intl.NumberFormat("en-US", { maximumFractionDigits: 3 })
const fixed = new Map<number, Intl.NumberFormat>()

/**
 * `value` with thousands grouped: up to three decimals by default (1,234.5; 42), or exactly `decimals` of them when
 * given (1.50).
 */
export const formatNumber = (value: number, decimals?: number) => {
  if (decimals === undefined) return grouped.format(value)
  let format = fixed.get(decimals)
  if (format === undefined) {
    format = new Intl.NumberFormat("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals })
    fixed.set(decimals, format)
  }
  return format.format(value)
}

/**
 * A topic in pieces that each end after a `/` ("…/", "meter/", "power/", "$set"), for a line break after a slash
 * rather than in the middle of a name on a narrow screen.
 */
export const topicParts = (topic: string): ReadonlyArray<string> => topic.split(/(?<=\/)/)

/**
 * `text` in two parts for a cell that cuts in the middle: `head` gives way first (cut with an ellipsis), `tail`, its
 * last `keep` characters, stays, as that is where ids that share a start differ ("vav-box-floor-12").
 */
export const middleParts = (text: string, keep = 8): { readonly head: string; readonly tail: string } =>
  text.length <= keep * 2 ? { head: text, tail: "" } : { head: text.slice(0, -keep), tail: text.slice(-keep) }
