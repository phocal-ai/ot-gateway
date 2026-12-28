/**
 * Editing a device and its points on the Settings tab, as pure functions over the config file's text: a device as
 * the form holds it (every field a string, as typed), the device as the file keeps it, the file with a device added,
 * replaced or removed (everything else as it was), and the gateway's check issues put next to the field they are
 * about. The gateway checks every candidate with its one schema; nothing here decides what is valid.
 *
 * A device or point the form did not change is written back exactly as the file had it, keys the form does not
 * know (a request gap, a writable point's limits, semantics) included.
 */
import type { ConfigIssue, DiscoveredObject, DiscoveredObjects } from "@ot-gateway/api"
import { parseConfigText } from "./editor"
import { matchesWords } from "./messages"
import { unitSymbols } from "./status"

type JsonObject = { [key: string]: unknown }

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** The protocols the form edits; a simulated device is shown but edited in the file. */
export type EditableProtocol = "modbus-tcp" | "bacnet-ip"

export const isEditableProtocol = (protocol: unknown): protocol is EditableProtocol =>
  protocol === "modbus-tcp" || protocol === "bacnet-ip"

export type PublishMode = "" | "sample" | "change" | "aggregate"

export type AlarmWhenChoice = "" | "on" | "off"

/** One point as the form holds it. `key` stays the same while it is edited, for React and for test results. */
export interface PointDraft {
  readonly key: string
  readonly name: string
  readonly id: string
  /** Whether the id follows the name (a new point whose id nobody typed). */
  readonly autoId: boolean
  readonly unit: string
  // Modbus
  readonly table: string
  readonly register: string
  readonly dataType: string
  readonly byteOrder: string
  readonly scale: string
  readonly offset: string
  // BACnet
  readonly objectType: string
  readonly instance: string
  // Both
  /** What the point is, in a sentence: the file's `description`, or a discovered object's Description. */
  readonly description: string
  readonly publish: PublishMode
  /** Seconds between messages (sample, aggregate). */
  readonly publishSeconds: string
  readonly deadband: string
  /** An alarm when the value is on or off (boolean points); empty: not an alarm. */
  readonly alarmWhen: AlarmWhenChoice
  /** Commands may write it, within `limitMin`..`limitMax` (numeric points); set only after a confirmation. */
  readonly writable: boolean
  readonly limitMin: string
  readonly limitMax: string
  /** The point as the file has it; undefined for a new one. */
  readonly original: JsonObject | undefined
}

/** One device as the form holds it. */
export interface DeviceDraft {
  readonly protocol: EditableProtocol
  readonly id: string
  readonly autoId: boolean
  readonly host: string
  readonly port: string
  readonly unitId: string
  readonly deviceInstance: string
  readonly address: string
  /** Behind a BACnet router: the number of the device's network and its MAC address there (both or neither). */
  readonly network: string
  readonly mac: string
  readonly intervalSeconds: string
  readonly points: ReadonlyArray<PointDraft>
  /** The device as the file has it; undefined for a new one. */
  readonly original: JsonObject | undefined
}

/** A config slug from a name, as `ot-gateway import` makes one (apps/gateway/src/Slug.ts). */
export const slugify = (name: string) =>
  name
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "-")
    .replace(/^[-_]+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/, "")

let nextKey = 0
const newKey = () => `p${++nextKey}`

const text = (value: unknown) => (typeof value === "string" || typeof value === "number" ? String(value) : "")

/** A number in seconds from milliseconds in the file, without trailing noise. */
const seconds = (ms: unknown) => (typeof ms === "number" ? String(ms / 1000) : "")

