/**
 * Whether the config's semantics use the vocabularies they name: every Brick class in Brick, every Haystack tag in
 * the Haystack defs, at the pinned versions (apps/gateway/src/vocabulary/, written by scripts/vocabulary.sh). A
 * misspelled class or an invented tag goes out on `$meta`, and the dashboards, agents and asset models that read it
 * trust it: a wrong tag is worse than none. `check` and `doctor` warn, never fail: the gateway reads and publishes
 * the same either way.
 *
 * Besides spelling, only what is cheap and certain: a Brick class of the wrong kind for its place (an equipment
 * class on a point, a point class on equipment, a location anywhere), more than one of Haystack's point kinds
 * (`sensor`, `sp`, `cmd`) on a point, and a Brick point kind (`*_Sensor`, `*_Setpoint`, `*_Command`) beside a
 * different Haystack one. No fuzzy check: what a point "probably" is stays the person's call.
 *
 * Point, device and equipment semantics are all checked. Each warning is one class or tag with every place in the
 * config that writes it, as `config get` paths, so a list with the same typo on forty rows is one warning.
 */
import type { GatewayConfig, Semantics } from "@ot-gateway/core"
import { Schema } from "effect"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { editDistance } from "./Suggest.ts"

export type SemanticsCode =
  | "unknown-brick-class"
  | "deprecated-brick-class"
  | "unknown-haystack-tag"
  | "semantics-disagree"

/** One fix that can be written with `config set`: the value for one path. */
export interface SemanticsFix {
  readonly path: string
  readonly value: string | ReadonlyArray<string>
}

export interface SemanticsWarning {
  readonly code: SemanticsCode
  /** The class or tag as written; for a disagreement, what disagrees (`Supply_Air_Temperature_Sensor + cmd`). */
  readonly value: string
  /** What is wrong, one line, without the places. */
  readonly message: string
  /** What to do, one sentence. */
  readonly hint: string
  /** The class or tag most likely meant, when one is close. */
  readonly didYouMean?: string
  /** Every place that writes it, as `config get` paths (`devices.ahu.points.sat.semantics.brick`). */
  readonly paths: ReadonlyArray<string>
  /** The `config set` of each place, when `didYouMean` is there. */
  readonly fixes: ReadonlyArray<SemanticsFix>
}

/** What carries the semantics: a point says what it is, a device or equipment what the equipment is. */
type Place = "point" | "equipment"

const words = (list: string) => list.split(" ").filter((name) => name !== "")

const digits = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"

/**
 * A front-coded list as its names (scripts/vocabulary.ts, `list`): each entry's first character says how many
 * characters it shares with the name before it, the rest is what follows them.
 */
export const frontDecoded = (list: string): ReadonlyArray<string> => {
  let previous = ""
  return words(list).map((entry) => {
    previous = previous.slice(0, Math.max(0, digits.indexOf(entry.charAt(0)))) + entry.slice(1)
    return previous
  })
}

/**
 * Where brick.json and haystack.json are (scripts/vocabulary.sh writes them): next to this file in a checkout, next
 * to the bundle (apps/gateway/src/main.mjs) in the npm package and the image, which carry them as data files. They
 * stay out of the bundle, so a gateway that never checks semantics never reads them.
 */
export const vocabularyFolder = fileURLToPath(new URL("./vocabulary/", import.meta.url))

const BrickFile = Schema.Struct({
  version: Schema.String,
  points: Schema.String,
  equipment: Schema.String,
  locations: Schema.String,
  collections: Schema.String,
  other: Schema.String,
  replaced: Schema.String
})
const HaystackFile = Schema.Struct({ version: Schema.String, tags: Schema.String, conjuncts: Schema.String })

const readJson = (file: string): unknown => JSON.parse(readFileSync(`${vocabularyFolder}${file}`, "utf8"))

