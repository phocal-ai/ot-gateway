/**
 * A site's mapping file joined to what discovery found: the mapping names each point by its BACnet object name and
 * gives the site's key for it (an AKS code) and a description, but not where it is (device, object type and
 * instance); `discover --points-list` wrote those. Matched by object name, the result is a points list whose point is
 * the site's key and whose description is the mapping's, for import to tag and save.
 *
 * Mapping files come in many layouts: the columns are found by their header (German or English), on whichever of
 * the first rows has them, with any separator.
 */
import { toCsv } from "./Csv.ts"
import { parseDelimited } from "./PointsList.ts"
import { closestMatch } from "./Suggest.ts"

/** The words a mapping's header uses for each column, compared without case, spaces and punctuation. */
const headerWords = {
  object: [
    "bacnetobjectname",
    "bacnetobjektname",
    "objectname",
    "objektname",
    "bacnetname",
    "objektbezeichnung",
    "bacnetobjekt",
    "objekt",
    "object"
  ],
  key: [
    "aks",
    "akskey",
    "aksschluessel",
    "akscode",
    "anlagenkennzeichen",
    "anlagenkennzeichnung",
    "kennzeichen",
    "bmk",
    "key",
    "datenpunktschluessel",
    "datenpunktkey"
  ],
  description: [
    "beschreibung",
    "description",
    "bezeichnung",
    "klartext",
    "langtext",
    "text",
    "kommentar",
    "datenpunktbeschreibung"
  ],
  unit: ["einheit", "unit", "units"],
  equip: ["equipment", "equip", "anlage", "teilanlage", "aggregat", "baugruppe"]
} as const

type MappingColumn = keyof typeof headerWords

const mappingColumns: ReadonlyArray<MappingColumn> = ["object", "key", "description", "unit", "equip"]

const plainHeader = (text: string) =>
  text
    .toLowerCase()
    .replaceAll("ä", "ae")
    .replaceAll("ö", "oe")
    .replaceAll("ü", "ue")
    .replaceAll("ß", "ss")
    .replace(/[^a-z0-9]/g, "")

/** A column's index for each of `headerWords` in `header`: the first word that fits wins, an exact one before a part. */
const columnsOf = (header: ReadonlyArray<string>): Partial<Record<MappingColumn, number>> => {
  const plain = header.map(plainHeader)
  const found: Partial<Record<MappingColumn, number>> = {}
  const taken = new Set<number>()
  for (const column of mappingColumns) {
    for (const word of headerWords[column]) {
      const exact = plain.findIndex((each, index) => each === word && !taken.has(index))
      const within = exact === -1 ? plain.findIndex((each, index) => each.includes(word) && !taken.has(index)) : exact
      if (within !== -1) {
        found[column] = within
        taken.add(within)
        break
      }
    }
  }
  return found
}

/** An object name as it is compared: without case and surrounding spaces. */
const objectKey = (name: string) => name.trim().toLowerCase()

export interface MappingRow {
  readonly object: string
  readonly key?: string
  readonly description?: string
  readonly unit?: string
  /** The equipment the point belongs to (`Warmwasserspeicher`), as the mapping names it. */
  readonly equip?: string
}

export type MappingRead =
  | { readonly ok: true; readonly rows: ReadonlyArray<MappingRow>; readonly columns: Readonly<Record<string, string>> }
  | { readonly ok: false; readonly message: string }

/** The rows of a mapping file, from the first of its first ten rows that has an object name column. */
export const readMapping = (text: string): MappingRead => {
  const records = parseDelimited(text.replace(/^\uFEFF/, ""))
  const start = records.slice(0, 10).findIndex((record) => columnsOf(record).object !== undefined)
  if (start === -1) {
    return {
      ok: false,
      message:
        "no column for the BACnet object name: name it object name, Objektname or BACnet-Name in the header row (the key column AKS, the description Beschreibung)"
    }
  }
  const header = records[start] ?? []
  const columns = columnsOf(header)
  const cell = (record: ReadonlyArray<string>, column: MappingColumn) => {
    const at = columns[column]
    const value = at === undefined ? undefined : record[at]?.trim()
    return value === undefined || value === "" ? undefined : value
  }
  const rows = records.slice(start + 1).flatMap((record): ReadonlyArray<MappingRow> => {
    const object = cell(record, "object")
    if (object === undefined) return []
    const key = cell(record, "key")
    const description = cell(record, "description")
    const unit = cell(record, "unit")
    const equip = cell(record, "equip")
    return [
      {
        object,
        ...(key === undefined ? {} : { key }),
        ...(description === undefined ? {} : { description }),
        ...(unit === undefined ? {} : { unit }),
        ...(equip === undefined ? {} : { equip })
      }
    ]
  })
  const named = Object.fromEntries(
    mappingColumns.flatMap((column) => {
      const at = columns[column]
      return at === undefined ? [] : [[column, header[at] ?? ""]]
    })
  )
  return { ok: true, rows, columns: named }
}

export interface PointsMatch {
  /** The points list: the found rows the mapping names, with its key as the point and its description. */
  readonly list: string
  readonly matched: number
  /** Object names of the mapping that discovery did not find, in the mapping's order, with the found name most like it. */
  readonly missing: ReadonlyArray<{ readonly object: string; readonly didYouMean?: string }>
  /** Object names of the mapping found on more than one device: left out, the device is the person's to say. */
  readonly ambiguous: ReadonlyArray<string>
  /** Objects discovery found that the mapping does not name, by name: left out. */
  readonly unmapped: ReadonlyArray<string>
  /** Which header of the mapping was read as which column. */
  readonly columns: Readonly<Record<string, string>>
}

