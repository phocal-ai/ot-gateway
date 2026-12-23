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
import { slugify } from "./Slug.ts"
import { editDistance } from "./Suggest.ts"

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

/** A description as compared: trimmed, lower case, one space between words. */
const plain = (text: string | undefined) => (text ?? "").trim().toLowerCase().replaceAll(/\s+/g, " ")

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
  const body = text.replace(/^\uFEFF/, "")
  // The header row: in the first ten, with an object name column and a key or a description beside it (a title
  // row such as "Objekt: Schule Nord" has neither), read with whichever separator finds the most columns there.
  const found = [";", "\t", ","].flatMap((separator) => {
    const records = parseDelimited(body, separator)
    const start = records.slice(0, 10).findIndex((record) => {
      const columns = columnsOf(record)
      return columns.object !== undefined && (columns.key !== undefined || columns.description !== undefined)
    })
    return start === -1 ? [] : [{ records, start, width: Object.keys(columnsOf(records[start] ?? [])).length }]
  })
  const best = found.reduce<(typeof found)[number] | undefined>(
    (winner, each) => (winner === undefined || each.width > winner.width ? each : winner),
    undefined
  )
  if (best === undefined) {
    return {
      ok: false,
      message:
        "no header row with a column for the BACnet object name and one for the key or the description: name them object name, Objektname or BACnet-Name, and AKS or Beschreibung"
    }
  }
  const { records, start } = best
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
  /** Object names of the mapping that more than one found object fits: left out, which one is the person's to say. */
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
  const deviceAt = at("device")
  const all = records.slice(1).map((record) => {
    const device = slugify(record[deviceAt] ?? "")
    return {
      record,
      slug: slugify(record[pointAt] ?? ""),
      device,
      // Two devices of one name: discover writes the second with its instance or a counter behind the name.
      deviceNames: [device, device.replace(/-\d+$/, "")]
    }
  })
  /**
   * The found rows an object name of the mapping may stand for. Discover writes a name without its device's name in
   * front (`Heizzentrale Vorlauf T` as `Vorlauf T`), or the point's id where the name does not make one: the same
   * name, else the same slug; and on another device, the slug with that row's own device in front. More than one row
   * is the person's to decide: any device may name an object as the site's mapping does.
   */
  const lookup = (object: string): ReadonlyArray<ReadonlyArray<string>> => {
    const slug = slugify(object)
    const same = byObject.get(objectKey(object)) ?? []
    const direct =
      same.length > 0 || slug === "" ? same : all.filter((each) => each.slug === slug).map((each) => each.record)
    const devices = new Set(direct.map((record) => slugify(record[deviceAt] ?? "")))
    const prefixed = all.filter(
      (each) =>
        each.slug !== "" &&
        !devices.has(each.device) &&
        each.deviceNames.some((name) => name !== "" && slug === `${name}-${each.slug}`)
    )
    return [...direct, ...prefixed.map((each) => each.record)]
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
  const notFound: Array<{ readonly object: string; readonly description: string | undefined }> = []
  const ambiguous: Array<string> = []
  const used = new Set<ReadonlyArray<string>>()
  const undecided = new Set<ReadonlyArray<string>>()
  const rows: Array<ReadonlyArray<string>> = []
  for (const row of read.rows) {
    const candidates = lookup(row.object)
    const [record] = candidates
    if (record === undefined) {
      notFound.push({ object: row.object, description: row.description })
      continue
    }
    if (candidates.length > 1) {
      ambiguous.push(row.object)
      for (const each of candidates) undecided.add(each)
      continue
    }
    if (used.has(record)) continue
    used.add(record)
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
  const unmapped = records.slice(1).filter((record) => !used.has(record) && !undecided.has(record))
  // A name not found is most likely one of the objects the mapping does not name, renamed: the one with the same
  // description, else the one closest in spelling (two letters changed, or a sixth of a longer name), each found object
  // offered for one missing name only: the closest.
  const descriptionAt = header.indexOf("description")
  const unmappedRecords = unmapped.map((record) => [objectKey(record[pointAt] ?? ""), record] as const)
  // The object a name ends in, on a device whose id is not what the name starts with: the person says whether it is.
  const endsOf = (object: string) => {
    const slug = slugify(object)
    const open = all.filter((each) => !used.has(each.record) && !undecided.has(each.record) && each.slug !== "")
    const ends = open.filter((each) => slug.endsWith(`-${each.slug}`))
    const longest = Math.max(0, ...ends.map((each) => each.slug.length))
    return ends.filter((each) => each.slug.length === longest).map((each) => each.record)
  }
  const guesses = notFound.map(({ object, description }) => {
    const said = plain(description)
    const sameText =
      said === "" || descriptionAt < 0
        ? []
        : unmappedRecords.filter(([, record]) => plain(record[descriptionAt]) === said)
    const key = objectKey(object)
    const room = Math.max(2, Math.floor(key.length / 6))
    const near = unmappedRecords
      .map(([each, record]) => ({ record, distance: editDistance(key, each) }))
      .filter((each) => each.distance <= room)
      .toSorted((left, right) => left.distance - right.distance)
    const closest = near.length > 0 && near[0]?.distance !== near[1]?.distance ? near[0]?.record : undefined
    const ends = endsOf(object)
    const sure = sameText.length === 1 ? sameText[0]?.[1] : ends.length === 1 ? ends[0] : undefined
    const record = sure ?? closest
    const distance = sure === undefined ? (near[0]?.distance ?? 0) : -1
    return { object, likely: record?.[pointAt], distance }
  })
  const best = new Map<string, number>()
  for (const { likely, distance } of guesses) {
    if (likely !== undefined) best.set(likely, Math.min(best.get(likely) ?? distance, distance))
  }
  const taken = new Set<string>()
  const missing = guesses.map(({ object, likely, distance }) => {
    const offered = likely !== undefined && likely !== "" && best.get(likely) === distance && !taken.has(likely)
    if (offered) taken.add(likely)
    return { object, ...(offered ? { didYouMean: likely } : {}) }
  })
  return {
    ok: true,
    list: toCsv([columns, ...rows]),
    matched: rows.length,
    missing,
    ambiguous,
    unmapped: unmapped.map((record) => record[pointAt] ?? ""),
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
