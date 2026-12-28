/**
 * `ot-gateway discover sc`: the BACnet/SC devices on the config's hub. The command joins the hub as a node of its
 * own (a UUID and VMAC of its own, so a running gateway keeps its connection), sends Who-Is to every node, reads
 * each device's name and object list, and drafts `bacnet-sc` devices, found by Who-Is through the hub. `--save`
 * merges them into the config as `discover --save` does for BACnet/IP.
 */
import { randomUUID } from "node:crypto"
import {
  BacnetTimeout,
  type DeviceAddress,
  describeDevice,
  hubRoundWait,
  makeBacnetScNetwork,
  type ScNodeAddress
} from "@ot-gateway/bacnet"
import { type BacnetScDevice, type GatewayConfig, monotonicMillis, type Network } from "@ot-gateway/core"
import { Effect, Result } from "effect"
import {
  DiscoverError,
  draftScDevices,
  LISTEN_SECONDS,
  printable,
  READ_WITHIN_MS,
  type ScDraftInput
} from "./Discover.ts"
import { hubHint, hubOutcome } from "./DoctorSc.ts"

/** Devices described at most; the others that answered are named in `more`, not described or drafted. */
const MAX_DEVICES = 100

/** One device found on the hub, as the overview lists it. */
export interface ScFound {
  readonly id: string
  readonly deviceInstance: number
  readonly name: string
  /** The VMAC it answered from: its own, or for a device behind a BACnet router on the hub, the router's. */
  readonly vmac: string
  /** Behind a BACnet router on the hub: the network it is on. */
  readonly network?: number
  readonly points: number
  /** The config has it already (by instance): the draft holds only the objects it has no point for. */
  readonly inConfig: boolean
}

/** A device that answered Who-Is and was not drafted, and why. */
export interface ScLeftOut {
  readonly deviceInstance: number
  readonly vmac: string
  readonly reason: string
}

const vmacText = (device: DeviceAddress<ScNodeAddress>) =>
  device.network === undefined
    ? `VMAC ${device.address.vmac}`
    : `VMAC ${device.address.vmac} (a router, network ${device.network.network})`

/**
 * The BACnet/SC devices that answer Who-Is through the hub of `config.bacnet.sc`, described and drafted. Fails with a
 * `DiscoverError` that says why when the config has no `bacnet.sc`, its files cannot be used, or the hub does not
 * take the gateway. A draft has no `vmac`: the gateway finds the device by Who-Is through the hub, wherever it is
 * now, since a VMAC may change when a device restarts (AB.1.5.2). A device whose instance answered from more than one
 * VMAC is left out, as plain discover leaves such a device's address out: which one is the device is the site's to
 * say.
 */