export type MatchResult = ({ readonly ok: true } & PointsMatch) | { readonly ok: false; readonly message: string }

/**
 * The rows of `found` (a points list from `discover --points-list`) that `mapping` names by object name, each with
 * the mapping's key as its point (import makes the id from it and keeps the key as the name) and the mapping's
 * description; a mapping row without a key keeps the object name. A unit the object did not report comes from the
 * mapping. Rows the mapping does not name are left out.
 */
export const matchMapping = (found: string, mapping: string): MatchResult => {
  const read = readMapping(mapping)
  if (!read.ok) return read
  const records = parseDelimited(found.replace(/^\uFEFF/, ""))
  const header = records[0] ?? []
  const at = (column: string) => header.indexOf(column)
  const pointAt = at("point")
  if (pointAt === -1 || at("object_instance") === -1) {
    return {
      ok: false,
      message:
        "the found list has no point and object_instance columns: write it with ot-gateway discover --points-list found.csv"
    }
  }
  const byObject = new Map<string, Array<ReadonlyArray<string>>>()
  for (const record of records.slice(1)) {
    const key = objectKey(record[pointAt] ?? "")
    byObject.set(key, [...(byObject.get(key) ?? []), record])
  }
  // The mapping's equipment, when it names any, as the list's equip column (EquipmentSuggest.ts: the person's call).
  const withEquip = read.rows.some((row) => row.equip !== undefined) && !header.includes("equip")
  const columns = [
    ...header.slice(0, pointAt + 1),
    "name",
    "description",
    ...header.slice(pointAt + 1).filter((column) => column !== "name" && column !== "description"),
    ...(withEquip ? ["equip"] : [])
  ]
  const notFound: Array<string> = []
  const ambiguous: Array<string> = []
  const used = new Set<string>()
  const rows: Array<ReadonlyArray<string>> = []
  for (const row of read.rows) {
    const key = objectKey(row.object)
    if (used.has(key)) continue
    const candidates = byObject.get(key) ?? []
    if (candidates.length === 0) {
      notFound.push(row.object)
      continue
    }
    if (candidates.length > 1) {
      ambiguous.push(row.object)
      continue
    }
    used.add(key)
    const record = candidates[0] ?? []
    const value = (column: string) => {
      const index = header.indexOf(column)
      return index === -1 ? "" : (record[index] ?? "")
    }
    rows.push(
      columns.map((column) =>
        column === "point"
          ? (row.key ?? value("point"))
          : column === "name"
            ? ""
            : column === "description"
              ? (row.description ?? value("description"))
              : column === "unit"
                ? value("unit") === ""
                  ? (row.unit ?? "")
                  : value("unit")
                : column === "equip" && withEquip
                  ? (row.equip ?? "")
                  : value(column)
      )
    )
  }
  const unmapped = [...byObject.keys()].filter(
    (key) => !used.has(key) && !ambiguous.some((each) => objectKey(each) === key)
  )
  // A name not found is most likely one of the objects the mapping does not name, spelled otherwise.
  const unmappedNames = new Map(
    unmapped.flatMap((key) => (byObject.get(key) ?? []).map((record) => [key, record[pointAt] ?? ""] as const))
  )
  const missing = notFound.map((object) => {
    const meant = closestMatch(objectKey(object), unmappedNames.keys())
    const likely = meant === undefined ? undefined : unmappedNames.get(meant)
    return { object, ...(likely === undefined ? {} : { didYouMean: likely }) }
  })
  return {
    ok: true,
    list: toCsv([columns, ...rows]),
    matched: rows.length,
    missing,
    ambiguous,
    unmapped: unmapped.flatMap((key) => (byObject.get(key) ?? []).map((record) => record[pointAt] ?? "")),
    columns: read.columns
  }
}

/** At most ten of `names`, and how many more. */
const shortList = (names: ReadonlyArray<string>) =>
  `${names.slice(0, 10).join(", ")}${names.length > 10 ? ` and ${names.length - 10} more` : ""}`

/** What a match did, in a few lines for stderr. */
export const describeMatch = (match: PointsMatch, source: string): ReadonlyArray<string> => [
  `${source}: read ${Object.entries(match.columns)
    .map(([column, header]) => `${header} as ${column}`)
    .join(", ")}`,
  `matched ${match.matched} point(s) of the mapping to objects discovery found; ${match.unmapped.length} object(s) it does not name are left out${match.unmapped.length === 0 ? "" : `: ${shortList(match.unmapped)}`}`,
  ...(match.missing.length === 0
    ? []
    : [
        `${match.missing.length} object name(s) of the mapping were not found (not discovered, or spelled otherwise): ${shortList(
          match.missing.map((each) =>
            each.didYouMean === undefined ? each.object : `${each.object} (found: ${each.didYouMean}?)`
          )
        )}`
      ]),
  ...(match.ambiguous.length === 0
    ? []
    : [
        `${match.ambiguous.length} object name(s) are on more than one device and left out (add their rows by hand): ${match.ambiguous.slice(0, 10).join(", ")}`
      ])
]