/** The vocabularies as sets and lookups, built the first time a config's semantics are checked. */
const loadVocabulary = () => {
  const brickFile = Schema.decodeUnknownSync(BrickFile)(readJson("brick.json"))
  const haystackFile = Schema.decodeUnknownSync(HaystackFile)(readJson("haystack.json"))
  const brick = {
    point: new Set(frontDecoded(brickFile.points)),
    equipment: new Set(frontDecoded(brickFile.equipment)),
    location: new Set(frontDecoded(brickFile.locations)),
    collection: new Set(frontDecoded(brickFile.collections)),
    other: new Set(frontDecoded(brickFile.other))
  }
  const tags = new Set(frontDecoded(haystackFile.tags))
  const allBrick = [...brick.point, ...brick.equipment, ...brick.location, ...brick.collection]
  return {
    brickVersion: brickFile.version,
    haystackVersion: haystackFile.version,
    brick,
    brickReplacement: new Map(
      words(brickFile.replaced).flatMap((pair) => {
        const [from, to] = pair.split(">")
        return from === undefined || to === undefined ? [] : [[from, to] as const]
      })
    ),
    tags,
    conjuncts: new Set(frontDecoded(haystackFile.conjuncts)),
    bySquashed: new Map(allBrick.map((name) => [squashed(name), name] as const)),
    tagsByLower: new Map([...tags].map((tag) => [tag.toLowerCase(), tag] as const))
  }
}

let loaded: ReturnType<typeof loadVocabulary> | undefined

/**
 * The pinned vocabularies, read from their files once. A missing or broken file is a defect of the install (the
 * image and the package carry them; their smoke tests check a config with semantics), not of the config: callers
 * ask `vocabularyMissing` first, so `check` and `doctor` still say everything else.
 */
export const vocabulary = () => (loaded ??= loadVocabulary())

/** Why the vocabularies cannot be read, one line with what to do; undefined when they can. */
export const vocabularyMissing = (): string | undefined => {
  try {
    vocabulary()
    return undefined
  } catch {
    return `the Brick and Haystack vocabularies in ${vocabularyFolder} cannot be read: install ot-gateway again`
  }
}

/** The pinned versions, for `check` and `doctor` to name: `Brick 1.5.0, Haystack 4.0.0`. */
export const vocabularyVersions = () => {
  const { brickVersion, haystackVersion } = vocabulary()
  return { brickVersion, haystackVersion }
}

type BrickKind = "point" | "equipment" | "location" | "collection" | "other"

/** Which part of Brick a class is under, or undefined when it is not a Brick class. */
export const brickKind = (name: string): BrickKind | undefined => {
  const { brick } = vocabulary()
  return (["point", "equipment", "location", "collection", "other"] as const).find((kind) => brick[kind].has(name))
}

/** A class written for comparison: lower case, without `_`, spaces or `-`. */
const squashed = (name: string) => name.toLowerCase().replace(/[\s_-]+/g, "")

/** Short forms building lists use for the words of Brick class names. */
const abbreviations: Readonly<Record<string, string>> = {
  temp: "temperature",
  tmp: "temperature",
  sp: "setpoint",
  stpt: "setpoint",
  setpt: "setpoint",
  cmd: "command",
  sts: "status",
  stat: "status",
  press: "pressure",
  hum: "humidity",
  rh: "relative_humidity",
  sens: "sensor",
  ahu: "air_handling_unit",
  sa: "supply_air",
  ra: "return_air",
  oa: "outside_air",
  ma: "mixed_air",
  ea: "exhaust_air",
  da: "discharge_air"
}

/** The words of a class name, in lower case, as `_`, spaces and `-` split them. */
const wordSet = (name: string): ReadonlySet<string> =>
  new Set(
    name
      .toLowerCase()
      .split(/[\s_-]+/)
      .filter((word) => word !== "")
  )

