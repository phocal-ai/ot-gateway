/**
 * `discover modbus --save`: what a Modbus scan saves into the config, as `discover --save` does for BACnet. A BACnet
 * device lists its own points; a Modbus device's come from a profile, its model's register map, which the scan finds
 * by what the device says it is or `--profile` names. Every unit that answered is drafted as a device (with its
 * profile's points, or one placeholder point), and the selection picks among them. `all` takes the units whose points
 * are known, the ones with a profile: a placeholder reads register 0 as a number nobody named, which would go to the
 * broker as if it meant something. A placeholder is saved only when its id is named. A unit the config reads already
 * (the same host, port and unit id) is left as it is.
 */
import type { GatewayConfig } from "@ot-gateway/core"
import { Effect, Result } from "effect"
import { endpointText } from "@ot-gateway/modbus"
import {
  draftIds,
  foundUnits,
  type FoundUnit,
  MAX_HOSTS,
  MODBUS_PORT,
  modbusDraftPointsList
} from "./ModbusDiscover.ts"
import type { LanInterface } from "./Networks.ts"
import { devicesFromPointsList, type PointsListDevice } from "./PointsList.ts"

/** A unit the scan found with a register it reads, drafted as the device a save adds. */
export interface ModbusDraft {
  readonly unit: FoundUnit
  readonly device: PointsListDevice
  /** Its points are known (it has a profile), so `all` saves it. */
  readonly known: boolean
  /** The config's id of the device that reads this unit already, when one does. */
  readonly configured: string | undefined
  /**
   * A later unit of an address whose unit ids all answered alike: maybe the first one's device again, which ignores
   * the unit id. `all` leaves it out; its id saves it, for meters behind a gateway that do read alike.
   */
  readonly alike: boolean
}

/** The network of `address` with `prefix` bits, as `a.b.c.d/prefix`. */
const networkOf = (address: string, prefix: number) => {
  const value = address.split(".").reduce((total, octet) => total * 256 + Number(octet), 0)
  const size = 2 ** (32 - prefix)
  const network = Math.floor(value / size) * size
  return `${[24, 16, 8, 0].map((shift) => Math.floor(network / 2 ** shift) % 256).join(".")}/${prefix}`
}

/** The addresses `ranges` (each `a.b.c.d/prefix`) hold together. */
const rangeSize = (ranges: ReadonlyArray<string>) =>
  ranges.reduce((total, range) => total + 2 ** (32 - Number(range.split("/")[1] ?? 32)), 0)

/**
 * The networks a scan without a range asks: each LAN of this machine (no direct cable, whose 169.254 network holds
 * 65,534 addresses, and no VPN, which `lanInterfaces` leaves out), whole when it is a /22 or smaller and its own /24
 * otherwise, within the MAX_HOSTS addresses one scan asks. Undefined when this machine is on no LAN.
 */
export const defaultModbusRange = (lans: ReadonlyArray<Pick<LanInterface, "address" | "prefix" | "kind">>) => {
  const onLan = lans.filter((lan) => lan.kind === "lan")
  const networks = (whole: boolean) => [
    ...new Set(onLan.map((lan) => networkOf(lan.address, whole && lan.prefix >= 22 ? lan.prefix : 24)))
  ]
  // One scan asks at most MAX_HOSTS addresses: networks that together hold more are each asked by their own /24,
  // and past that the first ones only (wired before Wi-Fi, as lanInterfaces orders them).
  const whole = networks(true)
  const ranges = rangeSize(whole) <= MAX_HOSTS ? whole : networks(false)
  const kept = ranges.filter((_, index) => rangeSize(ranges.slice(0, index + 1)) <= MAX_HOSTS)
  return kept.length === 0 ? undefined : kept.join(",")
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
  const units = foundUnits(report)
  const ids = draftIds(units)
  const alike = new Set(report.hosts.flatMap((host) => (host.anyUnitId ? host.units.slice(1) : [])))
  const drafts: Array<ModbusDraft> = []
  for (const [index, unit] of units.entries()) {
    // A unit that refused both reads and has no profile has no register to read yet.
    if (unit.table === undefined && unit.profile === undefined) continue
    const [device] = yield* devicesFromPointsList(modbusDraftPointsList([unit]))
    if (device === undefined) continue
    drafts.push({
      unit,
      device: { ...device, id: ids[index] ?? device.id },
      known: unit.profile !== undefined,
      configured: configuredId(config, unit),
      alike: alike.has(unit)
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

/** A draft's name in `--save` tied to where it answered: `meter@10.0.0.21:502/1`. */
export const pinnedDraft = (draft: ModbusDraft) => `${draft.device.id}@${endpointText(draft.unit)}/${draft.unit.unitId}`

/**
 * The drafts `selection` names: `all` (every unit whose points are known, and of an address whose unit ids all
 * answered alike the first only), or device ids separated by commas, as the scan lists them. A name that matches
 * no draft fails, so nothing is saved by a typo. An id is the unit's name, which another device may give in the next
 * scan: `<id>@<endpoint>/<unit id>` (`pinnedDraft`) takes the unit only where it was listed.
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
      picked: fresh.filter((draft) => draft.known && !draft.alike),
      unchanged: drafts.flatMap((draft) => (draft.configured === undefined ? [] : [draft.configured])),
      leftOut: fresh.filter((draft) => !draft.known || draft.alike)
    })
  }
  const picked: Array<ModbusDraft> = []
  const unchanged: Array<string> = []
  const unknown: Array<string> = []
  for (const each of wanted) {
    const draft = each.includes("@")
      ? drafts.find((one) => pinnedDraft(one) === each)
      : drafts.find((one) => one.device.id === each || one.configured === each)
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
  name: draft.unit.name,
  endpoint: endpointText(draft.unit),
  host: draft.unit.host,
  port: draft.unit.port,
  unitId: draft.unit.unitId,
  profile: draft.unit.profile?.profile.id ?? null,
  recognized: draft.unit.profile?.recognized ?? false,
  points: draft.device.points.length,
  known: draft.known,
  // A later unit of an address whose unit ids all answered alike: left out by all, saved by its id.
  alike: draft.alike,
  inConfig: saved || draft.configured !== undefined
})