/** A point of the file as the form holds it. */
export const pointDraft = (point: JsonObject): PointDraft => {
  const scaling = isObject(point["scaling"]) ? point["scaling"] : {}
  const publish = isObject(point["publish"]) ? point["publish"] : undefined
  const mode = text(publish?.["mode"])
  const shortDeadband = point["deadband"]
  const limits = isObject(point["limits"]) ? point["limits"] : undefined
  return {
    key: newKey(),
    name: text(point["name"]),
    id: text(point["id"]),
    autoId: false,
    unit: unitShown(text(point["unit"])),
    table: text(point["table"]) || "holding",
    register: text(point["address"]),
    dataType: text(point["dataType"]),
    byteOrder: text(point["byteOrder"]) || "ABCD",
    scale: text(scaling["factor"]),
    offset: text(scaling["offset"]),
    objectType: text(point["objectType"]),
    instance: text(point["instance"]),
    description: text(point["description"]),
    publish:
      mode === "sample" || mode === "change" || mode === "aggregate"
        ? mode
        : shortDeadband === undefined
          ? ""
          : "change",
    publishSeconds: seconds(publish?.["intervalMs"]),
    deadband: text(publish?.["deadband"] ?? shortDeadband),
    alarmWhen: point["alarmWhen"] === "on" || point["alarmWhen"] === "off" ? point["alarmWhen"] : "",
    writable: point["writable"] === true,
    limitMin: text(limits?.["min"]),
    limitMax: text(limits?.["max"]),
    original: point
  }
}

/** A new, empty point for `protocol`. */
export const newPoint = (protocol: EditableProtocol): PointDraft => ({
  key: newKey(),
  name: "",
  id: "",
  autoId: true,
  unit: "",
  table: "holding",
  register: "",
  dataType: protocol === "modbus-tcp" ? "float32" : "",
  byteOrder: "ABCD",
  scale: "",
  offset: "",
  objectType: protocol === "bacnet-ip" ? "analog-input" : "",
  instance: "",
  description: "",
  publish: "",
  publishSeconds: "",
  deadband: "",
  alarmWhen: "",
  writable: false,
  limitMin: "",
  limitMax: "",
  original: undefined
})

/** A device of the file as the form holds it, or undefined for one the form does not edit (a simulated one). */
export const deviceDraft = (device: unknown): DeviceDraft | undefined => {
  if (!isObject(device)) return undefined
  const protocol = device["protocol"]
  if (!isEditableProtocol(protocol)) return undefined
  const points = Array.isArray(device["points"]) ? device["points"].filter(isObject) : []
  return {
    protocol,
    id: text(device["id"]),
    autoId: false,
    host: text(device["host"]),
    port: text(device["port"]),
    unitId: text(device["unitId"]),
    deviceInstance: text(device["deviceInstance"]),
    address: text(device["address"]),
    network: text(device["network"]),
    mac: text(device["mac"]),
    intervalSeconds: seconds(device["pollIntervalMs"]),
    points: points.map(pointDraft),
    original: device
  }
}

/** A new device for `protocol`, with one empty point to fill in. */
export const newDevice = (protocol: EditableProtocol): DeviceDraft => ({
  protocol,
  id: "",
  autoId: true,
  host: "",
  port: "",
  unitId: "",
  deviceInstance: "",
  address: "",
  network: "",
  mac: "",
  intervalSeconds: "",
  points: [newPoint(protocol)],
  original: undefined
})

/** A typed number as the file keeps it: a number when it is one, else the text, so the gateway's check names it. */
const typedNumber = (typed: string, scale = 1): unknown => {
  const trimmed = typed.trim().replace(",", ".")
  const number = Number(trimmed)
  return trimmed !== "" && Number.isFinite(number) ? Math.round(number * scale * 1e9) / 1e9 : typed.trim()
}

/** `value` under `key`, or the key removed when the field is empty. */
const setOrRemove = (target: JsonObject, key: string, value: unknown) => {
  if (value === "" || value === undefined) delete target[key]
  else target[key] = value
}

/** A unit as typed, its common spellings (kW, °C) as the QUDT name the status page knows. */
export const unitValue = (typed: string) => {
  const trimmed = typed.trim()
  const known = Object.entries(unitSymbols).find(([, symbol]) => symbol.toLowerCase() === trimmed.toLowerCase())
  return known === undefined ? trimmed : `unit:${known[0]}`
}

/** A unit as the form shows it: the symbol people write for a QUDT name the page knows (kW for unit:KiloW). */
export const unitShown = (unit: string) => {
  const symbol = unit.startsWith("unit:") ? unitSymbols[unit.slice(5)] : undefined
  return symbol ?? unit
}

/** The units offered as the field is typed in: QUDT names with the symbol people write. */
export const unitChoices = Object.entries(unitSymbols).map(([name, symbol]) => ({ value: `unit:${name}`, symbol }))

const samePoint = (a: PointDraft, b: PointDraft) => {
  const { key: _a, autoId: _autoA, original: _originalA, ...left } = a
  const { key: _b, autoId: _autoB, original: _originalB, ...right } = b
  return JSON.stringify(left) === JSON.stringify(right)
}

