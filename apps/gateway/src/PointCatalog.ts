/**
 * The points page's catalog (`GET /api/points`): every configured point with
 * its topic, where it is read, how its values go out and its semantics. Pure
 * and taken from the config alone, so the gateway builds it once.
 */
import type { PointCatalog, PointInfo } from "@ot-gateway/api"
import {
  type AnyPoint,
  type BacnetPoint,
  covPointIds,
  type Device,
  deviceReadIntervalMs,
  equipOfPoints,
  everyRead,
  type GatewayConfig,
  type ModbusPoint,
  pointTopic,
  type Publish,
  publishOf,
  readIntervalMs,
  type SimulatedPoint,
  topicPrefixOf,
  writeKind
} from "@ot-gateway/core"

/** 60000 → "1 min", 900000 → "15 min", 3600000 → "1 h": publish intervals divide a day, so these stay whole. */
export const durationLabel = (ms: number) => {
  if (ms < 60_000) return `${Number((ms / 1000).toFixed(1))} s`
  if (ms < 3_600_000) return `${Number((ms / 60_000).toFixed(1))} min`
  return `${Number((ms / 3_600_000).toFixed(1))} h`
}

/**
 * How a device's points go out (`publishOf`), each distinct setting once, in the order it first appears: two points
 * with the same mode and another interval or deadband are two. One entry when all points agree; the device's own
 * setting for one without points.
 */
export const publishModesOf = (device: {
  readonly publish?: Publish | undefined
  readonly points: ReadonlyArray<{ readonly publish?: Publish; readonly deadband?: number }>
}): ReadonlyArray<Publish> => {
  const seen = new Map<string, Publish>()
  for (const point of device.points) {
    const publish = publishOf(device.publish, point)
    const key = JSON.stringify(publish)
    if (!seen.has(key)) seen.set(key, publish)
  }
  return seen.size === 0 ? [device.publish ?? everyRead] : [...seen.values()]
}

/**
 * A publish mode in a few words, as the page and `ot-gateway messages` show it. A point read on change of value
 * (`cov`, BACnet COV) that sends every read sends each change: "every read" would read as every poll.
 */
export const publishLabel = (publish: Publish, cov = false): string => {
  switch (publish.mode) {
    case "sample":
      return publish.intervalMs === undefined
        ? cov
          ? "on change of value (COV)"
          : "every read"
        : `latest, every ${durationLabel(publish.intervalMs)}`
    case "aggregate":
      return `aggregate every ${durationLabel(publish.intervalMs)}`
    case "change": {
      const change =
        publish.deadband === undefined || publish.deadband === 0 ? "on change" : `on change ≥ ${publish.deadband}`
      return publish.maxSilenceMs === undefined
        ? change
        : `${change}, at least every ${durationLabel(publish.maxSilenceMs)}`
    }
  }
}

/** Where a point is read, in the config's words. */
const modbusSource = (point: ModbusPoint) => {
  const bit = point.bit === undefined ? "" : ` bit ${point.bit}`
  const order = point.table === "holding" || point.table === "input" ? ` ${point.byteOrder}` : ""
  return `${point.table} ${point.address}${bit} · ${point.dataType}${order}`
}

const bacnetSource = (point: BacnetPoint) =>
  `${point.objectType} ${point.instance} · ${point.property}${point.writable ? ` · priority ${point.priority}` : ""}`

const simulatedSource = (point: SimulatedPoint) =>
  point.waveform === "constant"
    ? `constant ${point.min}`
    : point.waveform === "daily"
      ? `daily ${point.min} to ${point.max} · from local midnight`
      : `${point.waveform} ${point.min} to ${point.max} · ${durationLabel(point.periodSeconds * 1000)}`

/** Each point of a device with where it is read. */
const sourcedPoints = (device: Device): ReadonlyArray<readonly [AnyPoint, string]> => {
  switch (device.protocol) {
    case "modbus-tcp":
      return device.points.map((point) => [point, modbusSource(point)] as const)
    case "bacnet-ip":
    case "bacnet-sc":
      return device.points.map((point) => [point, bacnetSource(point)] as const)
    case "simulator":
      return device.points.map((point) => [point, simulatedSource(point)] as const)
  }
}

/** How a point's values are read, as configured; whether a device sends change-of-value notifications shows at run time. */
export const readLabel = (device: Device, cov: ReadonlySet<string>, point: AnyPoint) => {
  const everyMs = pointReadIntervalMs(device, point)
  if (everyMs !== undefined) return `read every ${durationLabel(everyMs)}, on the tick it is sent at`
  const polled = `polled every ${durationLabel(deviceReadIntervalMs(device))}`
  return cov.has(point.id) ? `on change of value where the device supports it, ${polled} otherwise` : polled
}

/** How often `point` is read when that is less often than its device (`readIntervalMs` in core), else `undefined`. */
const pointReadIntervalMs = (device: Device, point: AnyPoint) => {
  const deviceMs = deviceReadIntervalMs(device)
  const everyMs = readIntervalMs(publishOf(device.publish, point), deviceMs)
  return everyMs > deviceMs ? everyMs : undefined
}

export const pointCatalog = (config: GatewayConfig): PointCatalog => ({
  points: config.devices.flatMap((device) => {
    const cov = new Set(covPointIds(device))
    const equipment = equipOfPoints(device)
    return sourcedPoints(device).map(([point, source]): PointInfo => {
      const readEveryMs = pointReadIntervalMs(device, point)
      const semantics = point.semantics
      const equip = equipment.get(point.id)
      return {
        device: device.id,
        id: point.id,
        name: point.name,
        ...(point.description === undefined ? {} : { description: point.description }),
        ...(point.unit === undefined ? {} : { unit: point.unit }),
        writable: point.writable,
        ...(point.writable ? { writeKind: writeKind(device, point) } : {}),
        topic: pointTopic({ prefix: topicPrefixOf(config), device: device.id, point: point.id }),
        source,
        read: readLabel(device, cov, point),
        cov: cov.has(point.id),
        ...(readEveryMs === undefined ? {} : { readIntervalMs: readEveryMs }),
        publish: publishLabel(publishOf(device.publish, point), cov.has(point.id)),
        ...(point.limits === undefined ? {} : { limits: point.limits }),
        ...(point.scaling === undefined ? {} : { scaling: point.scaling }),
        ...(semantics?.brick === undefined ? {} : { brick: semantics.brick }),
        ...(semantics?.haystack === undefined ? {} : { haystack: semantics.haystack }),
        ...(equip === undefined
          ? {}
          : {
              equip: {
                id: equip.id,
                name: equip.name,
                ...(equip.semantics?.brick === undefined ? {} : { brick: equip.semantics.brick }),
                ...(equip.semantics?.haystack === undefined ? {} : { haystack: equip.semantics.haystack })
              }
            }),
        ...(point.alarmWhen === undefined ? {} : { alarmWhen: point.alarmWhen })
      }
    })
  })
})
