/**
 * `ot-gateway points tag`: Brick and Haystack semantics for the points of a config that have none, from what each
 * point's own name, description, unit and object type or table say (AutoTag.ts). For a config made before `import`,
 * `init` and `discover` tagged on their own, or by hand. A point with a class or tags keeps them; the file keeps
 * every other key (ConfigFileEdit.ts), the result passes the gateway's schema before it is written, and the previous
 * file is the `.bak` (`config undo` puts it back).
 */
import type { GatewayConfig } from "@ot-gateway/core"
import { Effect, Predicate } from "effect"
import { tagDevices, type TaggedEquipment, type TaggedPoint } from "./AutoTag.ts"
import { afterSave, configArgument, editConfigFile, type RawConfig } from "./ConfigFileEdit.ts"

export interface PointsTagReport {
  readonly ok: true
  readonly path: string
  readonly dryRun: boolean
  /** The points given semantics, with the class, the tags and what they were worked out from. */
  readonly tagged: ReadonlyArray<TaggedPoint>
  /** Points that have none and whose words say too little. */
  readonly untagged: ReadonlyArray<{ readonly device: string; readonly point: string }>
  /** Equipment given semantics from its name. */
  readonly equipment: ReadonlyArray<TaggedEquipment>
  /** False when no point got semantics: nothing was written. */
  readonly changed: boolean
  readonly backup?: string
  readonly next: ReadonlyArray<{ readonly command: string; readonly description: string }>
}

const listOf = (value: unknown): ReadonlyArray<unknown> => (Array.isArray(value) ? value : [])

const idOf = (value: unknown) =>
  Predicate.isObject(value) && Predicate.hasProperty(value, "id") && typeof value.id === "string" ? value.id : undefined

/** The tagging of `current`'s points: the decoded config has each point's object type, table and unit. */
const taggingOf = (current: GatewayConfig) =>
  tagDevices(
    current.devices.map((device) => ({
      id: device.id,
      equipment: device.equipment,
      points: device.points.map((point) => ({
        id: point.id,
        name: point.name,
        description: point.description,
        unit: point.unit,
        semantics: point.semantics,
        ...("objectType" in point ? { objectType: point.objectType } : {}),
        ...("table" in point ? { table: point.table } : {}),
        ...("dataType" in point ? { dataType: point.dataType } : {})
      }))
    }))
  )

/** A tagging's class and tags as semantics. */
const semanticsOf = (found: { readonly brick?: string; readonly haystack?: ReadonlyArray<string> }) => ({
  ...(found.brick === undefined ? {} : { brick: found.brick }),
  ...(found.haystack === undefined ? {} : { haystack: found.haystack })
})

/** The config file's object with `semantics` written into each tagged point, every other key as it was. */
const withSemantics = (
  raw: RawConfig,
  tagged: ReadonlyArray<TaggedPoint>,
  equipment: ReadonlyArray<TaggedEquipment>
): RawConfig => {
  const byKey = new Map(tagged.map((each) => [`${each.device}/${each.point}`, each]))
  const byEquip = new Map(equipment.map((each) => [`${each.device}/${each.equip}`, each]))
  return {
    ...raw,
    devices: listOf(raw["devices"]).map((device) => {
      const deviceId = idOf(device)
      if (deviceId === undefined || !Predicate.isObject(device)) return device
      return {
        ...device,
        ...(Predicate.hasProperty(device, "equipment") && Array.isArray(device.equipment)
          ? {
              equipment: listOf(device.equipment).map((piece) => {
                const found = byEquip.get(`${deviceId}/${idOf(piece)}`)
                return found === undefined || !Predicate.isObject(piece)
                  ? piece
                  : { ...piece, semantics: semanticsOf(found) }
              })
            }
          : {}),
        points: listOf(Predicate.hasProperty(device, "points") ? device.points : undefined).map((point) => {
          const found = byKey.get(`${deviceId}/${idOf(point)}`)
          if (found === undefined || !Predicate.isObject(point)) return point
          return { ...point, semantics: semanticsOf(found) }
        })
      }
    })
  }
}

/** Tags the untagged points of the config at `path`. A dry run reports what it would write. */
export const tagConfigPoints = Effect.fn("tagConfigPoints")(function* (
  path: string,
  options: { readonly dryRun: boolean; readonly command?: string | undefined }
) {
  const cli = options.command ?? "ot-gateway"
  const at = configArgument(path)
  const edited = yield* editConfigFile(
    path,
    {
      again: `${cli} points tag${at}`,
      refused: "the points cannot take these semantics",
      change: (raw, current) => {
        const tagging = taggingOf(current)
        return {
          raw:
            tagging.tagged.length === 0 && tagging.equipment.length === 0
              ? raw
              : withSemantics(raw, tagging.tagged, tagging.equipment),
          report: () => tagging
        }
      }
    },
    options
  )
  const { tagged, untagged, equipment } = edited.report
  return {
    ok: true,
    path,
    dryRun: options.dryRun,
    tagged,
    untagged,
    equipment,
    changed: edited.changed,
    ...(edited.backup === undefined ? {} : { backup: edited.backup }),
    next: !edited.changed
      ? []
      : options.dryRun
        ? [{ command: `${cli} points tag${at}`, description: "Write them into the config" }]
        : [
            {
              command: `${cli} check${at}`,
              description: "The config, its semantics checked against Brick and Haystack"
            },
            ...afterSave(cli, path),
            { command: `${cli} config undo${at}`, description: "Put the config back as it was" }
          ]
  } satisfies PointsTagReport
})

/** The report as text: one line per point tagged, with why, then those left untagged and what to run next. */
export const formatPointsTag = (report: PointsTagReport, options: { readonly brief?: boolean } = {}) => {
  const shown = options.brief === true ? report.tagged.slice(0, 20) : report.tagged
  const width = Math.max(0, ...shown.map((each) => `${each.device}/${each.point}`.length))
  const head =
    report.tagged.length === 0
      ? `no point of ${report.path} needs semantics its words can give: ${report.untagged.length === 0 ? "every point has some" : `${report.untagged.length} without say too little`}`
      : `${report.dryRun ? "would tag" : "tagged"} ${report.tagged.length} point${report.tagged.length === 1 ? "" : "s"} of ${report.path}${report.dryRun ? " (dry run, nothing written)" : ""}:`
  return [
    head,
    ...shown.map(
      (each) =>
        `  ${`${each.device}/${each.point}`.padEnd(width)}  ${each.brick ?? "(no Brick class)"}  [${(each.haystack ?? []).join(" ")}]  from ${each.because.join(", ")}`
    ),
    ...(shown.length < report.tagged.length
      ? [`  and ${report.tagged.length - shown.length} more (--all lists them)`]
      : []),
    ...report.equipment.map(
      (each) =>
        `  equipment ${each.device}/${each.equip}  ${each.brick ?? "(no Brick class)"}  [${(each.haystack ?? []).join(" ")}]  from ${each.because.join(", ")}`
    ),
    ...(report.tagged.length > 0 && report.untagged.length > 0
      ? [`${report.untagged.length} say too little and stay untagged: give them brick and haystack by hand if needed`]
      : []),
    ...report.next.map((next) => `next: ${next.command}  (${next.description})`)
  ].join("\n")
}