/** A point as the file keeps it: the file's own when the form left it unchanged, else its fields written in. */
export const pointJson = (protocol: EditableProtocol, draft: PointDraft): JsonObject => {
  if (draft.original !== undefined && samePoint(draft, pointDraft(draft.original))) return draft.original
  const point: JsonObject = { ...draft.original }
  point["id"] = draft.id.trim()
  point["name"] = draft.name.trim()
  setOrRemove(point, "description", draft.description.trim())
  setOrRemove(point, "unit", unitValue(draft.unit))
  if (protocol === "modbus-tcp") {
    point["table"] = draft.table
    point["address"] = typedNumber(draft.register)
    const bits = draft.table === "coil" || draft.table === "discrete"
    if (bits) {
      point["dataType"] = "bool"
      delete point["byteOrder"]
    } else {
      setOrRemove(point, "dataType", draft.dataType)
      setOrRemove(point, "byteOrder", draft.byteOrder === "ABCD" ? "" : draft.byteOrder)
    }
    if (bits || (draft.scale.trim() === "" && draft.offset.trim() === "")) delete point["scaling"]
    else {
      const scaling: JsonObject = {}
      setOrRemove(scaling, "factor", draft.scale.trim() === "" ? "" : typedNumber(draft.scale))
      setOrRemove(scaling, "offset", draft.offset.trim() === "" ? "" : typedNumber(draft.offset))
      point["scaling"] = scaling
    }
  } else {
    point["objectType"] = draft.objectType.trim()
    point["instance"] = typedNumber(draft.instance)
  }
  setOrRemove(point, "alarmWhen", isBoolean(protocol, draft) ? draft.alarmWhen : "")
  if (draft.writable) {
    point["writable"] = true
    if (takesLimits(protocol, draft) || draft.limitMin.trim() !== "" || draft.limitMax.trim() !== "")
      point["limits"] = { min: typedNumber(draft.limitMin), max: typedNumber(draft.limitMax) }
    else delete point["limits"]
  } else {
    delete point["writable"]
    delete point["limits"]
  }
  delete point["deadband"]
  const previous = isObject(point["publish"]) ? point["publish"] : {}
  switch (draft.publish) {
    case "":
      delete point["publish"]
      break
    case "change": {
      const publish: JsonObject = { mode: "change" }
      setOrRemove(publish, "deadband", draft.deadband.trim() === "" ? "" : typedNumber(draft.deadband))
      if (previous["mode"] === "change") setOrRemove(publish, "maxSilenceMs", previous["maxSilenceMs"])
      point["publish"] = publish
      break
    }
    case "sample":
    case "aggregate": {
      const publish: JsonObject = { mode: draft.publish }
      setOrRemove(
        publish,
        "intervalMs",
        draft.publishSeconds.trim() === "" ? "" : typedNumber(draft.publishSeconds, 1000)
      )
      point["publish"] = publish
      break
    }
  }
  return point
}

/** A device as the file keeps it, with its points; keys the form does not know kept as they were. */
export const deviceJson = (draft: DeviceDraft): JsonObject => {
  const device: JsonObject = { ...draft.original }
  device["protocol"] = draft.protocol
  device["id"] = draft.id.trim()
  if (draft.protocol === "modbus-tcp") {
    device["host"] = draft.host.trim()
    setOrRemove(device, "port", draft.port.trim() === "" ? "" : typedNumber(draft.port))
    setOrRemove(device, "unitId", draft.unitId.trim() === "" ? "" : typedNumber(draft.unitId))
  } else {
    device["deviceInstance"] = typedNumber(draft.deviceInstance)
    setOrRemove(device, "address", draft.address.trim())
    setOrRemove(device, "network", draft.network.trim() === "" ? "" : typedNumber(draft.network))
    setOrRemove(device, "mac", draft.mac.trim())
  }
  setOrRemove(
    device,
    "pollIntervalMs",
    draft.intervalSeconds.trim() === "" ? "" : typedNumber(draft.intervalSeconds, 1000)
  )
  device["points"] = draft.points.map((point) => pointJson(draft.protocol, point))
  return device
}

const format = (config: JsonObject) => `${JSON.stringify(config, null, 2)}\n`

