/** How the Modbus scan's panel words a unit that answered (components/modbus-scan-panel.tsx). */
import type { FoundModbusUnit } from "@ot-gateway/api"

/** Where a unit is: `192.168.1.20, unit 1`, with the port when it is not 502. */
export const unitWhere = (unit: Pick<FoundModbusUnit, "host" | "port" | "unitId">) =>
  `${unit.host}${unit.port === 502 ? "" : `:${unit.port}`}, unit ${unit.unitId}`

/** What the scan knows about a unit, in a line. */
export const unitFacts = (unit: FoundModbusUnit) =>
  [
    unitWhere(unit),
    ...(unit.identity === undefined ? [] : [unit.identity]),
    ...(unit.configured === undefined ? [] : [`on this gateway as ${unit.configured}`])
  ].join(" · ")
