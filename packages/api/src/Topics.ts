/**
 * The MQTT contract's topic rules: which message a topic carries. Here, in the Apache-licensed API package, so a
 * client of the API or of the broker can read topics without the core; the core imports them from here
 * (`@ot-gateway/core/Contract` re-exports them). docs/mqtt-contract.md has the topic table.
 */

/** The messages of the contract, by name. */
export type ContractMessage = "value" | "meta" | "health" | "command" | "command-result"

/** Which message the levels after the prefix carry: `device/point`, `device/point/$meta`, `$gateway/id/health`, … */
const messageOfLevels = (levels: ReadonlyArray<string>): ContractMessage | undefined => {
  const [first = "", second = "", third, fourth] = levels
  if (first === "" || second === "") return undefined
  if (first === "$gateway") return levels.length === 3 && third === "health" ? "health" : undefined
  if (first.startsWith("$") || second.startsWith("$")) return undefined
  if (levels.length === 2) return "value"
  if (levels.length === 3 && third === "$meta") return "meta"
  if (levels.length === 3 && third === "$set") return "command"
  if (levels.length === 4 && third === "$set" && fourth === "result") return "command-result"
  return undefined
}

/**
 * Which contract message a topic carries, or undefined for a topic outside the contract (the broker check's
 * `$gateway/<id>/check/…`, anything another client publishes). With the gateway's `prefix`, only a topic under it
 * counts. Without one, the topic is read from its end, as a client that does not know the prefix would: no prefix
 * level starts with `$`, so the contract's suffixes cannot be mistaken for it, but a topic of another application
 * with at least three levels reads as a value.
 */
export const contractMessageOf = (topic: string, prefix?: string): ContractMessage | undefined => {
  if (prefix !== undefined) {
    return topic.startsWith(`${prefix}/`) ? messageOfLevels(topic.slice(prefix.length + 1).split("/")) : undefined
  }
  const levels = topic.split("/")
  // The shortest tail first: `x/$gateway/id/health` is health, not a value under `x/$gateway`.
  for (const tail of [2, 3, 4]) {
    if (levels.length <= tail) break
    const message = messageOfLevels(levels.slice(-tail))
    const head = levels.slice(0, -tail)
    if (message !== undefined && head.every((level) => level !== "" && !level.startsWith("$"))) return message
  }
  return undefined
}