/** The file's devices, or undefined when the file is not a JSON object. */
export const devicesOf = (fileText: string): ReadonlyArray<unknown> | undefined => {
  const config = parseConfigText(fileText)
  if (config === undefined) return undefined
  return Array.isArray(config["devices"]) ? config["devices"] : []
}

/** The file with `draft` at `index`, or added at the end when `index` is undefined. */
export const withDevice = (fileText: string, index: number | undefined, draft: DeviceDraft): string | undefined => {
  const config = parseConfigText(fileText)
  if (config === undefined) return undefined
  const devices: Array<unknown> = Array.isArray(config["devices"]) ? [...config["devices"]] : []
  const device = deviceJson(draft)
  if (index === undefined || index >= devices.length) devices.push(device)
  else devices[index] = device
  return format({ ...config, devices })
}

/** The file without the device at `index`. */
export const withoutDevice = (fileText: string, index: number): string | undefined => {
  const config = parseConfigText(fileText)
  if (config === undefined) return undefined
  const devices: Array<unknown> = Array.isArray(config["devices"]) ? [...config["devices"]] : []
  devices.splice(index, 1)
  return format({ ...config, devices })
}

/** Where the device with `id` is in the file, or undefined. */
export const deviceIndex = (fileText: string, id: string): number | undefined => {
  const index = devicesOf(fileText)?.findIndex((device) => isObject(device) && device["id"] === id)
  return index === undefined || index < 0 ? undefined : index
}

/** The device fields' keys as issues name them, under `devices[i]`. */
const deviceFieldOf: Readonly<Record<string, string>> = {
  id: "id",
  host: "host",
  port: "port",
  unitId: "unitId",
  deviceInstance: "deviceInstance",
  address: "address",
  network: "network",
  mac: "mac",
  pollIntervalMs: "intervalSeconds"
}

/** The point fields' keys as issues name them, under `devices[i].points[j]`, for each protocol. */
const pointFieldOf = (protocol: EditableProtocol, key: string): string | undefined => {
  switch (key) {
    case "id":
    case "name":
    case "unit":
    case "deadband":
    case "alarmWhen":
    case "writable":
      return key
    case "limits":
      return "limits"
    case "publish":
      return "publish"
    case "scaling":
      return "scale"
    case "address":
      return protocol === "modbus-tcp" ? "register" : undefined
    case "table":
    case "dataType":
    case "byteOrder":
    case "objectType":
    case "instance":
      return key
    default:
      return undefined
  }
}

/** Issues by field: the device's (`host`), each point's by its key (`p3`), and what the form has no field for. */
export interface DeviceIssues {
  readonly device: Readonly<Record<string, ReadonlyArray<string>>>
  readonly points: Readonly<Record<string, Readonly<Record<string, ReadonlyArray<string>>>>>
  /** About this device, but no field of the form (a writable point's limits, a key added by hand). */
  readonly other: ReadonlyArray<string>
  /** About the rest of the file, which this form does not change. */
  readonly elsewhere: ReadonlyArray<string>
}

const pathText = (path: ConfigIssue["path"]) => path.join(".")

/** The check's issues for the device at `index` of the candidate, by field of `draft`. */
export const deviceIssues = (issues: ReadonlyArray<ConfigIssue>, index: number, draft: DeviceDraft): DeviceIssues => {
  const device: Record<string, Array<string>> = {}
  const points: Record<string, Record<string, Array<string>>> = {}
  const other: Array<string> = []
  const elsewhere: Array<string> = []
  for (const issue of issues) {
    const [section, position, key, pointIndex, pointKey] = issue.path
    if (section !== "devices" || position !== index) {
      elsewhere.push(issue.path.length === 0 ? issue.message : `${pathText(issue.path)}: ${issue.message}`)
      continue
    }
    if (key === "points" && typeof pointIndex === "number") {
      const point = draft.points[pointIndex]
      const field = typeof pointKey === "string" ? pointFieldOf(draft.protocol, pointKey) : undefined
      if (point !== undefined && field !== undefined) {
        ;((points[point.key] ??= {})[field] ??= []).push(issue.message)
        continue
      }
      if (point !== undefined && pointKey === undefined) {
        ;((points[point.key] ??= {})["name"] ??= []).push(issue.message)
        continue
      }
    }
    const field = typeof key === "string" ? deviceFieldOf[key] : undefined
    if (field !== undefined) (device[field] ??= []).push(issue.message)
    else if (key === "points" && pointIndex === undefined) (device["points"] ??= []).push(issue.message)
    else other.push(`${pathText(issue.path.slice(2))}: ${issue.message}`)
  }
  return { device, points, other, elsewhere }
}

