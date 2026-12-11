/**
 * The Modbus demo room of `simulate modbus` (SimulateModbus.ts) as data: its points, the points list rows that
 * import it, and what it says it is to Read Device Identification, which the library profile of the room names, so
 * `discover modbus` (ModbusDiscover.ts) recognizes it as it would a real meter. Pure; no I/O.
 */
import type { ModbusPoint } from "@ot-gateway/core"
import { toCsv } from "./Csv.ts"
import { DRAFT_POLL_INTERVAL_MS, DRAFT_PUBLISH_INTERVAL_MS } from "./PublishDefaults.ts"

const point = (
  id: string,
  name: string,
  table: ModbusPoint["table"],
  address: number,
  dataType: ModbusPoint["dataType"]
): ModbusPoint => ({ id, name, writable: false, table, address, dataType, byteOrder: "ABCD" })

/** The device's points, with the ids `discover` gives the BACnet room's objects. */
export const MODBUS_ROOM = {
  temperature: point("room-temperature", "Room temperature", "input", 0, "float32"),
  setpoint: point("temperature-setpoint", "Temperature setpoint", "holding", 0, "float32"),
  heating: point("heating", "Heating", "discrete", 0, "bool"),
  power: point("heating-power", "Heating power", "input", 2, "float32"),
  energy: point("heating-energy", "Heating energy", "input", 4, "float32")
} as const

/**
 * The device's name in its points list, so its id (`demo-room-modbus`) does not collide with the BACnet room's
 * (`demo-room`, as `discover` names it) when both are demonstrated in one gateway.
 */
export const MODBUS_ROOM_DEVICE = "Demo room Modbus"

/**
 * What the room answers to Read Device Identification (FC 43 / MEI 0x0E): its vendor name and product code, which
 * the library profile `ot-gateway-demo-room` names (profiles/ot-gateway-demo-room.json), so `discover modbus`
 * recognizes it the way it recognizes any device whose model has a profile, and its revision, the register map's.
 */
export const DEMO_ROOM_IDENTITY = { vendorName: "ot-gateway", productCode: "demo-room", revision: "1" } as const

/** The library profile of the room. */
export const DEMO_ROOM_PROFILE = "ot-gateway-demo-room"

/** The points list columns of the room's rows, in the schema's order. */
export const MODBUS_ROOM_COLUMNS = [
  "device",
  "point",
  "unit",
  "interval_s",
  "publish",
  "publish_s",
  "host",
  "port",
  "unit_id",
  "register",
  "table",
  "type"
] as const

/**
 * The rows that import the room at `host` as `device`: the BACnet room's point names, ids and units, and the
 * publishing `discover` drafts for it (measurements read every 10 s and sent once a minute, the counter as its
 * reading at the minute, the setpoint and the heating when they change). Nothing is writable, as from discover.
 */
export const modbusRoomRows = (
  device: string,
  host: string,
  port: number,
  unitId: number
): ReadonlyArray<ReadonlyArray<string>> => {
  const interval = String(DRAFT_POLL_INTERVAL_MS / 1000)
  const minute = String(DRAFT_PUBLISH_INTERVAL_MS / 1000)
  const row = (roomPoint: ModbusPoint, unit: string, publish: string, publishSeconds: string) => [
    device,
    roomPoint.name,
    unit,
    interval,
    publish,
    publishSeconds,
    host,
    String(port),
    String(unitId),
    String(roomPoint.address),
    roomPoint.table,
    roomPoint.dataType
  ]
  return [
    row(MODBUS_ROOM.temperature, "°C", "aggregate", minute),
    row(MODBUS_ROOM.setpoint, "°C", "change", ""),
    row(MODBUS_ROOM.heating, "", "change", ""),
    row(MODBUS_ROOM.power, "kW", "aggregate", minute),
    row(MODBUS_ROOM.energy, "kWh", "sample", minute)
  ]
}

/** The points list that imports the room at `host` as `MODBUS_ROOM_DEVICE`. */
export const modbusRoomPointsList = (host: string, port: number, unitId: number): string =>
  toCsv([MODBUS_ROOM_COLUMNS, ...modbusRoomRows(MODBUS_ROOM_DEVICE, host, port, unitId)])
