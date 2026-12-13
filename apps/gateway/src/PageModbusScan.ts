/**
 * The Modbus scan from the status page (`/api/discover/modbus`): what `ot-gateway discover modbus` does
 * (ModbusDiscover.ts), bounded for a page. It asks each address of a range for register 0 and for what the device
 * says it is, read-only and rate-limited, and lists the units that answer, each drafted as the device a save would
 * add (ModbusDiscoverSave.ts): with its points when the library has its register map, with one placeholder point
 * otherwise. The page opens that draft in the device form, where it is tested and saved like any other; this saves
 * nothing.
 *
 * A scan runs through the setup tools' test gate (one test at a time), asks at most `MAX_SCAN_ADDRESSES` addresses
 * and `MAX_SCAN_UNIT_IDS` unit ids on each (`MAX_SCAN_REQUESTS` pairs in all), and ends within a deadline inside the
 * server's 30 s. Without a range it asks this machine's first network, its /24 at most. An address the gateway reads
 * already is not asked: many devices take one client, and a scan's connection could cost the gateway its own. What
 * a device says it is comes from the network, so it is cut to printable text.
 */
import {
  DiscoveryFailed,
  type FoundModbusUnit,
  MAX_SCAN_ADDRESSES,
  MAX_SCAN_REQUESTS,
  MAX_SCAN_UNIT_IDS,
  type ScannedModbus,
  type TestBusy,
  TestInvalid
} from "@ot-gateway/api"
import { type GatewayConfig, monotonicMillis, type Network } from "@ot-gateway/core"
import { endpointText } from "@ot-gateway/modbus"
import { Duration, Effect, Result } from "effect"
import { networkInterfaces } from "node:os"
import { printable } from "./Discover.ts"
import { MODBUS_PORT, modbusRangeHint, parseRange, parseUnitIds, scanModbus } from "./ModbusDiscover.ts"
import { defaultModbusRange, modbusDrafts } from "./ModbusDiscoverSave.ts"
import { type LanInterface, lanInterfaces } from "./Networks.ts"
import type { Profile } from "./Profile.ts"

/** How long a scan may take: inside the server's 30 s deadline. */
const SCAN_TIMEOUT = Duration.seconds(25)
/** Requests a second across the scan: a page's scan is small, and each device still gets one request at a time. */
const SCAN_RATE = 50

type Gate = <A, E, R>(target: string, test: Effect.Effect<A, E, R>) => Effect.Effect<A, E | TestBusy, R>

const invalid = (message: string) => new TestInvalid({ message, issues: [] })

/** The range a scan without one asks: the first network of this machine, its own /24 when it is larger. */
export const pageDefaultRange = (lans: ReadonlyArray<LanInterface>) => {
  const first = lans.find((lan) => lan.kind === "lan")
  return first === undefined ? undefined : defaultModbusRange([{ ...first, prefix: Math.max(first.prefix, 24) }])
}