/** Whether one set of words is the other with whole words added: neither the same nor a spelling apart. */
const wordsAddedOrDropped = (written: ReadonlySet<string>, candidate: ReadonlySet<string>) => {
  if (written.size === candidate.size) return false
  const [smaller, larger] = written.size < candidate.size ? [written, candidate] : [candidate, written]
  return [...smaller].every((word) => larger.has(word))
}

const expanded = (name: string) =>
  name
    .split(/[\s_-]+/)
    .map((word) => abbreviations[word.toLowerCase()] ?? word)
    .join("_")

/**
 * The Brick class most likely meant by `written`, preferring the kinds that fit the place: the same class written
 * in another case or with spaces, with its words abbreviated (`Supply_Air_Temp_Sensor`), or a few letters off.
 */
export const closestBrickClass = (written: string, place: Place): string | undefined => {
  const { brick, bySquashed } = vocabulary()
  const exact = bySquashed.get(squashed(written)) ?? bySquashed.get(squashed(expanded(written)))
  if (exact !== undefined) return exact
  const fitting = place === "point" ? [...brick.point] : [...brick.equipment, ...brick.collection]
  const target = squashed(expanded(written))
  // A class that is the written one with whole words more or fewer (Level_Sensor and CO_Level_Sensor) measures
  // something else, and guessing which is no spelling fix; a slip in a word (Suply, Temperatur) or a word run together
  // (Set_Point, SupplyAir) is.
  const writtenWords = wordSet(expanded(written))
  // A few letters per twenty: Suply_Air_Temperature_Sensor, not another sensor of the same air.
  const allowed = Math.max(2, Math.floor(target.length / 10))
  let best: { readonly name: string; readonly distance: number } | undefined
  for (const name of fitting) {
    if (wordsAddedOrDropped(writtenWords, wordSet(name))) continue
    const candidate = squashed(name)
    if (Math.abs(candidate.length - target.length) > allowed) continue
    const distance = editDistance(target, candidate)
    if (distance <= allowed && (best === undefined || distance < best.distance)) best = { name, distance }
  }
  return best?.name
}

/** The Haystack tag most likely meant: the same in another case, or one or two letters off. */
export const closestHaystackTag = (written: string): string | undefined => {
  const { tagsByLower } = vocabulary()
  const lower = written.toLowerCase()
  const exact = tagsByLower.get(lower)
  if (exact !== undefined) return exact
  if (lower.length < 4) return undefined
  let best: { readonly tag: string; readonly distance: number } | undefined
  for (const [candidate, tag] of tagsByLower) {
    const distance = editDistance(lower, candidate)
    if (distance <= 2 && (best === undefined || distance < best.distance)) best = { tag, distance }
  }
  return best?.tag
}

/** Haystack's point kinds: a point is one of them, and a Brick class ending in the matching word says the same. */
const pointKinds = [
  { tag: "sensor", brick: "_Sensor", word: "sensor" },
  { tag: "sp", brick: "_Setpoint", word: "setpoint" },
  { tag: "cmd", brick: "_Command", word: "command" }
] as const

/** One finding at one place, before the places of the same finding are put together. */
interface Found {
  readonly code: SemanticsCode
  readonly value: string
  readonly message: string
  readonly hint: string
  readonly didYouMean?: string
  readonly fix?: SemanticsFix
  /** The field it is about (`brick` when not given), for its path. */
  readonly field?: "brick" | "haystack"
}

const brickRef = () => `Brick ${vocabulary().brickVersion}`
const haystackRef = () => `the Haystack ${vocabulary().haystackVersion} defs`