/** The fields a person typed in or chose: `device:host`, `<point key>:register`. */
export type Touched = ReadonlySet<string>

export const touchedKey = (scope: string, field: string) => `${scope}:${field}`

/** The fields touched by a change of `field` in `scope`: a name also touches the id that follows it. */
export const touching = (touched: Touched, scope: string, field: string, autoId: boolean): Touched => {
  const next = new Set(touched)
  next.add(touchedKey(scope, field))
  if (field === "name" && autoId) next.add(touchedKey(scope, "id"))
  return next
}

/**
 * Fields chosen from a list (or a button): a choice is made at once, so its issues may show at once. A field typed
 * into shows its issues once it is left (`fieldLeft`), not while the first characters are typed.
 */
const chosenFields = new Set(["table", "dataType", "byteOrder", "objectType", "publish", "alarmWhen", "writable"])

export const isChosenField = (field: string) => chosenFields.has(field)

/**
 * The scope and field of a form element the person left, from its element id: `device-host` is the device's host,
 * `point-p3-register` point p3's register. The interval's element is the device's `intervalSeconds`, and both limits
 * count as the point's `limits`.
 */
export const fieldLeft = (elementId: string): { readonly scope: string; readonly field: string } | undefined => {
  const device = /^device-(\w+)$/.exec(elementId)
  if (device?.[1] !== undefined)
    return { scope: "device", field: device[1] === "interval" ? "intervalSeconds" : device[1] }
  const point = /^point-(p\d+)-(\w+)$/.exec(elementId)
  if (point?.[1] === undefined || point[2] === undefined) return undefined
  return { scope: point[1], field: point[2].startsWith("limit") ? "limits" : point[2] }
}

/** A field key that stands for every field of a scope: a test or a save asked for them all. */
const EVERY_FIELD = "*"

/**
 * Every field of the device and of each point it has now, as touched: a test or a save asked for all of them. A point
 * added after that is new again, and stays quiet until its own fields are left or the next test or save.
 */
export const touchingAll = (touched: Touched, draft: DeviceDraft): Touched => {
  const next = new Set(touched)
  next.add(touchedKey("device", EVERY_FIELD))
  for (const point of draft.points) next.add(touchedKey(point.key, EVERY_FIELD))
  return next
}

/**
 * The issues to show under the fields: every one of a device or point the file has already, but of a new one only
 * those of the fields a person has left (blur) or chose, and all of a scope once a test or a save asked for them
 * (`touchingAll`), or of every scope when `all`. A new point does not flash red about an id still being derived or an
 * address not typed yet. `quiet` says whether any were held back, so the page can say why Save waits.
 */
export const visibleIssues = (
  issues: DeviceIssues,
  draft: DeviceDraft,
  touched: Touched,
  all: boolean
): DeviceIssues & { readonly quiet: boolean } => {
  if (all) return { ...issues, quiet: false }
  let quiet = false
  const keep = (scope: string, isNew: boolean, byField: Readonly<Record<string, ReadonlyArray<string>>>) =>
    isNew
      ? Object.fromEntries(
          Object.entries(byField).filter(([field]) => {
            const shown = touched.has(touchedKey(scope, field)) || touched.has(touchedKey(scope, EVERY_FIELD))
            if (!shown) quiet = true
            return shown
          })
        )
      : byField
  const device = keep("device", draft.original === undefined, issues.device)
  const points = Object.fromEntries(
    draft.points.map((point) => [
      point.key,
      keep(point.key, point.original === undefined, issues.points[point.key] ?? {})
    ])
  )
  return { ...issues, device, points, quiet }
}

/** Whether there is anything to say under a field. */
export const hasIssues = (issues: DeviceIssues) =>
  Object.keys(issues.device).length > 0 ||
  Object.keys(issues.points).length > 0 ||
  issues.other.length > 0 ||
  issues.elsewhere.length > 0

/** Whether the form differs from the file's device (always, for a new one). */
export const isDeviceChanged = (draft: DeviceDraft) => {
  if (draft.original === undefined) return true
  return JSON.stringify(deviceJson(draft)) !== JSON.stringify(draft.original)
}

