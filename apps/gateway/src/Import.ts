/**
 * `ot-gateway import`: the devices of a points list (see PointsList.ts) added to a config. The file keeps every
 * key it had; the result is checked with the gateway's schema before it is written, so a list that would break
 * the config changes nothing.
 */
import { describeSuggestion } from "./EquipmentSuggest.ts"
import { defaultConfigIn } from "./Folder.ts"
import { type Device, type GatewayConfig, parseConfig } from "@ot-gateway/core"
import { Console, Effect, FileSystem, Schema } from "effect"
import { configIssues, etagOf, makeConfigStore } from "./ConfigStore.ts"
import { loadConfig } from "./LoadConfig.ts"
import {
  devicesFromPointsList,
  listFields,
  type PointsListDevice,
  PointsListError,
  profileNames,
  type UnitMapping,
  unitsWritten
} from "./PointsList.ts"
import { unknownColumns } from "./PointsSchema.ts"
import { describeTranslation, edeToPointsList, isEde } from "./Ede.ts"
import { tagDevices, type Tagging } from "./AutoTag.ts"
import { resolveProfile } from "./Profile.ts"
import { dirname } from "node:path"
import { shellArgument } from "./Output.ts"
import { nounFor } from "./Words.ts"

/** The devices of the points list at `path`, with the profiles it names (Profile.ts) loaded. */
export const devicesFromFile = Effect.fn("devicesFromFile")(function* (
  path: string,
  existing: ReadonlyArray<string> = []
) {
  return yield* devicesFromText(yield* readPointsList(path), path, existing)
})

/** The devices of a points list's `text`, read from `path`: the profiles it names are found next to it. */
const devicesFromText = Effect.fnUntraced(function* (text: string, path: string, existing: ReadonlyArray<string>) {
  const names = profileNames(text)
  const profiles = yield* Effect.forEach(names, (name) =>
    Effect.map(resolveProfile(name, { relativeTo: dirname(path) }), (profile) => [name, profile] as const)
  )
  return yield* devicesFromPointsList(text, existing, new Map(profiles))
})

/** The config file as it is, every key kept, to add devices to. */
const ConfigObject = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown))

/** A points list's text, as the reader takes it: an EDE file translated into one, and what to tell about it. */
export interface PointsListText {
  readonly list: string
  readonly format: "points-list" | "ede"
  /** What was translated or ignored, one sentence each, naming `source`. */
  readonly notes: ReadonlyArray<string>
}

/** `text` as a points list: an EDE file translated (Ede.ts), the columns the reader ignores named. */
export const pointsListFromText = Effect.fn("pointsListFromText")(function* (text: string, source: string) {
  if (isEde(text)) {
    const translation = yield* edeToPointsList(text)
    return {
      list: translation.list,
      format: "ede",
      notes: [
        describeTranslation(source, translation),
        // Shown, never applied: grouping points is the person's call (EquipmentSuggest.ts).
        ...translation.equipment.map(
          (suggestion) =>
            `${describeSuggestion(suggestion)}; not applied: points from-ede --equipment writes them as the list's equip column`
        )
      ]
    } satisfies PointsListText
  }
  // A misspelt column would otherwise vanish without a word; extra columns (a description, a comment) are normal.
  const ignored = unknownColumns(listFields(text)[0] ?? [])
  return {
    list: text,
    format: "points-list",
    notes:
      ignored.length === 0
        ? []
        : [
            `${source}: ignored ${nounFor(ignored.length, "column")} ${ignored.join(", ")} (ot-gateway points schema lists the known ones)`
          ]
  } satisfies PointsListText
})

/** In place of a points list's path: the list is given as text (`--text`), not read from a file. */
export const givenAsText = "-"

/** The most a list given as text may be: 100,000 points are about 10 MB. */
const GIVEN_BYTES = 32 * 1024 * 1024

/**
 * The points list's text and what to call it: the file at `path`, or `given` when the list came as text, which
 * `path` must then say with `-` so a file named by mistake is not passed over.
 */
export const pointsListSource = Effect.fn("pointsListSource")(function* (
  path: string,
  given: string | undefined,
  what = "points list"
) {
  if (given === undefined) {
    if (path === givenAsText) {
      return yield* new PointsListError({ message: `- stands for a ${what} given with --text, and there is none` })
    }
    const fs = yield* FileSystem.FileSystem
    const text = yield* fs
      .readFileString(path)
      .pipe(
        Effect.catchReason("PlatformError", "NotFound", () =>
          Effect.fail(new PointsListError({ message: `no ${what} at ${path}` }))
        )
      )
    return { text, source: path }
  }
  if (path !== givenAsText) {
    return yield* new PointsListError({
      message: `${path} and --text both name a ${what}: write - in place of the file to take the text`
    })
  }
  if (given.length > GIVEN_BYTES) {
    return yield* new PointsListError({
      message: `the ${what} given as text is over 32 MB: save it as a file and name that`
    })
  }
  return { text: given, source: `the ${what} given` }
})

