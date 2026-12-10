/**
 * The Modbus demo room of `simulate modbus` (SimulateModbus.ts) as data: its points, the points list rows that
 * import it, and the marker it identifies itself by, so `discover modbus` (ModbusDiscover.ts) can name it and draft
 * its real rows instead of a placeholder. Pure; no I/O.
 *
 * The marker: input registers 1000-1007 hold `DEMO_ROOM_MARKER`, 16 ASCII characters, two to a register with the
 * first in the high byte, and input register 1008 the register map's version, `DEMO_ROOM_MAP_VERSION`. A unit that
 * answers that block with anything else is not the demo room, or a version of it whose rows this release does not
 * know.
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

/** The first input register of the marker, well away from the points. */
export const DEMO_ROOM_MARKER_ADDRESS = 1000

/** What the marker spells: 16 ASCII characters, in 8 registers. */
export const DEMO_ROOM_MARKER = "ot-gateway room "

/** The register map's version, in the register after the marker; another version is not recognized. */
export const DEMO_ROOM_MAP_VERSION = 1

/** Registers one read of the marker block asks for: the marker and the version. */
export const DEMO_ROOM_MARKER_QUANTITY = DEMO_ROOM_MARKER.length / 2 + 1

/** The block's registers, as the device holds them from `DEMO_ROOM_MARKER_ADDRESS` on. */
export const demoRoomMarkerRegisters = (): ReadonlyArray<number> => [
  ...Array.from(
    { length: DEMO_ROOM_MARKER.length / 2 },
    (_, index) => DEMO_ROOM_MARKER.charCodeAt(index * 2) * 256 + DEMO_ROOM_MARKER.charCodeAt(index * 2 + 1)
  ),
  DEMO_ROOM_MAP_VERSION
]

/** Whether registers read from the marker block are the demo room's, of the map version this release knows. */
export const isDemoRoomMarker = (registers: ReadonlyArray<number>): boolean => {
  const expected = demoRoomMarkerRegisters()
  return registers.length === expected.length && registers.every((value, index) => value === expected[index])
}

/**
 * A demo room's name in a draft: `MODBUS_ROOM_DEVICE` when it is the only one found, as `simulate modbus
 * --points-list` names it; with others, every one by `where` (its address and unit id), so ids never collide and do
 * not depend on the order the rooms were found in.
 */
export const demoRoomName = (where: string | undefined) =>
  where === undefined ? MODBUS_ROOM_DEVICE : `${MODBUS_ROOM_DEVICE} ${where}`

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