const brickFindings = (written: string, place: Place, path: string): ReadonlyArray<Found> => {
  const kind = brickKind(written)
  if (kind === undefined) {
    const meant = closestBrickClass(written, place)
    return [
      {
        code: "unknown-brick-class",
        value: written,
        message: `Brick class ${written} is not in ${brickRef()}`,
        hint:
          meant === undefined
            ? `write a class from ${brickRef()} (https://brickschema.org/ontology), or leave brick out: a wrong class is worse than none`
            : `write ${meant}, the class of ${brickRef()} it most likely means`,
        ...(meant === undefined ? {} : { didYouMean: meant, fix: { path, value: meant } })
      }
    ]
  }
  const replacement = vocabulary().brickReplacement.get(written)
  const deprecated: ReadonlyArray<Found> =
    replacement === undefined
      ? []
      : [
          {
            code: "deprecated-brick-class",
            value: written,
            message: `Brick class ${written} is deprecated in ${brickRef()}, replaced by ${replacement}`,
            hint: `write ${replacement}: consumers on later Brick versions may no longer know ${written}`,
            didYouMean: replacement,
            fix: { path, value: replacement }
          }
        ]
  const wrongPlace = misplaced(written, kind, place)
  return wrongPlace === undefined ? deprecated : [...deprecated, wrongPlace]
}

/** A Brick class of the wrong kind for its place, as a disagreement; undefined when it fits. */
const misplaced = (written: string, kind: BrickKind, place: Place): Found | undefined => {
  if (kind === "location") {
    return {
      code: "semantics-disagree",
      value: written,
      message: `${written} is a Brick location: semantics say what a ${place === "point" ? "point" : "piece of equipment"} is, not where it is`,
      hint: "leave locations to the building model upstream, and give the class of what is measured or run here"
    }
  }
  if (place === "point" && (kind === "equipment" || kind === "collection")) {
    return {
      code: "semantics-disagree",
      value: written,
      message: `${written} is a Brick ${kind} class, not a point: a point says what it is (Supply_Air_Temperature_Sensor)`,
      hint: `say ${written} on the equipment the point belongs to (the device's or its equipment's semantics), and give the point a point class`
    }
  }
  if (place === "equipment" && kind === "point") {
    return {
      code: "semantics-disagree",
      value: written,
      message: `${written} is a Brick point class, not equipment: a device or equipment says what the machine is (AHU, Packaged_Heat_Pump)`,
      hint: `give ${written} to the point it describes, and the equipment an equipment class`
    }
  }
  return undefined
}