/**
 * The points list at `path` (or `given` as text), as text; an EDE file comes back translated into one (Ede.ts).
 */
export const readPointsList = Effect.fn("readPointsList")(function* (path: string, given?: string) {
  const { text, source } = yield* pointsListSource(path, given)
  const read = yield* pointsListFromText(text, source)
  yield* Effect.forEach(read.notes, (note) => Console.error(note), { discard: true })
  return read.list
})

/**
 * The config file's text with `added` after its devices, every other key as it was, formatted as `init` writes
 * it; `existing` is how many devices it had, where the added ones start.
 */
export const withDevicesAdded = Effect.fn("withDevicesAdded")(function* (
  configText: string,
  added: ReadonlyArray<PointsListDevice>
) {
  const raw = yield* Schema.decodeUnknownEffect(ConfigObject)(configText)
  return devicesAppended(raw, added)
})

const devicesAppended = (raw: Readonly<Record<string, unknown>>, added: ReadonlyArray<PointsListDevice>) => {
  const devices: ReadonlyArray<unknown> = Array.isArray(raw["devices"]) ? raw["devices"] : []
  return {
    text: `${JSON.stringify({ ...raw, devices: [...devices, ...added] }, null, 2)}\n`,
    existing: devices.length
  }
}

/**
 * The config with the list's devices put in: one whose id the config has (`ids`, the config's device ids in its
 * order) takes that device's place, the others follow its devices. `replaced` names the ones that took a place.
 */