/** The Modbus tables, as people name them. */
export const tables = [
  { value: "holding", label: "Holding register" },
  { value: "input", label: "Input register" },
  { value: "coil", label: "Coil" },
  { value: "discrete", label: "Discrete input" }
] as const

export const dataTypes = [
  "float32",
  "int16",
  "uint16",
  "int32",
  "uint32",
  "int64",
  "uint64",
  "float64",
  "bool"
] as const

export const byteOrders = [
  { value: "ABCD", label: "ABCD (high word first)" },
  { value: "CDAB", label: "CDAB (low word first)" },
  { value: "BADC", label: "BADC (bytes swapped)" },
  { value: "DCBA", label: "DCBA (little-endian)" }
] as const

/** BACnet object types a point is usually read from; any other is typed in the file. */
export const objectTypes = [
  "analog-input",
  "analog-output",
  "analog-value",
  "binary-input",
  "binary-output",
  "binary-value",
  "multi-state-input",
  "multi-state-output",
  "multi-state-value",
  "integer-value",
  "large-analog-value",
  "positive-integer-value"
] as const

export const publishModes: ReadonlyArray<{ readonly value: PublishMode; readonly label: string }> = [
  { value: "", label: "Every read (default)" },
  { value: "change", label: "On change" },
  { value: "sample", label: "Latest, every n seconds" },
  { value: "aggregate", label: "Min, max, average every n seconds" }
]

/** Whether a point's value is true or false: a coil, a discrete input or a register bit, or a binary object. */
export const isBoolean = (protocol: EditableProtocol, point: PointDraft) =>
  protocol === "modbus-tcp"
    ? point.table === "coil" || point.table === "discrete" || point.dataType === "bool"
    : point.objectType.startsWith("binary-")

/**
 * Whether commands could write the point at all, as the gateway's schema allows: a holding register or a coil, or
 * a BACnet object. Inputs are read-only.
 */
export const canWrite = (protocol: EditableProtocol, point: PointDraft) =>
  protocol === "modbus-tcp" ? point.table === "holding" || point.table === "coil" : !point.objectType.endsWith("-input")

/** Whether a writable point needs limits: every numeric one (there is no unlimited write); a boolean has none. */
export const takesLimits = (protocol: EditableProtocol, point: PointDraft) => !isBoolean(protocol, point)

export const alarmChoices: ReadonlyArray<{ readonly value: AlarmWhenChoice; readonly label: string }> = [
  { value: "", label: "Not an alarm" },
  { value: "on", label: "Alarm when on (true, 1)" },
  { value: "off", label: "Alarm when off (false, 0)" }
]

/**
 * What the Address field says for a table: the address is counted from 0, and a register map's 5- or 6-digit
 * numbers carry the table in their first digit (Modbus Application Protocol 1.1b3, 4.4: each table starts at 1 in
 * that numbering, so its first entry is address 0).
 */
export const registerHint = (table: string) => {
  switch (table) {
    case "coil":
      return "Counted from 0: 00001 in a register map is 0."
    case "discrete":
      return "Counted from 0: 10001 in a register map is 0."
    case "input":
      return "Counted from 0: 30001 in a register map is 0, 30101 is 100."
    default:
      return "Counted from 0: 40001 in a register map is 0, 40101 is 100."
  }
}

/** Whether a point has a unit to show: a bit (a coil, a discrete input, a binary object, a bool) has none. */
export const takesUnit = (protocol: EditableProtocol, point: PointDraft) => !isBoolean(protocol, point)

/** A slug as the gateway takes an id (packages/core Point.ts `Slug`). */
const isSlug = (typed: string) => /^[a-z0-9][a-z0-9_-]*$/.test(typed) && typed.length <= 64

/**
 * The device as a test reads it. Reading needs the host or instance and the points, not the device's id, so an id
 * still being typed (empty, or not a slug yet) is replaced by a valid one for the test: the test runs, and the id's
 * own issue stays under its field for the save.
 */
export const forTest = (draft: DeviceDraft): DeviceDraft =>
  isSlug(draft.id.trim()) ? draft : { ...draft, id: slugify(draft.id) || "new-device" }

/** Whether a Modbus point reads bits (a coil or discrete input), which have no type, byte order or scaling. */
export const readsBits = (point: PointDraft) => point.table === "coil" || point.table === "discrete"

