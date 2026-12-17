/**
 * A BACnet/SC site on the in-memory network for tests: a simulated hub at 10.0.0.2:4443 and a simulated room (device
 * 2001: supply temperature 18.5 at analog-input 1, setpoint 21 at analog-value 2) on it as a node at `DEVICE_VMAC`.
 */
import {
  BvlcScSubprotocol,
  makeScHubConnector,
  makeSimulatedDevice,
  openWebSocket,
  serveScHub,
  serveSimulatedScDevice
} from "@ot-gateway/bacnet"
import type { MemoryNetwork } from "@ot-gateway/core"
import { Effect } from "effect"

export const HUB = "10.0.0.2"
export const DEVICE_VMAC = "02:4f:a1:00:13:9c"

/** `bacnet.sc` for the hub, with the test certificates' names (a simulated network reads no files). */
export const sc = { primaryHubUri: `wss://${HUB}:4443`, caFile: "ca.pem", certFile: "node.pem", keyFile: "node.key" }

/** The room as a `bacnet-sc` device of the config. */
export const room = (extra: Record<string, unknown> = {}) => ({
  protocol: "bacnet-sc",
  id: "room",
  deviceInstance: 2001,
  ...extra,
  points: [
    { id: "supply-temp", name: "Supply temperature", objectType: "analog-input", instance: 1, unit: "unit:DEG_C" },
    { id: "setpoint", name: "Setpoint", objectType: "analog-value", instance: 2, unit: "unit:DEG_C" }
  ]
})

const makeRoom = () =>
  makeSimulatedDevice({
    instance: 2001,
    name: "room-2001",
    objects: [
      { objectType: "analog-input", instance: 1, name: "supply-temp", presentValue: { type: "real", value: 18.5 } },
      { objectType: "analog-value", instance: 2, name: "setpoint", presentValue: { type: "real", value: 21 } }
    ]
  })

/** A node on the hub from `from`, at `vmac`, with a UUID of `uuidByte` repeated. */
export const joinHub = (memory: MemoryNetwork, from: string, vmac: string, uuidByte: number) =>
  makeScHubConnector({
    dial: () =>
      Effect.flatMap(memory.host(from).tcp({ host: HUB, port: 4443, openTimeout: "5 seconds" }), (socket) =>
        openWebSocket(socket, {
          host: "hub.test",
          path: "/",
          protocols: [BvlcScSubprotocol.Hub],
          maxMessageBytes: 1600,
          handshakeTimeout: "10 seconds"
        })
      ),
    hasFailover: false,
    uuid: new Uint8Array(16).fill(uuidByte),
    vmac: Uint8Array.from(vmac.split(":"), (octet) => Number.parseInt(octet, 16)),
    maxBvlcLength: 1600,
    maxNpduLength: 1497,
    connectWaitTimeout: "10 seconds",
    disconnectWaitTimeout: "5 seconds",
    heartbeatTimeout: "60 seconds",
    minimumReconnect: "2 seconds",
    maximumReconnect: "1 minute"
  })

/** Another node on the hub that says it is the room too (device 2001), at `vmac`, from 10.0.0.21. */
export const startImpostor = (memory: MemoryNetwork, vmac: string) =>
  Effect.flatMap(joinHub(memory, "10.0.0.21", vmac, 9), (node) => serveSimulatedScDevice(node, makeRoom()))

/** The hub at 10.0.0.2:4443 and the room on it as a BACnet/SC node at `DEVICE_VMAC`, from 10.0.0.20. */
export const startSite = (memory: MemoryNetwork) =>
  Effect.gen(function* () {
    yield* serveScHub(yield* memory.listen(HUB, 4443)).pipe(Effect.forkScoped)
    yield* serveSimulatedScDevice(yield* joinHub(memory, "10.0.0.20", DEVICE_VMAC, 7), makeRoom())
  })
