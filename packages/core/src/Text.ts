/** Text from outside the gateway, as it may go into a message a person reads. */

/**
 * Text a peer chose (a reason phrase, a close reason, a broker's reason string, a hub's error details) as it may go
 * into a message a person reads in a terminal, a log or doctor's report: every control and format character (C0, C1,
 * escape sequences, bidi overrides) and line or paragraph separator becomes `?`, and it is cut to `max` characters
 * (code points, so no surrogate pair is split).
 */
export const peerText = (text: string, max = 120): string => {
  const shown = Array.from(text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "?"))
  return shown.length > max ? `${shown.slice(0, max).join("")}…` : shown.join("")
}

/** One JSON token: white space, a string, a number or word, or a mark (RFC 8259, 2 and 7). */
const token =
  // oxlint-disable-next-line no-control-regex
  /[ \t\r\n]+|"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9A-Fa-f]{4}))*"|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null|[{}[\],:]/y

/** A string as far as it is one. */
// oxlint-disable-next-line no-control-regex
const stringStart = /"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9A-Fa-f]{4}))*/y

/**
 * Where `text` stops being JSON, as an index into it; its length when it ends too early, undefined when it is JSON.
 * `JSON.parse` says it only sometimes, and quotes the text around the place instead.
 */
export const jsonErrorAt = (text: string): number | undefined => {
  /** The brackets still open, and what may come next. */
  const open: Array<"{" | "["> = []
  let next: "value" | "value or ]" | "key" | "key or }" | ":" | ", or end" = "value"
  let at = 0
  const closed = () => {
    open.pop()
    next = ", or end"
  }
  while (at < text.length) {
    token.lastIndex = at
    const found = token.exec(text)?.[0]
    if (found === undefined || found === "") {
      // In a string, where it goes wrong and not where it starts.
      stringStart.lastIndex = at
      return at + (stringStart.exec(text)?.[0].length ?? 0)
    }
    const first = found.charAt(0)
    if (!" \t\r\n".includes(first)) {
      const within = open.at(-1)
      if (next === ":") {
        if (first !== ":") return at
        next = "value"
      } else if (next === ", or end") {
        if (first === "," && within !== undefined) next = within === "{" ? "key" : "value"
        else if ((first === "}" && within === "{") || (first === "]" && within === "[")) closed()
        else return at
      } else if (next === "key" || next === "key or }") {
        if (first === '"') next = ":"
        else if (first === "}" && next === "key or }") closed()
        else return at
      } else if (first === "]" && next === "value or ]") closed()
      else if (first === "{" || first === "[") {
        open.push(first)
        next = first === "{" ? "key or }" : "value or ]"
      } else if ("}],:".includes(first)) return at
      else next = ", or end"
    }
    at += found.length
  }
  return open.length === 0 && next === ", or end" ? undefined : text.length
}

/**
 * Why `text` is not JSON: where, never what is there. The file may hold a password, or be another file than was meant,
 * and the message goes to logs, agents and reports.
 */
export const jsonErrorMessage = (text: string) => {
  const at = jsonErrorAt(text)
  if (at === undefined) return "invalid JSON"
  const before = text.slice(0, at).split("\n")
  const place = `line ${before.length} column ${(before.at(-1)?.length ?? 0) + 1}`
  return text.slice(at).trim() === ""
    ? `invalid JSON: it ends too early (${place})`
    : `invalid JSON: something is wrong at, or right before, ${place}`
}
