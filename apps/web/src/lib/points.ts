/**
 * The points page's pure parts: the catalog from `/api/points`, joined with the live values of `/api/status`,
 * filtered by what the user types and picks. Kept here so they are tested without a browser.
 */
import {
  type DeviceStatus,
  type GatewayStatus,
  MAX_VALUES_PER_REQUEST,
  type PointCatalog,
  type PointInfo,
  type PointReading
} from "@ot-gateway/api"

/** A point's key across the gateway: `device/point`, as in its topic. */
export const pointKey = (point: { readonly device: string; readonly id: string }) => `${point.device}/${point.id}`

/**
 * What a point is called on the page: its name as people read it ("Active power"), or its id when the name is empty.
 * The id (and topic) go under the title, for copying.
 */
export const pointTitle = (point: { readonly id: string; readonly name: string }) => {
  const name = point.name.trim()
  return name === "" ? point.id : name
}

/** Whether the point's title is its id, so the id need not be repeated under it. */
export const titledById = (point: { readonly id: string; readonly name: string }) => pointTitle(point) === point.id

/** What the user filters by; empty strings mean no filter. */
export interface PointFilter {
  readonly query: string
  readonly device: string
}

export const noFilter: PointFilter = { query: "", device: "" }

/**
 * Whether a point matches: every word of the query is found somewhere in its id, name, device, topic, source, unit,
 * Brick class or Haystack tags, or its equipment's id, name or Brick class (case ignored), so "ahu temp" finds the
 * AHU's temperatures.
 */
export const matches = (point: PointInfo, filter: PointFilter) => {
  if (filter.device !== "" && point.device !== filter.device) return false
  return matchesWords(
    [
      point.device,
      point.id,
      point.name,
      point.topic,
      point.source,
      point.unit ?? "",
      point.brick ?? "",
      ...(point.haystack ?? []),
      point.equip?.id ?? "",
      point.equip?.name ?? "",
      point.equip?.brick ?? ""
    ].join(" "),
    filter.query
  )
}

/** Whether every word of `query` is found in `text`, case ignored; an empty query matches everything. */
export const matchesWords = (text: string, query: string) => {
  const words = query
    .toLowerCase()
    .split(/\s+/)
    .filter((word) => word !== "")
  const haystack = text.toLowerCase()
  return words.every((word) => haystack.includes(word))
}

/** A point's last read, as `/api/values` and `/api/status` give it. */
export interface LastRead {
  readonly value?: number | boolean | string
  readonly ts?: number
}

/** A point's live state: its last read (from `/api/values`) and its device's health (from `/api/status`). */
export interface LivePoint {
  readonly value: LastRead | undefined
  readonly device: DeviceStatus | undefined
}

/** The latest status's devices by id. */
export const devicesById = (status: GatewayStatus | undefined): ReadonlyMap<string, DeviceStatus> =>
  new Map((status?.devices ?? []).map((device) => [device.id, device]))

/** Readings by `device/point`, the newest over what was known. */
export const withReadings = (
  known: ReadonlyMap<string, PointReading>,
  readings: ReadonlyArray<PointReading>
): ReadonlyMap<string, PointReading> => {
  const next = new Map(known)
  for (const reading of readings) next.set(`${reading.device}/${reading.point}`, reading)
  return next
}

/** Longest list of keys in one `/api/values` URL: well under the 16 KB a Node server takes for a request line. */
const MAX_KEY_CHARS = 4000

/** Keys split into `/api/values` requests: at most the server's count each, and short enough for a URL. */
export const chunkKeys = (
  keys: ReadonlyArray<string>,
  limits: { readonly maxKeys: number; readonly maxChars: number } = {
    maxKeys: MAX_VALUES_PER_REQUEST,
    maxChars: MAX_KEY_CHARS
  }
): ReadonlyArray<ReadonlyArray<string>> => {
  const chunks: Array<Array<string>> = []
  let chunk: Array<string> = []
  let chars = 0
  for (const key of keys) {
    if (chunk.length > 0 && (chunk.length >= limits.maxKeys || chars + key.length + 1 > limits.maxChars)) {
      chunks.push(chunk)
      chunk = []
      chars = 0
    }
    chunk.push(key)
    chars += key.length + 1
  }
  if (chunk.length > 0) chunks.push(chunk)
  return chunks
}

