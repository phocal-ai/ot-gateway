/**
 * The BACnet/SC hub connector and the client on it against implementations that are not ours: the BACnet Stack's
 * hub (bacschub) and its demo server (bacserv) on the BACnet/SC data link (test/interop/bacnet-sc/Dockerfile).
 * Mutual TLS 1.3 with the test certificates in packages/bacnet/test/certs, Connect-Request and heartbeats, then
 * discovery, ReadProperty, WriteProperty and ReadPropertyMultiple to the server through the hub, by VMAC.
 *
 * Runs with OT_GATEWAY_INTEROP=1 and OT_GATEWAY_INTEROP_BACNET_SC=<hub URI, wss://host:port>. The server is device
 * 2003 on that hub.
 *
 * BACnet Stack 1.6.1 writes the maximum BVLC and NPDU lengths of Connect-Request, Connect-Accept and Advertisement in
 * the host's byte order (little-endian on x86), where AB.2 has them most significant octet first: its Connect-Accept's
 * 1500 reads as 56325 here. Nothing depends on them as long as both sides send messages far shorter, so the test does
 * not compare them.
 */
import { describe, expect, it } from "@effect/vitest"
import {
  BvlcScSubprotocol,
  dialWebSocket,
  makeBacnetScClient,
  makeScHubConnector,
  ObjectType,
  parseWebSocketUrl,
  PropertyId
} from "@ot-gateway/bacnet"
import { Effect, Result } from "effect"
import { readFileSync } from "node:fs"

const hub = process.env["OT_GATEWAY_INTEROP_BACNET_SC"]
const enabled = process.env["OT_GATEWAY_INTEROP"] === "1" && hub !== undefined
const SERVER = 2003

const certs = new URL("../../../../packages/bacnet/test/certs/", import.meta.url)
const pem = (name: string) => readFileSync(new URL(name, certs), "utf8")

const connect = Effect.gen(function* () {
  const url = Result.getOrThrow(parseWebSocketUrl(hub ?? ""))
  const tls = { cert: pem("node.pem"), key: pem("node.key"), ca: pem("ca.pem") }
  const connector = yield* makeScHubConnector({
    dial: () =>
      dialWebSocket(url, tls, {
        protocols: [BvlcScSubprotocol.Hub],
        maxMessageBytes: 1600,
        handshakeTimeout: "10 seconds",
        openTimeout: "10 seconds"
      }),
    hasFailover: false,
    uuid: crypto.getRandomValues(new Uint8Array(16)),
    maxBvlcLength: 1600,
    maxNpduLength: 1497,
    connectWaitTimeout: "10 seconds",
    disconnectWaitTimeout: "5 seconds",
    heartbeatTimeout: "30 seconds",
    minimumReconnect: "1 second",
    maximumReconnect: "10 seconds"
  })
  for (let i = 0; i < 100 && (yield* connector.status)._tag !== "Connected"; i++) yield* Effect.sleep("100 millis")
  return { connector, client: yield* makeBacnetScClient(connector, { requestTimeout: "3 seconds", retries: 1 }) }
})

describe.runIf(enabled)("interop: BACnet/SC against the BACnet Stack hub and demo server", () => {
  it.live(
    "connects to the hub with mutual TLS, finds the server by VMAC, and reads and writes it",
    () =>
      Effect.gen(function* () {
        const { connector, client } = yield* connect
        expect(yield* connector.status).toMatchObject({ _tag: "Connected", hub: "primary" })

        // The server may reach the hub a moment after the gateway.
        const found = yield* client.locate(SERVER).pipe(Effect.retry({ times: 5 }))
        expect(found.address._tag).toBe("ScVmac")
        const device = { objectType: ObjectType.device, instance: SERVER }
        expect(yield* client.readProperty(found, { object: device, property: PropertyId["object-name"] })).toEqual([
          { type: "character-string", value: "interop-sc" }
        ])

        // The demo server's objects vary between releases: the first analog value it has.
        const list = PropertyId["object-list"]
        const [count] = yield* client.readProperty(found, { object: device, property: list, arrayIndex: 0 })
        const length = count?.type === "unsigned" ? count.value : 0
        let analogValue: number | undefined
        for (let index = 1; index <= length && analogValue === undefined; index++) {
          const [entry] = yield* client.readProperty(found, { object: device, property: list, arrayIndex: index })
          if (entry?.type === "object-identifier" && entry.value.objectType === ObjectType["analog-value"]) {
            analogValue = entry.value.instance
          }
        }
        expect(analogValue).toBeDefined()
        const object = { objectType: ObjectType["analog-value"], instance: analogValue ?? 0 }
        const presentValue = PropertyId["present-value"]
        yield* client.writeProperty(found, {
          object,
          property: presentValue,
          value: { type: "real", value: 42.5 },
          priority: 8
        })
        const [result] = yield* client.readPropertyMultiple(found, [
          { object, properties: [{ property: presentValue }, { property: PropertyId["object-name"] }] }
        ])
        expect(result?.results[0]).toMatchObject({ _tag: "Value", values: [{ type: "real", value: 42.5 }] })

        const discovered = yield* client.discover({ within: "3 seconds" })
        expect(discovered.map((each) => each.instance)).toContain(SERVER)
      }).pipe(Effect.scoped),
    30_000
  )
})
