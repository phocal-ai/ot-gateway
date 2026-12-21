/**
 * Equipment proposed from the object names of one device: a controller that runs two air handlers names its
 * objects `AHU1.SAT`, `AHU1.RAT`, `AHU2.SAT`, …, and the part before the last `.`, `:` or `/` is the equipment
 * (`ahu1`, `ahu2`). `discover` and EDE translation show it as a suggestion, never apply it on their own: grouping
 * is a judgement, and a wrong group is worse than none. `points from-ede --equipment` writes it as the list's
 * `equip` column, for the person to read before `import`.
 *
 * Only a name with one of those separators has a prefix (`_` and `-` split the words of one name too often), and
 * only two prefixes or more make a suggestion: one prefix on every object is the device's own name.
 */
import { slugify } from "./Slug.ts"

export interface SuggestedEquipment {
  readonly id: string
  /** The prefix as the object names write it. */
  readonly name: string
  /** The points, by name as written. */
  readonly points: ReadonlyArray<string>
}

export interface EquipmentSuggestion {
  readonly device: string
  readonly equipment: ReadonlyArray<SuggestedEquipment>
  /** Points whose names have no prefix, which a device with equipment must still put in one. */
  readonly ungrouped: ReadonlyArray<string>
}

/** The equipment prefix of an object name, or undefined when it has none. */
export const equipmentPrefix = (name: string): string | undefined => {
  const at = Math.max(name.lastIndexOf("."), name.lastIndexOf(":"), name.lastIndexOf("/"))
  if (at <= 0 || at === name.length - 1) return undefined
  const prefix = name.slice(0, at).trim()
  return slugify(prefix) === "" ? undefined : prefix
}

/** The equipment the point names of one device suggest, or undefined when they suggest none. */
export const suggestEquipment = (
  device: string,
  pointNames: ReadonlyArray<string>
): EquipmentSuggestion | undefined => {
  const groups = new Map<string, { name: string; points: Array<string> }>()
  const ungrouped: Array<string> = []
  for (const point of pointNames) {
    const prefix = equipmentPrefix(point)
    if (prefix === undefined) {
      ungrouped.push(point)
      continue
    }
    const id = slugify(prefix)
    const group = groups.get(id) ?? { name: prefix, points: [] }
    groups.set(id, group)
    group.points.push(point)
  }
  if (groups.size < 2) return undefined
  return {
    device,
    equipment: [...groups].map(([id, group]) => ({ id, name: group.name, points: group.points })),
    ungrouped
  }
}

/** A suggestion in one line: `ahu-ctrl: the object names suggest equipment ahu1 (4 points), ahu2 (3 points)`. */
export const describeSuggestion = (suggestion: EquipmentSuggestion) => {
  const pieces = suggestion.equipment
    .map((piece) => `${piece.id} (${piece.points.length} point${piece.points.length === 1 ? "" : "s"})`)
    .join(", ")
  const rest =
    suggestion.ungrouped.length === 0
      ? ""
      : `; ${suggestion.ungrouped.length} point${suggestion.ungrouped.length === 1 ? " has" : "s have"} no prefix`
  return `${suggestion.device}: the object names suggest equipment ${pieces}${rest}`
}
