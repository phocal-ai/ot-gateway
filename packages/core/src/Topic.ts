/**
 * Topic convention (MQTT contract 2.0): `{prefix}/{device}/{point}`.
 *
 * The prefix is the config's `topicPrefix`, a template that may use `{site}` and `{building}`; the default
 * `v1/{site}/{building}` gives `v1/demo-site/building-a/…`. Everything from the device down has one fixed shape
 * whatever the prefix is, so a consumer can parse it, and every topic of a gateway (values, `$meta`, health, commands
 * and their results) sits under the one prefix, so one broker access rule (`{prefix}/#`) covers the whole gateway.
 *
 * - Values on `{prefix}/{device}/{point}`, metadata retained on `{prefix}/{device}/{point}/$meta`.
 * - Commands on `{prefix}/{device}/{point}/$set`, their results on `…/$set/result`.
 * - Gateway health on `{prefix}/$gateway/{id}/health`, retained, and the health message names the prefix.
 */
import { Schema } from "effect"
import type { Slug } from "./Point.ts"

/** The prefix template a config without `topicPrefix` gets: the layout's version, then site and building. */
export const defaultTopicPrefix = "v1/{site}/{building}"

/** At most this many levels: a client that knows no gateway's prefix finds them all with one filter per depth. */
export const maxTopicPrefixLevels = 8

/** Long enough for any sensible name, short enough that a topic stays far inside MQTT's 65,535 bytes. */
export const maxTopicPrefixLength = 256

const placeholder = /\{([^{}]*)\}/g

/**
 * Why `template` is not a valid prefix template, or undefined when it is. The rules keep every topic of the
 * contract parseable and safe to subscribe to: levels separated by `/`, none empty (so no leading or trailing `/`),
 * no MQTT wildcard (`+`, `#`), no level starting with `$` (reserved for the broker and for the contract's own
 * suffixes such as `$gateway` and `$meta`), and only the placeholders `{site}` and `{building}`.
 */
export const topicPrefixProblem = (template: string): string | undefined => {
  if (template === "") return "must not be empty: leave topicPrefix out for the default v1/{site}/{building}"
  if (template.length > maxTopicPrefixLength) return `must be at most ${maxTopicPrefixLength} characters`
  if (template.startsWith("/") || template.endsWith("/")) return "must not start or end with /"
  if (/[+#]/.test(template)) return "must not contain the MQTT wildcards + or #"
  // oxlint-disable-next-line no-control-regex -- control characters are what this looks for
  if (/[\u0000-\u001f\u007f]/.test(template)) return "must not contain control characters"
  const unknown = [...template.matchAll(placeholder)]
    .map((match) => match[0])
    .filter((name) => name !== "{site}" && name !== "{building}")
  if (unknown.length > 0) return `${unknown[0]} is not a placeholder: use {site} and {building}`
  if (/[{}]/.test(template.replace(placeholder, ""))) return "has a { or } that is not part of {site} or {building}"
  const levels = template.split("/")
  if (levels.some((level) => level === "")) return "must not have an empty level (//)"
  if (levels.some((level) => level.trim() !== level)) return "must not have whitespace around a level"
  if (levels.some((level) => level.startsWith("$"))) {
    return "must not have a level starting with $: those are reserved for the broker and the contract"
  }
  if (levels.length > maxTopicPrefixLevels) return `must have at most ${maxTopicPrefixLevels} levels`
  return undefined
}

/** A topic prefix template, checked by `topicPrefixProblem`. */
export const TopicPrefix = Schema.String.pipe(
  Schema.check(Schema.makeFilter((template: string) => topicPrefixProblem(template) ?? true))
)

/** The prefix a template gives for a site and building: `v1/{site}/{building}` → `v1/demo-site/building-a`. */
export const resolveTopicPrefix = (template: string, site: string, building: string): string =>
  template.replace(placeholder, (name) => (name === "{site}" ? site : name === "{building}" ? building : name))

/** What `topicPrefixOf` reads: a type that has no `topicPrefix` key at all is refused, so that a `Pick` of a config
 * that left it out cannot quietly give the default prefix for a gateway that has another. */
export interface TopicPrefixSource {
  readonly site: string
  readonly building: string
  readonly topicPrefix?: string | undefined
}

/** The prefix of a config's topics: its `topicPrefix` (or the default) with its site and building. */
export const topicPrefixOf = <C extends TopicPrefixSource>(
  config: C & ("topicPrefix" extends keyof C ? unknown : never)
): string => resolveTopicPrefix(config.topicPrefix ?? defaultTopicPrefix, config.site, config.building)

export interface TopicParts {
  /** The resolved prefix (`topicPrefixOf`), such as `v1/demo-site/building-a`. */
  readonly prefix: string
  readonly device: Slug
  readonly point: Slug
}

export const pointTopic = (parts: TopicParts): string => `${parts.prefix}/${parts.device}/${parts.point}`

export const metaTopic = (parts: TopicParts): string => `${pointTopic(parts)}/$meta`

/** Gateway health, published retained and used as the MQTT last will. */
export const healthTopic = (prefix: string, gatewayId: string): string => `${prefix}/$gateway/${gatewayId}/health`

/** Every topic of a gateway with this prefix: the one filter a broker's access rule or a subscriber needs. */
export const prefixFilter = (prefix: string): string => `${prefix}/#`

/** The levels of `topic` below `prefix`, or undefined when the topic is not under it. */
export const levelsUnder = (prefix: string, topic: string): ReadonlyArray<string> | undefined =>
  topic.startsWith(`${prefix}/`) ? topic.slice(prefix.length + 1).split("/") : undefined
