/**
 * What `discover` in a terminal saves: the devices the operator picked, merged into the config file. A device the
 * config has already (the same id, as discovery drafts a configured BACnet device under its config id) gets the
 * new points after its own; any other is added after the config's devices. Every other key of the file stays as
 * it was, and the result is decoded with the gateway's own schema before the save, which refuses it when the file
 * changed in between (the status page saved it, or an editor).
 */
import { parseConfig } from "@ot-gateway/core"
import { Effect, Schema } from "effect"
import { etagOf, makeConfigStore } from "./ConfigStore.ts"
import { DiscoverError } from "./Discover.ts"
import type { InitDevice } from "./Init.ts"
import { tagDevices, type Tagging } from "./AutoTag.ts"

/** The config file as it is, every key kept, to merge devices into. */
const ConfigObject = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown))

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** Points left out of a device the config has, because it groups its points into equipment and they name none. */
export interface Ungrouped {
  readonly device: string
  readonly points: ReadonlyArray<string>
}

/**
 * How the picked devices went into the config: added as new devices, or points added to one it has, and the points
 * left out of a device with an equipment list (each of its points names one, which only the person can choose).
 */
export interface Merged {
  readonly text: string
  readonly added: ReadonlyArray<string>
  readonly extended: ReadonlyArray<string>
  readonly ungrouped: ReadonlyArray<Ungrouped>
  /** Each picked device's id, as the id it was saved under: its own, a free one (`ahu-1-2`), or the file's. */
  readonly savedAs: ReadonlyMap<string, string>
}

/**
 * Whether `existing` in the file is the device `picked` drafts more points of: the same id and the same device, by
 * protocol and its instance (BACnet) or host, port and unit id (Modbus). Two devices that only share an id are not.
 */
const sameDevice = (existing: Readonly<Record<string, unknown>>, picked: InitDevice) => {
  if (existing["id"] !== picked.id || existing["protocol"] !== picked.protocol) return false
  if (picked.protocol === "bacnet-ip" || picked.protocol === "bacnet-sc") {
    return existing["deviceInstance"] === picked.deviceInstance
  }
  if (picked.protocol === "modbus-tcp") {
    // Two devices at one address on other ports are two devices (two simulators, a gateway's second port).
    return (
      existing["host"] === picked.host &&
      (existing["port"] ?? 502) === (picked.port ?? 502) &&
      (existing["unitId"] ?? 1) === (picked.unitId ?? 1)
    )
  }
  return false
}

/** `wanted`, or `wanted-2`, `wanted-3`…: the first id no device in `taken` has. */
const freeId = (taken: ReadonlySet<unknown>, wanted: string) => {
  let id = wanted
  for (let n = 2; taken.has(id); n++) id = `${wanted.slice(0, 60)}-${n}`
  return id
}

/** A broadcast the file sets that reaches the devices: one it names, other than the limited broadcast. */
const setsNetwork = (bacnet: Readonly<Record<string, unknown>> | undefined) =>
  typeof bacnet?.["broadcastAddress"] === "string" && bacnet["broadcastAddress"] !== "255.255.255.255"

/**
 * The config's `raw` object with `picked` merged in, as text formatted as `init` writes it. `broadcastAddress`,
 * when given, becomes `bacnet.broadcastAddress` unless the file names a subnet's: a device found by broadcast needs
 * the network it was found on, and 255.255.255.255 does not cross most networks' settings.
 */
export const mergeDevices = (
  raw: Readonly<Record<string, unknown>>,
  picked: ReadonlyArray<InitDevice>,
  broadcastAddress?: string
): Merged => {
  const devices: Array<unknown> = Array.isArray(raw["devices"]) ? [...raw["devices"]] : []
  const added: Array<string> = []
  const extended: Array<string> = []
  const ungrouped: Array<Ungrouped> = []
  const savedAs = new Map<string, string>()
  for (const device of picked) {
    const at = devices.findIndex((existing) => isRecord(existing) && sameDevice(existing, device))
    const existing = at === -1 ? undefined : devices[at]
    if (isRecord(existing) && Array.isArray(existing["points"])) {
      // A device with an equipment list takes only points that name one of it (Config.ts, pointsInEquipment).
      const grouped = Array.isArray(existing["equipment"]) && existing["equipment"].length > 0
      const points: Array<unknown> = []
      const left: Array<string> = []
      for (const point of device.points) {
        if (!grouped || ("equip" in point && point.equip !== undefined)) points.push(point)
        else left.push(point.id)
      }
      if (left.length > 0) ungrouped.push({ device: device.id, points: left })
      if (points.length === 0) continue
      savedAs.set(device.id, typeof existing["id"] === "string" ? existing["id"] : device.id)
      devices[at] = { ...existing, points: [...existing["points"], ...points] }
      extended.push(device.id)
      continue
    }
    const taken = new Set(devices.map((other) => (isRecord(other) ? other["id"] : undefined)))
    const id = freeId(taken, device.id)
    devices.push({ ...device, id })
    savedAs.set(device.id, id)
    added.push(id)
  }
  const bacnet = isRecord(raw["bacnet"]) ? raw["bacnet"] : undefined
  const withNetwork =
    broadcastAddress === undefined || setsNetwork(bacnet) ? raw : { ...raw, bacnet: { ...bacnet, broadcastAddress } }
  return {
    text: `${JSON.stringify({ ...withNetwork, devices }, null, 2)}\n`,
    added,
    extended,
    ungrouped,
    savedAs
  }
}