export const discoverScFound = (
  config: GatewayConfig,
  options: { readonly wait?: number | undefined; readonly network?: Network | undefined } = {}
) =>
  Effect.gen(function* () {
    const sc = config.bacnet.sc
    if (sc === undefined) {
      return yield* new DiscoverError({
        message:
          "the config has no bacnet.sc: set the hub's URI and the gateway's certificate files there first (docs/configuration.md, bacnet.sc)"
      })
    }
    const { uuid: _uuid, vmac: _vmac, ...own } = sc
    const { client, connector } = yield* makeBacnetScNetwork(own, {
      uuid: randomUUID(),
      requestTimeoutMs: config.bacnet.requestTimeoutMs,
      retries: config.bacnet.retries,
      metrics: false,
      ...(options.network === undefined ? {} : { network: options.network })
    }).pipe(
      Effect.catchTags({
        ScSettingsError: (error) => Effect.fail(new DiscoverError({ message: error.message })),
        ScHubConfigInvalid: (error) => Effect.fail(new DiscoverError({ message: error.message })),
        BacnetSocketError: (error) => Effect.fail(new DiscoverError({ message: error.message }))
      })
    )
    const outcome = yield* hubOutcome(connector, hubRoundWait(sc))
    if (outcome._tag === "off") {
      return yield* new DiscoverError({
        message: `the BACnet/SC hub did not take the gateway: ${outcome.reason}`,
        code: "sc-hub-unreachable",
        hint: hubHint(outcome.reason)
      })
    }
    const seconds = options.wait ?? LISTEN_SECONDS
    const answered = yield* client
      .discover({ within: `${seconds} seconds`, quiet: "1 second", atMost: "30 seconds" })
      .pipe(Effect.catchTag("BacnetSocketError", (error) => Effect.fail(new DiscoverError({ message: error.message }))))
    const configured = new Map(
      config.devices.flatMap((device): ReadonlyArray<readonly [number, BacnetScDevice]> =>
        device.protocol === "bacnet-sc" ? [[device.deviceInstance, device]] : []
      )
    )
    const conflicted = answered.filter((device) => device.conflicts.length > 0)
    const leftOut: Array<ScLeftOut> = conflicted.map((device) => ({
      deviceInstance: device.instance,
      vmac: device.address.vmac,
      reason: `answered from ${[device, ...device.conflicts].map(vmacText).join(" and ")}: more than one node says it is this device, so none is drafted; ask the site's integrator which is, and give that one's VMAC as vmac`
    }))
    const clear = answered.filter((device) => {
      if (device.conflicts.length > 0) return false
      // A configured device with a fixed VMAC is read there only, as the gateway does.
      const known = configured.get(device.instance)
      if (
        known?.vmac === undefined ||
        (known.vmac.toLowerCase() === device.address.vmac.toLowerCase() && device.network === undefined)
      )
        return true
      leftOut.push({
        deviceInstance: device.instance,
        vmac: device.address.vmac,
        reason: `answered from ${vmacText(device)}, and the config has ${known.id} at VMAC ${known.vmac}: not read. When its controller was replaced, ask the site's integrator for the new VMAC and set it as vmac`
      })
      return false
    })
    const more = clear.slice(MAX_DEVICES).map((device) => device.instance)
    // As plain discover: many slow devices do not hold the command, each has a limit of its own (`describeDevice`).
    const startedAt = yield* monotonicMillis
    const described = yield* Effect.forEach(
      clear.slice(0, MAX_DEVICES),
      (device) =>
        Effect.gen(function* () {
          const inTime = (yield* monotonicMillis) - startedAt < READ_WITHIN_MS
          return yield* inTime
            ? describeDevice(client, device, device.instance)
            : new BacnetTimeout({ message: "no time" })
        }).pipe(
          Effect.map((each) => Result.succeed({ device, described: each })),
          // A device that answers Who-Is and then nothing is left out of the draft, and named, not the whole discovery.
          Effect.catchTags({
            BacnetTimeout: () => Effect.succeed(Result.fail(device)),
            BacnetCodecError: () => Effect.succeed(Result.fail(device)),
            BacnetEncodeError: () => Effect.succeed(Result.fail(device)),
            BacnetDeviceError: () => Effect.succeed(Result.fail(device)),
            BacnetSocketError: () => Effect.succeed(Result.fail(device))
          })
        ),
      { concurrency: 4 }
    )
    for (const result of described) {
      if (Result.isFailure(result)) {
        leftOut.push({
          deviceInstance: result.failure.instance,
          vmac: result.failure.address.vmac,
          reason: `answered Who-Is from ${vmacText(result.failure)} but could not be read in time: no complete name and object list came back`
        })
      }
    }
    const readable = described.flatMap((result) => (Result.isSuccess(result) ? [result.success] : []))
    const inputs = readable.map(({ device, described: each }): ScDraftInput => {
      const known = configured.get(device.instance)
      return { instance: device.instance, described: each, ...(known === undefined ? {} : { configured: known }) }
    })
    const drafts = draftScDevices(
      inputs,
      config.devices.map((device) => device.id)
    )
    const found = drafts.map((draft, index): ScFound => {
      const device = readable[index]
      return {
        id: draft.id,
        deviceInstance: draft.deviceInstance,
        name: printable(device?.described.name ?? ""),
        vmac: device?.device.address.vmac ?? "",
        ...(device?.device.network === undefined ? {} : { network: device.device.network.network }),
        points: draft.points.length,
        inConfig: device !== undefined && configured.has(device.device.instance)
      }
    })
    return { drafts, found, leftOut, more }
  }).pipe(Effect.scoped)

/** What `discover sc` found: the drafts, and the overview. */
export type ScDiscovered = Effect.Success<ReturnType<typeof discoverScFound>>

/** The overview for people: one line per device found. */
export const scOverviewLines = (found: ReadonlyArray<ScFound>): ReadonlyArray<string> =>
  found.map(
    (device) =>
      `${device.id}  device ${device.deviceInstance}${device.name === "" ? "" : ` "${device.name}"`} at VMAC ${device.vmac}${device.network === undefined ? "" : ` (behind a router, network ${device.network})`}, ${device.points} ${device.points === 1 ? "point" : "points"}${device.inConfig ? (device.points === 0 ? " (in the config, every point)" : " new (in the config)") : ""}`
  )

/** The devices that answered and were not drafted, for people (stderr). */
export const scLeftOutLines = (
  leftOut: ReadonlyArray<ScLeftOut>,
  more: ReadonlyArray<number>
): ReadonlyArray<string> => [
  ...leftOut.map((device) => `device ${device.deviceInstance}: ${device.reason}`),
  ...(more.length === 0
    ? []
    : [
        `${more.length} more ${more.length === 1 ? "device" : "devices"} answered past the first ${MAX_DEVICES} and ${more.length === 1 ? "is" : "are"} not described: ${more.slice(0, 10).join(", ")}${more.length > 10 ? ", …" : ""}; add ${more.length === 1 ? "it" : "them"} from a points list or the site's EDE file`
      ])
]