const haystackFindings = (
  written: ReadonlyArray<string>,
  place: Place,
  path: string,
  brickClass: string | undefined
): ReadonlyArray<Found> => {
  const { tags, conjuncts } = vocabulary()
  // One corrected list for every finding on this path: each fix alone, or all of them in any order, writes the same.
  const corrected = [
    ...new Set(
      written.flatMap((tag) =>
        tags.has(tag) ? [tag] : conjuncts.has(tag) ? tag.split("-") : [closestHaystackTag(tag) ?? tag]
      )
    )
  ]
  const unknown = written.flatMap((tag): ReadonlyArray<Found> => {
    if (tags.has(tag)) return []
    if (conjuncts.has(tag)) {
      const parts = tag.split("-")
      return [
        {
          code: "unknown-haystack-tag",
          value: tag,
          message: `${tag} is a Haystack conjunct, not a tag`,
          hint: `write its tags one by one: ${parts.join(", ")}`,
          fix: { path, value: corrected }
        }
      ]
    }
    const meant = closestHaystackTag(tag)
    return [
      {
        code: "unknown-haystack-tag",
        value: tag,
        message: `Haystack tag ${tag} is not in ${haystackRef()}`,
        hint:
          meant === undefined
            ? `write tags from ${haystackRef()} (https://project-haystack.org/doc/docHaystack/Tags), or leave the tag out: an invented tag is worse than none`
            : `write ${meant}, the tag of ${haystackRef()} it most likely means`,
        ...(meant === undefined
          ? {}
          : {
              didYouMean: meant,
              fix: { path, value: corrected }
            })
      }
    ]
  })
  const kinds = pointKinds.filter((kind) => written.includes(kind.tag)).map((kind) => kind.tag)
  const disagreements: Array<Found> = []
  if (place === "point") {
    if (kinds.length > 1) {
      disagreements.push({
        code: "semantics-disagree",
        value: kinds.join(" + "),
        message: `Haystack tags ${kinds.join(" and ")} together: a point is one of sensor, sp and cmd`,
        hint: "keep the one that says what the point is: sensor (measured), sp (a setpoint) or cmd (a command)"
      })
    }
    if (written.includes("equip")) {
      disagreements.push({
        code: "semantics-disagree",
        value: "equip",
        message: "Haystack tag equip on a point: equip marks equipment",
        hint: "put equip in the semantics of the device or its equipment, and tag the point point"
      })
    }
    // Only a class Brick has: an unknown one is warned about already, and says nothing certain.
    const known = brickClass !== undefined && brickKind(brickClass) === "point" ? brickClass : undefined
    const brickPointKind = pointKinds.find((kind) => known?.endsWith(kind.brick) === true)
    const other = pointKinds.find((kind) => kinds.includes(kind.tag) && kind.tag !== brickPointKind?.tag)
    if (known !== undefined && brickPointKind !== undefined && other !== undefined) {
      disagreements.push({
        code: "semantics-disagree",
        value: `${known} + ${other.tag}`,
        message: `Brick ${known} is a ${brickPointKind.word}, but Haystack ${other.tag} says ${other.word}`,
        hint: `make the two say the same: Haystack ${brickPointKind.tag} with this class, or a Brick ${other.word} class with ${other.tag}`
      })
    }
  } else {
    const pointTags = ["point", ...kinds].filter((tag) => written.includes(tag))
    if (pointTags.length > 0) {
      disagreements.push({
        code: "semantics-disagree",
        value: pointTags.join(" + "),
        message: `Haystack tag${pointTags.length === 1 ? "" : "s"} ${pointTags.join(", ")} on equipment: ${pointTags.length === 1 ? "it marks" : "they mark"} points`,
        hint: "tag the equipment equip with what it is (ahu, heatPump), and its points with sensor, sp or cmd"
      })
    }
  }
  return [...unknown, ...disagreements].map((each) => ({ ...each, field: "haystack" as const }))
}

const semanticsFindings = (
  semantics: Semantics | undefined,
  place: Place,
  path: string
): ReadonlyArray<Found & { readonly path: string }> => {
  if (semantics === undefined) return []
  const found = [
    ...(semantics.brick === undefined ? [] : brickFindings(semantics.brick, place, `${path}.brick`)),
    ...(semantics.haystack === undefined
      ? []
      : haystackFindings(semantics.haystack, place, `${path}.haystack`, semantics.brick))
  ]
  return found.map((each) => ({ ...each, path: each.fix?.path ?? `${path}.${each.field ?? "brick"}` }))
}

/** What the config's semantics say that the vocabularies do not, one warning per class or tag, in config order. */
export const semanticsWarnings = (config: Pick<GatewayConfig, "devices">): ReadonlyArray<SemanticsWarning> => {
  if (vocabularyMissing() !== undefined) return []
  const found = config.devices.flatMap((device) => [
    ...semanticsFindings(device.semantics, "equipment", `devices.${device.id}.semantics`),
    ...(device.equipment ?? []).flatMap((piece) =>
      semanticsFindings(piece.semantics, "equipment", `devices.${device.id}.equipment.${piece.id}.semantics`)
    ),
    ...device.points.flatMap((point) =>
      semanticsFindings(point.semantics, "point", `devices.${device.id}.points.${point.id}.semantics`)
    )
  ])
  const grouped = new Map<string, { first: Found; paths: Array<string>; fixes: Array<SemanticsFix> }>()
  for (const each of found) {
    const key = `${each.code}\u0000${each.message}`
    const group = grouped.get(key) ?? { first: each, paths: [], fixes: [] }
    grouped.set(key, group)
    if (!group.paths.includes(each.path)) group.paths.push(each.path)
    if (each.fix !== undefined) group.fixes.push(each.fix)
  }
  return [...grouped.values()].map(({ first, paths, fixes }) => ({
    code: first.code,
    value: first.value,
    message: first.message,
    hint: first.hint,
    ...(first.didYouMean === undefined ? {} : { didYouMean: first.didYouMean }),
    paths,
    fixes
  }))
}