export const makePageModbusScan = (deps: {
  readonly gate: Gate
  readonly running: () => GatewayConfig
  readonly network?: Network | undefined
  /** The library a unit's identification is matched against; read for each scan. */
  readonly profiles: Effect.Effect<ReadonlyArray<Profile>>
  /** This machine's networks, for a scan without a range. Its own by default; none on a simulated network. */
  readonly lans?: (() => ReadonlyArray<LanInterface>) | undefined
}) => {
  const lansNow = deps.lans ?? (() => (deps.network === undefined ? lanInterfaces(networkInterfaces()) : []))

  const scan = Effect.fn("Setup.discoverModbus")(function* (range: string | undefined, unitIds: string | undefined) {
    const config = deps.running()
    const asked = range === undefined || range.trim() === "" ? pageDefaultRange(lansNow()) : range.trim()
    if (asked === undefined) {
      return yield* invalid(
        `This machine is on no network the gateway could scan by itself. Give a range: ${modbusRangeHint}.`
      )
    }
    const targets = parseRange(asked)
    if (Result.isFailure(targets)) {
      return yield* invalid(
        `${targets.failure}. From the page, a scan asks up to ${MAX_SCAN_ADDRESSES} addresses (a /24); ${modbusRangeHint}.`
      )
    }
    if (targets.success.length > MAX_SCAN_ADDRESSES) {
      return yield* invalid(
        `${targets.success.length} addresses, more than the ${MAX_SCAN_ADDRESSES} a scan from the page asks. Scan a /24 or smaller at a time, or run ot-gateway discover modbus ${asked}.`
      )
    }
    const ids = unitIds === undefined || unitIds.trim() === "" ? undefined : parseUnitIds(unitIds)
    if (ids !== undefined && Result.isFailure(ids)) {
      return yield* invalid(ids.failure.replace("1-247", `1-${MAX_SCAN_UNIT_IDS}`))
    }
    const units = ids === undefined ? undefined : ids.success
    if (
      units !== undefined &&
      (units.length > MAX_SCAN_UNIT_IDS || units.length * targets.success.length > MAX_SCAN_REQUESTS)
    ) {
      return yield* invalid(
        `A scan from the page asks at most ${MAX_SCAN_UNIT_IDS} unit ids on an address and ${MAX_SCAN_REQUESTS} address and unit id pairs in all: give the Modbus gateway's address alone with its unit ids. For more, run ot-gateway discover modbus ${asked} --unit-ids ${unitIds?.trim() ?? ""}.`
      )
    }
    // An address the gateway reads is not asked: a device that takes one client would drop the gateway's connection
    // for the scan's, and unit ids asked through a serial gateway hold its line while the gateway's reads wait.
    const reads = new Map<string, Array<string>>()
    for (const device of config.devices) {
      if (device.protocol !== "modbus-tcp") continue
      const key = endpointText({ host: device.host, port: device.port ?? MODBUS_PORT })
      reads.set(key, [...(reads.get(key) ?? []), device.id])
    }
    const toAsk = targets.success.filter((target) => !reads.has(endpointText(target)))
    const notAsked = targets.success.flatMap((target) => {
      const readBy = reads.get(endpointText(target))
      return readBy === undefined
        ? []
        : [
            `${endpointText(target)} was not asked: this gateway reads it already (${readBy.join(", ")}), and a second connection could disturb that. Add another unit behind it with Add Modbus device.`
          ]
    })
    const started = yield* monotonicMillis
    const profiles = yield* deps.profiles
    const report = yield* deps.gate(
      `The range ${asked}`,
      scanModbus(
        { range: asked, targets: toAsk, unitIds: units, rate: SCAN_RATE, profiles },
        deps.network === undefined ? {} : { network: deps.network }
      ).pipe(
        Effect.timeoutOrElse({
          duration: SCAN_TIMEOUT,
          orElse: () =>
            Effect.fail(
              new DiscoveryFailed({
                message: "The scan did not finish in time. Scan a smaller range or fewer unit ids."
              })
            )
        })
      )
    )
    const drafts = yield* modbusDrafts(report, config).pipe(
      Effect.catchTag("PointsListError", (error) =>
        Effect.fail(new DiscoveryFailed({ message: `The devices found could not be drafted: ${error.message}` }))
      )
    )
    const freeId = freeIds(config.devices.map((device) => device.id))
    const found = report.hosts.flatMap((host) =>
      host.units.map((unit): FoundModbusUnit => {
        const draft = drafts.find((each) => each.unit === unit)
        const identity =
          unit.identity === undefined
            ? undefined
            : printable(
                [unit.identity.vendorName, unit.identity.productCode, unit.identity.revision]
                  .filter((part) => part !== undefined)
                  .join(" ")
              )
        return {
          host: unit.host,
          port: unit.port,
          unitId: unit.unitId,
          name: printable(unit.name),
          ...(identity === undefined ? {} : { identity }),
          ...(unit.profile === undefined ? {} : { profile: unit.profile.profile.id }),
          ...(unit.table === undefined || unit.value === undefined ? {} : { table: unit.table, value: unit.value }),
          ...(draft === undefined
            ? {}
            : { device: { ...draft.device, id: freeId(draft.device.id) }, points: draft.device.points.length }),
          known: draft?.known ?? false,
          ...(draft?.configured === undefined ? {} : { configured: draft.configured })
        }
      })
    )
    const again = (host: { readonly host: string; readonly port: number }) =>
      units === undefined
        ? `Scan ${endpointText(host)} alone with the unit ids to ask, e.g. 1-${MAX_SCAN_UNIT_IDS}.`
        : "Scan it with other unit ids to find more."
    const notes = [
      ...notAsked,
      ...report.hosts.flatMap((host) => [
        ...(host.gateway
          ? [
              `${endpointText(host)} is a Modbus gateway: the devices behind it answer on their own unit ids. ${again(host)}`
            ]
          : []),
        ...(!host.gateway && host.units.length === 0 && host.silent.length > 0 && !host.dropped
          ? [
              `${endpointText(host)} took the connection, but no unit answered (asked: ${host.silent.join(", ")}). If it is a Modbus gateway, its devices answer on their own unit ids. ${again(host)}`
            ]
          : []),
        ...(host.anyUnitId ? [`${endpointText(host)} answers every unit id alike: it is one device.`] : []),
        ...(host.timedOut ? [`${endpointText(host)} did not answer every request in time.`] : []),
        ...(host.dropped
          ? [`${endpointText(host)} took the connection and closed it without an answer: it may allow one client only.`]
          : [])
      ]),
      ...(report.notModbus.length === 0
        ? []
        : [
            `${report.notModbus.map((each) => endpointText(each)).join(", ")}: something answers there, but not Modbus TCP.`
          ])
    ].slice(0, MAX_NOTES)
    const finished = yield* monotonicMillis
    const result: ScannedModbus = {
      asked,
      addresses: report.scanned,
      units: found,
      notes,
      ...(found.length > 0
        ? {}
        : toAsk.length === 0
          ? { nothing: `Nothing was asked on ${asked}: this gateway reads every address of it already.` }
          : {
              nothing: `No Modbus TCP device answered on ${asked}${report.port === undefined ? "" : ` (port ${report.port})`}. Check that the devices are on this network and that Modbus TCP is on for them; for another port give it with the address (192.168.1.20:1502), and behind a Modbus gateway give the unit ids.`
            }),
      durationMs: Math.max(0, finished - started)
    }
    yield* Effect.logInfo("Modbus devices scanned from the status page").pipe(
      Effect.annotateLogs({ asked, addresses: report.scanned, units: found.length })
    )
    return result
  })
  return { discoverModbus: scan }
}

/** The most notes a scan's result carries. */
const MAX_NOTES = 20

/**
 * Ids for drafts next to the `taken` ones: `id`, or `id-2`, `id-3`, … when the config or an earlier draft has it, so
 * every draft can be saved as it is.
 */
export const freeIds = (taken: ReadonlyArray<string>) => {
  const used = new Set(taken)
  return (id: string) => {
    let free = id
    for (let n = 2; used.has(free); n++) free = `${id.slice(0, 60)}-${n}`
    used.add(free)
    return free
  }
}
