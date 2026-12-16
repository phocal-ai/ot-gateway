import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import * as NetAddress from "effect/net/NetAddress"
import { type DatagramRecord, makeMemoryNetwork, tappedSocket } from "../src/index.ts"

describe("tappedSocket", () => {
  it.effect(
    "hands every datagram read and written to the tap, with both ends as the socket reports them, and passes it on unchanged",
    () =>
      Effect.gen(function* () {
        const network = makeMemoryNetwork(() => 1)
        const seen: Array<DatagramRecord> = []
        const gateway = tappedSocket(
          yield* network.host("10.0.0.1").udp({ address: "0.0.0.0", port: 47808 }),
          (record) => seen.push(record)
        )
        const device = yield* network.host("10.0.0.5").udp({ address: "10.0.0.5", port: 47808 })
        const gatewayReader = yield* gateway.reader
        const deviceReader = yield* device.reader
        const gatewayWriter = yield* gateway.writer
        const deviceWriter = yield* device.writer

        const to = NetAddress.inetAddressFromIpStringUnsafe("10.0.0.5", 47808)
        yield* gatewayWriter.write({ payload: Uint8Array.of(1, 2), address: to })
        const [asked] = yield* deviceReader.pull
        expect(Array.from(asked?.payload ?? [])).toEqual([1, 2])
        if (asked === undefined) return
        yield* deviceWriter.write({ payload: Uint8Array.of(3), address: asked })
        expect(Array.from((yield* gatewayReader.pull)[0]?.payload ?? [])).toEqual([3])
        // A string payload is passed on and not recorded: drivers only send bytes.
        yield* gatewayWriter.write({ payload: "text", address: to })

        expect(
          seen.map((record) => [
            record.direction,
            Array.from(record.payload),
            NetAddress.formatInet(record.peer),
            NetAddress.formatInet(record.local)
          ])
        ).toEqual([
          ["out", [1, 2], "10.0.0.5:47808", "10.0.0.1:47808"],
          ["in", [3], "10.0.0.5:47808", "10.0.0.1:47808"]
        ])
      }).pipe(Effect.scoped)
  )
})
