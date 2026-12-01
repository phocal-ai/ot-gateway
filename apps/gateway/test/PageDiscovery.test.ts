/**
 * BACnet discovery from the status page when Who-Is cannot go out: the socket opens, but the machine refuses the
 * send (a container or a host without a route to the broadcast address). The page gets a result with no device and
 * a note in plain words that says what to do instead, not the socket's own words alone.
 */
import { describe, expect, it } from "@effect/vitest"
import { makeSimulatedDevice, serveSimulatedDevice } from "@ot-gateway/bacnet"
import { makeMemoryNetwork, parseConfig } from "@ot-gateway/core"
import { Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
import * as DatagramSocket from "effect/socket/DatagramSocket"
import { lanInterfaces } from "../src/Networks.ts"
import { makePageDiscovery } from "../src/PageDiscovery.ts"

const configText = JSON.stringify({ site: "s", building: "b", mqtt: { url: "mqtt://10.0.0.2:1883" }, devices: [] })

/** A network whose UDP sockets open and read, but refuse every send as unreachable. */
const refusingSends = () => {
  const memory = makeMemoryNetwork().host("10.0.0.1")
  return {
    udp: (options: Parameters<typeof memory.udp>[0]) =>
      Effect.map(memory.udp(options), (socket) =>
        DatagramSocket.make({
          reader: socket.reader,
          writer: Effect.succeed({
            write: () =>
              Effect.fail(
                new DatagramSocket.DatagramSocketError({
                  reason: new DatagramSocket.DatagramSocketWriteError({
                    kind: "Unreachable",
                    cause: new Error("host 255.255.255.255 unreachable")
                  })
                })
              ),
            writeAll: () =>
              Effect.fail(
                new DatagramSocket.DatagramSocketError({
                  reason: new DatagramSocket.DatagramSocketWriteError({ kind: "Unreachable", cause: new Error("x") })
                })
              )
          })
        })
      )
  }
}

describe("BACnet discovery from the page when Who-Is cannot be sent", () => {
  it.effect("says broadcast discovery is not possible here and to enter the device's address", () =>
    Effect.gen(function* () {
      const config = yield* parseConfig(configText)
      const { discoverDevices } = makePageDiscovery({
        gate: (_target, test) => test,
        running: () => config,
        network: refusingSends()
      })
      const found = yield* discoverDevices(undefined, 1)
      expect(found.devices).toEqual([])
      expect(found.note).toContain("Broadcast discovery isn't possible from here")
      expect(found.note).toContain("Enter the device's address instead, e.g. 192.168.1.40:47808")
      expect(found.note).toContain("unreachable")
    })
  )

  it.effect("says an address it could not send to, with what to check", () =>
    Effect.gen(function* () {
      const config = yield* parseConfig(configText)
      const { discoverDevices } = makePageDiscovery({
        gate: (_target, test) => test,
        running: () => config,
        network: refusingSends()
      })
      const found = yield* discoverDevices("10.0.0.40", 1)
      expect(found.devices).toEqual([])
      expect(found.note).toContain("could not send to 10.0.0.40")
    })
  )
})

describe("BACnet discovery from the page on a machine with two networks", () => {
  it.effect("asks each network's broadcast, as discover does, and lists what answers on either", () =>
    Effect.gen(function* () {
      const network = makeMemoryNetwork()
      for (const [ip, instance] of [
        ["192.168.20.31", 2001],
        ["169.254.3.3", 2002]
      ] as const) {
        const socket = yield* network.host(ip).udp({ address: ip, port: 47_808 })
        yield* serveSimulatedDevice(socket, makeSimulatedDevice({ instance, name: `room ${instance}`, objects: [] }))
      }
      const config = yield* parseConfig(configText)
      const lans = lanInterfaces({
        "eth0.20": [
          { family: "IPv4", address: "192.168.20.14", netmask: "255.255.255.0", internal: false, mac: "", cidr: null }
        ],
        en7: [{ family: "IPv4", address: "169.254.12.7", netmask: "255.255.0.0", internal: false, mac: "", cidr: null }]
      })
      const { discoverDevices } = makePageDiscovery({
        gate: (_target, test) => test,
        running: () => config,
        network: network.host("10.0.0.1"),
        lans: () => lans
      })
      const running = yield* discoverDevices(undefined, 1).pipe(Effect.forkChild)
      yield* TestClock.adjust("12 seconds")
      const found = yield* Fiber.join(running)
      expect(found.asked).toBe("192.168.20.255, 169.254.255.255, 255.255.255.255")
      expect(found.devices.map((device) => device.instance).toSorted((a, b) => a - b)).toEqual([2001, 2002])
    }).pipe(Effect.scoped)
  )
})
