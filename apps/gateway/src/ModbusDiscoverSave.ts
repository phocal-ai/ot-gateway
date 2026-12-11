/**
 * `discover modbus --save`: what a Modbus scan saves into the config, as `discover --save` does for BACnet. Every unit
 * that answered with a register is drafted as a device (the demo room with its five points, any other unit with one
 * placeholder point), and the selection picks among them. `all` takes the units whose points are known, the demo
 * rooms: a placeholder reads register 0 as a number nobody named, which would go to the broker as if it meant
 * something. A placeholder is saved only when its id is named. A unit the config reads already (the same host, port
 * and unit id) is left as it is.
 */
import type { GatewayConfig } from "@ot-gateway/core"
import { Effect, Result } from "effect"
import { endpointText } from "@ot-gateway/modbus"
import { deviceName, foundUnits, type FoundUnit, MODBUS_PORT, modbusDraftPointsList } from "./ModbusDiscover.ts"
import type { LanInterface } from "./Networks.ts"
import { devicesFromPointsList, type PointsListDevice } from "./PointsList.ts"

/** A unit the scan found with a register it reads, drafted as the device a save adds. */
export interface ModbusDraft {
  readonly unit: FoundUnit
  readonly device: PointsListDevice
  /** Its points are known (the demo room), so `all` saves it. */
  readonly known: boolean
  /** The config's id of the device that reads this unit already, when one does. */
  readonly configured: string | undefined
}

/** The network of `address` with `prefix` bits, as `a.b.c.d/prefix`. */
const networkOf = (address: string, prefix: number) => {
  const value = address.split(".").reduce((total, octet) => total * 256 + Number(octet), 0)
  const size = 2 ** (32 - prefix)
  const network = Math.floor(value / size) * size
  return `${[24, 16, 8, 0].map((shift) => Math.floor(network / 2 ** shift) % 256).join(".")}/${prefix}`
}

/**
 * The networks a scan without a range asks: each LAN of this machine (no direct cable, whose 169.254 network holds
 * 65,534 addresses, and no VPN, which `lanInterfaces` leaves out), whole when it is a /22 or smaller and its own /24
 * otherwise. Undefined when this machine is on no LAN.
 */
export const defaultModbusRange = (lans: ReadonlyArray<Pick<LanInterface, "address" | "prefix" | "kind">>) => {
  const ranges = lans
    .filter((lan) => lan.kind === "lan")
    .map((lan) => networkOf(lan.address, lan.prefix >= 22 ? lan.prefix : 24))
  const unique = [...new Set(ranges)]
  return unique.length === 0 ? undefined : unique.join(",")
}

/** The config's Modbus device that reads `unit` already: the same host, port and unit id. */
const configuredId = (config: GatewayConfig, unit: FoundUnit) =>
  config.devices.find(
    (device) =>
      device.protocol === "modbus-tcp" &&
      device.host === unit.host &&
      (device.port ?? MODBUS_PORT) === unit.port &&
      (device.unitId ?? 1) === unit.unitId
  )?.id

/**
 * Each unit of the scan that read a register, drafted on its own so a device's id follows its unit. Ids the config
 * has are not taken here: the save gives a device whose id is taken by another one the next free id.
 */
export const modbusDrafts = Effect.fn("modbusDrafts")(function* (
  report: Parameters<typeof foundUnits>[0],
  config: GatewayConfig
) {
  const readable = foundUnits(report).filter((unit) => unit.table !== undefined || unit.demoRoom !== undefined)
  const drafts: Array<ModbusDraft> = []
  const taken = new Set<string>()
  for (const unit of readable) {
    const [device] = yield* devicesFromPointsList(modbusDraftPointsList([unit]))
    if (device === undefined) continue
    // Two units drafted with one id (two placeholders of one address on other ports): the second gets -2.
    let id = device.id
    for (let n = 2; taken.has(id); n++) id = `${device.id}-${n}`
    taken.add(id)
    drafts.push({
      unit,
      device: { ...device, id },
      known: unit.demoRoom !== undefined,
      configured: configuredId(config, unit)
    })
  }
  return drafts
})

/** What a save takes: the drafts picked, the config's devices left as they are, and what `all` left out. */
export interface ModbusSelection {
  readonly picked: ReadonlyArray<ModbusDraft>
  readonly unchanged: ReadonlyArray<string>
  readonly leftOut: ReadonlyArray<ModbusDraft>
}

/**
 * The drafts `selection` names: `all` (every unit whose points are known), or device ids separated by commas, as
 * the scan lists them. A name that matches no draft fails, so nothing is saved by a typo.
 */
export const selectModbusDrafts = (
  drafts: ReadonlyArray<ModbusDraft>,
  selection: string
): Result.Result<ModbusSelection, string> => {
  const wanted = selection
    .split(",")
    .map((each) => each.trim())
    .filter((each) => each !== "")
  if (wanted.length === 0) return Result.fail("--save takes all, or device ids separated by commas")
  const fresh = drafts.filter((draft) => draft.configured === undefined)
  if (wanted.length === 1 && wanted[0] === "all") {
    return Result.succeed({
      picked: fresh.filter((draft) => draft.known),
      unchanged: drafts.flatMap((draft) => (draft.configured === undefined ? [] : [draft.configured])),
      leftOut: fresh.filter((draft) => !draft.known)
    })
  }
  const picked: Array<ModbusDraft> = []
  const unchanged: Array<string> = []
  const unknown: Array<string> = []
  for (const each of wanted) {
    const draft = drafts.find((one) => one.device.id === each || one.configured === each)
    if (draft === undefined) unknown.push(each)
    else if (draft.configured !== undefined) {
      if (!unchanged.includes(draft.configured)) unchanged.push(draft.configured)
    } else if (!picked.includes(draft)) picked.push(draft)
  }
  if (unknown.length > 0) {
    const available =
      fresh.map((draft) => `${draft.device.id} (${endpointText(draft.unit)} unit ${draft.unit.unitId})`).join(", ") ||
      "none"
    return Result.fail(`no unit found as ${unknown.join(", ")}; found: ${available}`)
  }
  return Result.succeed({ picked, unchanged, leftOut: [] })
}

/** One draft as the save's report lists it. */
export const draftOverview = (draft: ModbusDraft, saved: boolean) => ({
  id: draft.configured ?? draft.device.id,
  name: draft.unit.demoRoom ?? deviceName(draft.unit),
  endpoint: endpointText(draft.unit),
  host: draft.unit.host,
  port: draft.unit.port,
  unitId: draft.unit.unitId,
  demoRoom: draft.unit.demoRoom ?? null,
  points: draft.device.points.length,
  known: draft.known,
  inConfig: saved || draft.configured !== undefined
})
