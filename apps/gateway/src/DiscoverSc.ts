/**
 * `ot-gateway discover sc`: the BACnet/SC devices on the config's hub. The command joins the hub as a node of its
 * own (a UUID and VMAC of its own, so a running gateway keeps its connection), sends Who-Is to every node, reads
 * each device's name and object list, and drafts `bacnet-sc` devices at the VMAC each answered from. `--save`
 * merges them into the config as `discover --save` does for BACnet/IP.
 */
import { awaitHub, describeDevice, makeBacnetScNetwork } from "@ot-gateway/bacnet"
import type { BacnetScDevice, GatewayConfig, Network } from "@ot-gateway/core"
import { Effect } from "effect"
import { DiscoverError, draftScDevices, LISTEN_SECONDS, printable, type ScDraftInput } from "./Discover.ts"
import { hubHint } from "./DoctorSc.ts"

/** How long discover waits for the hub to take it. */
const HUB_WAIT = "10 seconds"
/** Devices described at most; more are named, not described. */
const MAX_DEVICES = 100

/** One device found on the hub, as the overview lists it. */
export interface ScFound {
  readonly id: string
  readonly deviceInstance: number
  readonly name: string
  readonly vmac: string
  readonly points: number
  /** The config has it already (by instance): the draft holds only the objects it has no point for. */
  readonly inConfig: boolean
}

/**
 * The BACnet/SC devices that answer Who-Is through the hub of `config.bacnet.sc`, described and drafted. Fails with a
 * `DiscoverError` that says why when the config has no `bacnet.sc`, its files cannot be used, or the hub does not
 * take the gateway.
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
      identity: { site: config.site, building: config.building, gateway: `${config.id}/discover` },
      requestTimeoutMs: config.bacnet.requestTimeoutMs,
      retries: config.bacnet.retries,
      ...(options.network === undefined ? {} : { network: options.network })
    }).pipe(
      Effect.catchTags({
        ScSettingsError: (error) => Effect.fail(new DiscoverError({ message: error.message })),
        ScHubConfigInvalid: (error) => Effect.fail(new DiscoverError({ message: error.message })),
        BacnetSocketError: (error) => Effect.fail(new DiscoverError({ message: error.message }))
      })
    )
    yield* awaitHub(connector, HUB_WAIT)
    const status = yield* connector.status
    if (status._tag !== "Connected") {
      const reason = status.lastFailure ?? "no answer from the hub"
      return yield* new DiscoverError({
        message: `the BACnet/SC hub did not take the gateway: ${reason}; ${hubHint(reason)}`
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
    const inputs = yield* Effect.forEach(
      answered.slice(0, MAX_DEVICES),
      (device) =>
        describeDevice(client, device, device.instance).pipe(
          Effect.map((described): ReadonlyArray<ScDraftInput> => {
            const known = configured.get(device.instance)
            return [
              {
                instance: device.instance,
                vmac: device.address.vmac,
                described,
                ...(known === undefined ? {} : { configured: known })
              }
            ]
          }),
          // A device that answers Who-Is and then nothing is left out of the draft, not the whole discovery.
          Effect.catchTags({
            BacnetTimeout: () => Effect.succeed([]),
            BacnetCodecError: () => Effect.succeed([]),
            BacnetEncodeError: () => Effect.succeed([]),
            BacnetDeviceError: () => Effect.succeed([]),
            BacnetSocketError: () => Effect.succeed([])
          })
        ),
      { concurrency: 4 }
    ).pipe(Effect.map((each) => each.flat()))
    const drafts = draftScDevices(
      inputs,
      config.devices.map((device) => device.id)
    )
    const found = drafts.map((draft, index): ScFound => {
      const input = inputs[index]
      return {
        id: draft.id,
        deviceInstance: draft.deviceInstance,
        name: printable(input?.described.name ?? ""),
        vmac: draft.vmac,
        points: draft.points.length,
        inConfig: input?.configured !== undefined
      }
    })
    return { drafts, found }
  }).pipe(Effect.scoped)

/** What `discover sc` found: the drafts, and the overview. */
export type ScDiscovered = Effect.Success<ReturnType<typeof discoverScFound>>

/** The overview for people: one line per device found. */
export const scOverviewLines = (found: ReadonlyArray<ScFound>): ReadonlyArray<string> =>
  found.map(
    (device) =>
      `${device.id}  device ${device.deviceInstance}${device.name === "" ? "" : ` "${device.name}"`} at VMAC ${device.vmac}, ${device.points} ${device.points === 1 ? "point" : "points"}${device.inConfig ? (device.points === 0 ? " (in the config, every point)" : " new (in the config)") : ""}`
  )