const devicesReplaced = (
  raw: Readonly<Record<string, unknown>>,
  ids: ReadonlyArray<string>,
  added: ReadonlyArray<PointsListDevice>
) => {
  const devices: ReadonlyArray<unknown> = Array.isArray(raw["devices"]) ? raw["devices"] : []
  const byId = new Map(added.map((device) => [device.id, device] as const))
  const replaced = ids.filter((id) => byId.has(id))
  const kept = devices.map((device, index) => byId.get(ids[index] ?? "") ?? device)
  const fresh = added.filter((device) => !ids.includes(device.id))
  return {
    text: `${JSON.stringify({ ...raw, devices: [...kept, ...fresh] }, null, 2)}\n`,
    existing: devices.length,
    replaced
  }
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
const recordOf = (value: unknown) => (isRecord(value) ? value : undefined)

/** Each entry of the config file's raw array of points or equipment by its `id`. */
const entriesById = (entries: unknown): ReadonlyMap<string, Readonly<Record<string, unknown>>> =>
  new Map(
    (Array.isArray(entries) ? entries : []).flatMap((entry) => {
      const fields = recordOf(entry)
      const id = fields?.["id"]
      return typeof id === "string" && fields !== undefined ? [[id, fields] as const] : []
    })
  )

/** What a point's semantics were judged from besides its words: a point whose one of these changed is drafted again. */
const measures = ["unit", "objectType", "table", "dataType"] as const

const sameMeasure = (entry: Readonly<Record<string, unknown>>, old: Readonly<Record<string, unknown>>) =>
  measures.every((key) => JSON.stringify(entry[key]) === JSON.stringify(old[key]))

/**
 * The list's devices with the semantics the config has for the same device, equipment and point ids filled in where
 * the list gives none, and how many it filled. A point keeps them only while its unit, object type, table and data
 * type are as they were (else the list says it is another thing now, and it is drafted again), and a device keeps
 * its own only while the list gives it no equipment (which then carries them). The config's values were checked when
 * they were written; `check` judges them again with the rest.
 */
const keepSemantics = <
  D extends {
    readonly id: string
    readonly semantics?: unknown
    readonly points: ReadonlyArray<{ readonly id: string; readonly semantics?: unknown }>
    readonly equipment?: ReadonlyArray<{ readonly id: string; readonly semantics?: unknown }> | undefined
  }
>(
  listed: ReadonlyArray<D>,
  raw: Readonly<Record<string, unknown>>
): { readonly devices: ReadonlyArray<D>; readonly count: number } => {
  const before = entriesById(raw["devices"])
  let count = 0
  const fill = <E extends { readonly id: string; readonly semantics?: unknown }>(
    entries: ReadonlyArray<E>,
    known: ReadonlyMap<string, Readonly<Record<string, unknown>>>,
    alike: (entry: E, old: Readonly<Record<string, unknown>>) => boolean
  ): ReadonlyArray<E> =>
    entries.map((entry) => {
      const old = known.get(entry.id)
      const semantics = old?.["semantics"]
      if (entry.semantics !== undefined || old === undefined || semantics === undefined || !alike(entry, old))
        return entry
      count += 1
      return { ...entry, semantics }
    })
  const devices = listed.map((device) => {
    const old = before.get(device.id)
    if (old === undefined) return device
    const keepOwn = device.semantics === undefined && device.equipment === undefined && old["semantics"] !== undefined
    if (keepOwn) count += 1
    return {
      ...device,
      ...(keepOwn ? { semantics: old["semantics"] } : {}),
      points: fill(device.points, entriesById(old["points"]), (point, was) => sameMeasure({ ...point }, was)),
      ...(device.equipment === undefined
        ? {}
        : { equipment: fill(device.equipment, entriesById(old["equipment"]), () => true) })
    }
  })
  return { devices, count }
}

export interface ImportResult {
  readonly added: ReadonlyArray<PointsListDevice>
  /** The same devices as the gateway reads them, with every default filled in. */
  readonly decoded: ReadonlyArray<Device>
  /** The config as written, or `undefined` for a dry run. */
  readonly config: GatewayConfig | undefined
  /** The config the devices were checked against, or `undefined` when a dry run checked them on their own. */
  readonly against: string | undefined
  /** Each unit the list writes and what goes out for it in `$meta`. */
  readonly units: ReadonlyArray<UnitMapping>
  /** The ids of the devices that took the place of one in the config (`replace`); empty otherwise. */
  readonly replaced: ReadonlyArray<string>
  /** With `replace`: how many points, equipment and devices kept the semantics the config gave them, the list giving none. */
  readonly keptSemantics: number
  /** The points that got Brick and Haystack semantics from their own words (AutoTag.ts), and those that did not. */
  readonly tagging: Pick<Tagging<unknown>, "tagged" | "untagged">
}

/**
 * The units of an import, one line each: what the list wrote, the QUDT name the `$meta` carries, on how many points.
 * A unit without a QUDT name is kept as written and said so: consumers that read QUDT names cannot read it.
 */
export const describeUnits = (units: ReadonlyArray<UnitMapping>) =>
  units.length === 0
    ? []
    : [
        "units, as the $meta of each point carries them (QUDT names):",
        ...units.map((mapping) => {
          const points = `${mapping.points} point${mapping.points === 1 ? "" : "s"}`
          if (!mapping.qudt) {
            const meant = mapping.suggestion === undefined ? "" : ` (did you mean ${mapping.suggestion}?)`
            return `  ${mapping.written}  kept as written: no QUDT name known for it${meant}; write one (unit:…) if consumers need it  (${points})`
          }
          return mapping.unit === mapping.written
            ? `  ${mapping.unit}  (${points})`
            : `  ${mapping.written} -> ${mapping.unit}  (${points})`
        })
      ]

/** The config `import` adds to when the command names none, as every command that takes a config. */
export const defaultConfigPath = defaultConfigIn(process.cwd())

/**
 * Where a dry run without a config checks the devices: a broker on this machine, so only the devices can be
 * wrong. Never written anywhere.
 */
const checkOnlyConfig: Readonly<Record<string, unknown>> = {
  site: "points-check",
  building: "points-check",
  mqtt: { url: "mqtt://127.0.0.1:1883" }
}

/**
 * Adds the devices in the points list at `listPath` to the config at `configPath` (`ot-gateway.json` when
 * undefined), or, for a dry run, checks them and prints them. Either way they pass the gateway's schema first.
 *
 * A config that is not there is an error that names `init`: `import` never makes one. The one exception is a dry
 * run that names no config, the check of a list before `init` (docs/first-building.md): without an
 * `ot-gateway.json` here, its devices are checked on their own, and `against` says so.
 */
export const importPointsList = Effect.fn("importPointsList")(function* (
  listPath: string,
  configPath: string | undefined,
  options: {
    readonly dryRun: boolean
    readonly command?: string | undefined
    /** The list itself, when `listPath` is `-`. */
    readonly text?: string | undefined
    /**
     * A device of the list whose id the config has takes that device's place, as the list says it: for a list
     * that was changed after its import. What a list cannot carry (a writable point and its limits) goes with it;
     * semantics the list gives none of stay as the config has them.
     */
    readonly replace?: boolean | undefined
  }
) {
  const fs = yield* FileSystem.FileSystem
  const cli = options.command ?? "ot-gateway"
  const path = configPath ?? defaultConfigPath
  const exists = yield* fs.exists(path)
  const listArgument = shellArgument(listPath)
  const checkOnly = options.dryRun && configPath === undefined && !exists
  if (!exists && !checkOnly) {
    return yield* new PointsListError({
      message: `no config at ${path}; import adds to one and never makes one. ${cli} init <folder>${listPath === givenAsText ? "" : ` --points ${listArgument}`} writes the gateway's folder${listPath === givenAsText ? "" : " with this list's devices"}; or name the config that is there: ${cli} import ${listArgument} <config>`
    })
  }
  const existing = checkOnly ? [] : (yield* loadConfig(path)).devices.map((device) => device.id)
  const listText = yield* readPointsList(listPath, options.text)
  const replace = options.replace === true
  // tla:config-save begin (test/tla/config-save/ConfigSave.tla: CliRead, the ETag of the text import read)
  // One read: the text the devices are appended to and the ETag the save checks, so a change in between is refused.
  const fileText = checkOnly ? "" : yield* fs.readFileString(path)
  const etag = etagOf(fileText)
  // tla:config-save end
  const listed = yield* devicesFromText(listText, listPath, replace ? [] : existing).pipe(
    Effect.catchTag("PointsListError", (error) =>
      Effect.fail(
        error.message.endsWith("is already in the config")
          ? new PointsListError({
              message: `${error.message}. For a list that changed since its import: ${cli} import ${listArgument}${configPath === undefined ? "" : ` ${shellArgument(configPath)}`} --replace puts the device in as the list says it now (--dry-run shows it first); ${cli} config remove <device>${configPath === undefined ? "" : ` --config ${shellArgument(configPath)}`} takes it out`,
              ...(error.issues === undefined ? {} : { issues: error.issues })
            })
          : error
      )
    )
  )
  const raw = checkOnly ? checkOnlyConfig : yield* Schema.decodeUnknownEffect(ConfigObject)(fileText)
  // A replaced device keeps the semantics its points and equipment have (set by hand, or by an agent) where the list
  // gives none; the points still without get what their own words say for certain.
  const kept = replace ? keepSemantics(listed, raw) : { devices: listed, count: 0 }
  const tagging = tagDevices(kept.devices)
  const added = tagging.devices
  const units = unitsWritten(listText)
  const {
    text,
    existing: devices,
    replaced
  } = replace ? devicesReplaced(raw, existing, added) : { ...devicesAppended(raw, added), replaced: [] }
  const target = checkOnly ? "a config" : path
  const outcome = options.dryRun ? "" : ", so nothing was written"
  const config = yield* parseConfig(text).pipe(
    Effect.catchTag("SchemaError", (error) =>
      Effect.fail(
        new PointsListError({
          message: `the points list would make ${target} invalid${outcome}. ${replaced.length > 0 ? `Its devices replace ${replaced.join(", ")} and the others start` : "Its devices start"} at devices[${devices}]:\n${error.message}`,
          issues: configIssues(error.issue).map((issue) => ({ path: issue.path.join("."), message: issue.message }))
        })
      )
    )
  )
  const addedIds = new Set(added.map((device) => device.id))
  const decoded = replace ? config.devices.filter((device) => addedIds.has(device.id)) : config.devices.slice(devices)
  const against = checkOnly ? undefined : path
  if (options.dryRun)
    return {
      added,
      decoded,
      config: undefined,
      against,
      units,
      replaced,
      tagging,
      keptSemantics: kept.count
    } satisfies ImportResult
  // tla:config-save begin (test/tla/config-save/ConfigSave.tla: CliSave, CliWriteBak, CliWriteFile)
  const store = yield* makeConfigStore(path)
  yield* store.save(text, etag).pipe(
    Effect.catchTags({
      ConfigConflict: () =>
        Effect.fail(
          new PointsListError({
            message: `${path} changed while the import ran (saved from the status page, or edited): nothing was written; run the import again`
          })
        ),
      ConfigInvalid: (error) => Effect.fail(new PointsListError({ message: error.message })),
      ConfigUnreadable: (error) => Effect.fail(new PointsListError({ message: error.message })),
      ConfigWriteFailed: (error) =>
        Effect.fail(new PointsListError({ message: `${error.message}; ${path} is as it was` }))
    })
  )
  // tla:config-save end
  return {
    added,
    decoded,
    config,
    against,
    units,
    replaced,
    tagging,
    keptSemantics: kept.count
  } satisfies ImportResult
})