/** How many semantics the config has at all: points, devices and equipment with a class or tags. */
export const taggedCount = (config: Pick<GatewayConfig, "devices">) =>
  config.devices.reduce(
    (sum, device) =>
      sum +
      (device.semantics === undefined ? 0 : 1) +
      (device.equipment ?? []).filter((piece) => piece.semantics !== undefined).length +
      device.points.filter(
        (point) => point.semantics?.brick !== undefined || (point.semantics?.haystack ?? []).length > 0
      ).length,
    0
  )

/** A warning's places in a line: the first two paths, and how many more. */
export const placesText = (paths: ReadonlyArray<string>) =>
  paths.length <= 2 ? paths.join(", ") : `${paths.slice(0, 2).join(", ")} and ${paths.length - 2} more`

/** A warning in one line, for `check` and `doctor`: what is wrong, where, and what was meant. */
export const warningLine = (warning: SemanticsWarning) =>
  `${warning.message}${warning.didYouMean === undefined ? "" : `; did you mean ${warning.didYouMean}?`} (${placesText(warning.paths)})`

/** Haystack's short tags whose word does not start with them (`temp` is found from `temperature` already). */
const tagShortForms: Readonly<Record<string, string>> = {
  setpoint: "sp",
  command: "cmd",
  electrical: "elec"
}

/** What `points vocabulary` finds: the pinned versions, the Brick classes and the Haystack tags that fit the words. */
export interface VocabularyFound {
  readonly brickVersion: string
  readonly haystackVersion: string
  readonly points: ReadonlyArray<string>
  readonly equipment: ReadonlyArray<string>
  readonly tags: ReadonlyArray<string>
  /** True when a list stopped at `limit`: more words narrow it. */
  readonly more: boolean
}

/**
 * The Brick point and equipment classes whose name holds every word (`hot water temp`:
 * `Domestic_Hot_Water_Temperature_Sensor` and the rest), and the Haystack tags that hold one or are its short form (`temp`, `sp`, `cmd`, `elec`), at most `limit` of
 * each, shortest first, deprecated classes left out. With no words, none: the vocabularies have thousands. For an agent that tags points and must
 * keep to classes and tags that exist.
 */
export const findInVocabulary = (search: ReadonlyArray<string>, limit = 40): VocabularyFound => {
  const { brick, tags, brickVersion, haystackVersion, brickReplacement } = vocabulary()
  const wanted = search.flatMap((word) => word.toLowerCase().split(/[\s_-]+/)).filter((word) => word !== "")
  let more = false
  const pick = (names: Iterable<string>, fits: (name: string) => boolean) => {
    if (wanted.length === 0) return []
    const all = [...names]
      .filter(fits)
      .toSorted((left, right) => left.length - right.length || left.localeCompare(right))
    if (all.length > limit) more = true
    return all.slice(0, limit)
  }
  // A deprecated class is left out: check would name its replacement.
  const holdsAll = (name: string) =>
    !brickReplacement.has(name) && wanted.every((word) => name.toLowerCase().includes(word))
  return {
    brickVersion,
    haystackVersion,
    points: pick(brick.point, holdsAll),
    equipment: pick(brick.equipment, holdsAll),
    tags: pick(tags, (tag) => {
      const lower = tag.toLowerCase()
      return wanted.some(
        (word) => lower.includes(word) || (lower.length >= 3 && word.startsWith(lower)) || tagShortForms[word] === lower
      )
    }),
    more
  }
}