/** A short line for a point in a list: where it is read from. */
export const pointSource = (protocol: EditableProtocol, point: PointDraft) =>
  protocol === "modbus-tcp"
    ? `${tables.find((table) => table.value === point.table)?.label ?? point.table} ${point.register || "?"}${readsBits(point) ? "" : `, ${point.dataType || "?"}`}`
    : `${point.objectType || "?"} ${point.instance || "?"}`

/** A discovered object's key in a pick list: its type and instance. */
export const objectKey = (object: Pick<DiscoveredObject, "objectType" | "instance">) =>
  `${object.objectType}:${object.instance}`

/**
 * Whether a discovered object is ticked to start with: inputs and values, which are what a gateway reads; outputs,
 * which something drives, and objects the gateway reads already, are left for a person to pick.
 */
export const pickedByDefault = (object: DiscoveredObject) =>
  !object.configured && (object.objectType.endsWith("-input") || object.objectType.endsWith("-value"))

/**
 * A new BACnet device for the form from a discovered one: its instance and address, an id from its name, and a point
 * for each object picked, with the name and unit the device gave, read and sent as discover drafts it (states on
 * change, measurements read every 10 s and sent once a minute). Nothing is writable: that is a decision for later.
 */
export const discoveredDevice = (found: DiscoveredObjects, picked: ReadonlySet<string>): DeviceDraft => ({
  ...newDevice("bacnet-ip"),
  id: found.id,
  autoId: false,
  deviceInstance: String(found.instance),
  address: found.address,
  intervalSeconds: seconds(found.pollIntervalMs),
  points: found.objects
    .filter((object) => picked.has(objectKey(object)))
    .map((object) => ({
      ...newPoint("bacnet-ip"),
      name: object.name,
      id: object.id,
      autoId: false,
      unit: unitShown(object.unit ?? ""),
      objectType: object.objectType,
      instance: String(object.instance),
      description: object.description ?? "",
      publish: object.publish?.mode ?? "",
      publishSeconds: seconds(object.publish?.intervalMs)
    }))
})

/**
 * A unit a Modbus scan found as the form's new device: the draft the gateway made for it (its profile's points, or
 * one placeholder point when its model is not `known`), with the id it suggests. Undefined for a draft the form
 * does not read.
 */
export const scannedDevice = (device: unknown, known: boolean): DeviceDraft | undefined => {
  const draft = deviceDraft(device)
  if (draft === undefined || draft.protocol !== "modbus-tcp") return undefined
  // A placeholder's id follows the name it is given, as a new point's does: it is there to be replaced.
  const points = known ? draft.points : draft.points.map((point) => ({ ...point, autoId: true }))
  return { ...draft, points, original: undefined }
}

/** Points the form draws at first, and adds with each "Show more": a form of fields per point is some 100 elements. */
export const POINT_PAGE = 25

/**
 * Which points the form draws, by position: the first `limit` of those whose name, id or source holds every word of
 * `query`, and every point with an issue shown, wherever it is and whatever the search, so Save never names a
 * problem the form hides, and those in `always`. A device read from a discovery or a points list can have hundreds of points; drawn all at
 * once, every key stroke redraws them. `matching` is how many the search finds, `hidden` how many of them are not
 * drawn.
 */
export const shownPoints = (
  protocol: EditableProtocol,
  points: ReadonlyArray<PointDraft>,
  issues: Readonly<Record<string, Readonly<Record<string, ReadonlyArray<string>>>>>,
  query: string,
  limit: number,
  /** Points drawn whatever the search and the limit: those added in this form, so a new one shows at once. */
  always: ReadonlySet<string> = new Set()
): { readonly positions: ReadonlyArray<number>; readonly matching: number; readonly hidden: number } => {
  const positions: Array<number> = []
  let matching = 0
  let drawn = 0
  points.forEach((point, position) => {
    const matches = matchesWords(`${point.name} ${point.id} ${pointSource(protocol, point)}`, query)
    const inPage = matches && matching < limit
    if (matches) matching++
    if (inPage) drawn++
    else if (matches && (always.has(point.key) || Object.keys(issues[point.key] ?? {}).length > 0)) drawn++
    if (inPage || always.has(point.key) || Object.keys(issues[point.key] ?? {}).length > 0) positions.push(position)
  })
  return { positions, matching, hidden: matching - drawn }
}