/** The filter as URL query parameters, so a filtered view can be linked; defaults are left out. */
export const filterToSearch = (filter: PointFilter, open: string | undefined) => {
  const params = new URLSearchParams()
  if (filter.query !== "") params.set("q", filter.query)
  if (filter.device !== "") params.set("device", filter.device)
  if (open !== undefined) params.set("point", open)
  const search = params.toString()
  return search === "" ? "" : `?${search}`
}

/** The filter and the open point from a URL's query; unknown devices and points are dropped by the caller. */
export const filterFromSearch = (search: string): { readonly filter: PointFilter; readonly open?: string } => {
  const params = new URLSearchParams(search)
  const open = params.get("point")
  return {
    filter: {
      query: params.get("q") ?? "",
      device: params.get("device") ?? ""
    },
    ...(open === null ? {} : { open })
  }
}

/** The devices of a catalog, in config order, each once with how many points it has. */
export const devicesOf = (catalog: PointCatalog): ReadonlyArray<{ readonly id: string; readonly points: number }> => {
  const counts = new Map<string, number>()
  for (const point of catalog.points) counts.set(point.device, (counts.get(point.device) ?? 0) + 1)
  return [...counts].map(([id, points]) => ({ id, points }))
}

/** A point's equipment, as the catalog names it: one of its device's, or the device itself. */
export type PointEquip = NonNullable<PointInfo["equip"]>

/** A line of the points list: a point (`index` is its place among the points), or the equipment heading above its points. */
export type ListItem =
  | { readonly kind: "point"; readonly point: PointInfo; readonly index: number }
  | { readonly kind: "equipment"; readonly device: string; readonly equip: PointEquip; readonly points: number }

/** Whether a device's points are grouped: it lists equipment, so some point names equipment other than the device. */
const groupedDevices = (points: ReadonlyArray<PointInfo>) =>
  new Set(
    points.flatMap((point) => (point.equip !== undefined && point.equip.id !== point.device ? [point.device] : []))
  )

/**
 * The points as the list shows them: within a device that runs several pieces of equipment, its points under a
 * heading for each, in the order the equipment first appears; devices and the points of one piece in config order.
 * `points` are the points in that order (what ↑/↓ and the panel step through), `items` the lines with the headings,
 * and `itemOf` each point's line.
 */
export const groupByEquipment = (
  found: ReadonlyArray<PointInfo>
): {
  readonly points: ReadonlyArray<PointInfo>
  readonly items: ReadonlyArray<ListItem>
  readonly itemOf: ReadonlyArray<number>
} => {
  const grouped = groupedDevices(found)
  if (grouped.size === 0) {
    return {
      points: found,
      items: found.map((point, index) => ({ kind: "point", point, index })),
      itemOf: found.map((_, index) => index)
    }
  }
  // Each device's points, by equipment in the order first seen; devices in the order first seen.
  const byDevice = new Map<string, Map<string, Array<PointInfo>>>()
  for (const point of found) {
    const pieces = byDevice.get(point.device) ?? new Map<string, Array<PointInfo>>()
    byDevice.set(point.device, pieces)
    const key = grouped.has(point.device) ? (point.equip?.id ?? point.device) : ""
    pieces.set(key, [...(pieces.get(key) ?? []), point])
  }
  const points: Array<PointInfo> = []
  const items: Array<ListItem> = []
  const itemOf: Array<number> = []
  for (const [device, pieces] of byDevice) {
    for (const [key, own] of pieces) {
      const equip = own[0]?.equip
      if (key !== "" && equip !== undefined) items.push({ kind: "equipment", device, equip, points: own.length })
      for (const point of own) {
        itemOf.push(items.length)
        items.push({ kind: "point", point, index: points.length })
        points.push(point)
      }
    }
  }
  return { points, items, itemOf }
}