/** A point's place in a config, as one key. */
const keyOf = (device: string, point: string) => `${device}/${point}`

/**
 * `picked` merged into `fileText`, the config file at `path` as discover read it, and decoded with the gateway's own
 * schema: what a save would write, and the file as it was, to show the difference before asking. Fails when the result would not decode.
 */
export const mergeDiscovered = Effect.fn("mergeDiscovered")(function* (
  path: string,
  fileText: string,
  picked: ReadonlyArray<InitDevice>,
  broadcastAddress?: string
) {
  const raw = yield* Schema.decodeUnknownEffect(ConfigObject)(fileText).pipe(
    Effect.catchTag("SchemaError", () =>
      Effect.fail(new DiscoverError({ message: `${path} is not a JSON object; nothing was saved` }))
    )
  )
  // Each picked point gets what its own words say for certain about what it is (AutoTag.ts).
  const tagging = tagDevices(picked)
  const merged = mergeDevices(raw, tagging.devices, broadcastAddress)
  // The file as it was, decoded the same way, so a diff of the two shows only what the merge changed.
  const before = yield* parseConfig(fileText).pipe(
    Effect.catchTag("SchemaError", (error) =>
      Effect.fail(new DiscoverError({ message: `${path} is not a valid config; nothing was saved:\n${error.message}` }))
    )
  )
  const config = yield* parseConfig(merged.text).pipe(
    Effect.catchTag("SchemaError", (error) =>
      Effect.fail(
        new DiscoverError({
          message: `the devices would make ${path} invalid, so nothing was saved:\n${error.message}`
        })
      )
    )
  )
  // What the tagging says, of the points the merge saved, under the ids they were saved with: a device may take
  // another id (ahu-1-2) and an equipment device leaves ungrouped points out.
  const keysOf = (each: typeof config) =>
    new Set(each.devices.flatMap((device) => device.points.map((point) => keyOf(device.id, point.id))))
  const had = keysOf(before)
  const has = keysOf(config)
  const saved = <E extends { readonly device: string; readonly point: string }>(entry: E): ReadonlyArray<E> => {
    const device = merged.savedAs.get(entry.device)
    if (device === undefined) return []
    const key = keyOf(device, entry.point)
    return has.has(key) && !had.has(key) ? [{ ...entry, device }] : []
  }
  const savedTagging: Tagging<InitDevice> = {
    devices: tagging.devices,
    tagged: tagging.tagged.flatMap(saved),
    untagged: tagging.untagged.flatMap(saved),
    // A device's equipment is saved with a device that is new, never into one the config has.
    equipment: tagging.equipment.flatMap((entry) => {
      const device = merged.savedAs.get(entry.device)
      return device === undefined || !merged.added.includes(device) ? [] : [{ ...entry, device }]
    })
  }
  return { ...merged, before, config, tagging: savedTagging }
})

/**
 * Writes `merged` over the config at `path`, unless the file is no longer `fileText`: a change made meanwhile (the
 * status page, an editor) is refused rather than overwritten.
 */
// tla:config-save begin (test/tla/config-save/ConfigSave.tla: CliSave, CliWriteBak, CliWriteFile, against the text discover read)
export const writeMerged = Effect.fn("writeMerged")(function* (path: string, fileText: string, merged: Merged) {
  const store = yield* makeConfigStore(path)
  yield* store.save(merged.text, etagOf(fileText)).pipe(
    Effect.catchTags({
      ConfigConflict: () =>
        Effect.fail(
          new DiscoverError({
            message: `${path} changed while discover ran (saved from the status page, or edited): nothing was saved; discover again`
          })
        ),
      ConfigInvalid: (error) => Effect.fail(new DiscoverError({ message: error.message })),
      ConfigUnreadable: (error) => Effect.fail(new DiscoverError({ message: error.message })),
      ConfigWriteFailed: (error) =>
        Effect.fail(new DiscoverError({ message: `${error.message}; ${path} is as it was` }))
    })
  )
})
// tla:config-save end
