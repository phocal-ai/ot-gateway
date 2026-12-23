/**
 * Devices the gateway's own broadcast does not reach, on an in-memory network: one behind a BACnet router (a
 * network number and a MAC address beside the router's IP address, clause 6), and the devices of a subnet whose
 * BBMD the client registers with as a foreign device (Annex J.5).
 */
import { describe, expect, it } from "@effect/vitest"
import { type BacnetDevice, makeMemoryNetwork, type MemoryNetwork, parseConfig } from "@ot-gateway/core"
import { Effect, Fiber, Result } from "effect"
import { TestClock } from "effect/testing"
import * as NetAddress from "effect/net/NetAddress"
import {
  BvlcFunction,
  BvlcResultCode,
  decodeBvlc,
  decodeBvlcResult,
  decodeRegisterForeignDevice,
  encodeBvlcResult,
  encodeForwardedNpdu,
  encodeRegisterForeignDevice,
  formatMac,
  makeBacnetClient,
  makeBacnetDriverFromClient,
  makeBacnetNetwork,
  makeSimulatedDevice,
  parseMac,
  MAX_FOREIGN_DEVICES,
  serveSimulatedDevice,
  type SimulatedBbmd,
  simulatedDeviceFor,
  formatLinkAddress
} from "../src/index.ts"

const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join(" ")
const at = (ip: string, port = 47_808) => NetAddress.inetAddressUnsafe(NetAddress.ipFromStringUnsafe(ip), port)

describe("a MAC address from config", () => {
  it("reads one decimal byte, hex bytes and ip:port, and writes them back", () => {
    expect(parseMac("12")).toEqual(Result.succeed(Uint8Array.of(12)))
    expect(parseMac("0")).toEqual(Result.succeed(Uint8Array.of(0)))
    expect(parseMac("00:1a:2B")).toEqual(Result.succeed(Uint8Array.of(0, 0x1a, 0x2b)))
    // Annex J.1.2: four address bytes and the port, 47808 = 0xBAC0.
    expect(parseMac("192.168.5.20:47808")).toEqual(Result.succeed(Uint8Array.of(192, 168, 5, 20, 0xba, 0xc0)))
    for (const bad of ["", "256", "1a", "0x1a", "00:1g", "1.2.3.4", "1.2.3.4:0", "00:00:00:00:00:00:00:00"]) {
      expect([bad, Result.isFailure(parseMac(bad))]).toEqual([bad, true])
    }
    expect(formatMac(Uint8Array.of(12))).toBe("12")
    expect(formatMac(Uint8Array.of(192, 168, 5, 20, 0xba, 0xc0))).toBe("c0:a8:05:14:ba:c0")
    expect(parseMac(formatMac(Uint8Array.of(0, 0x1a)))).toEqual(Result.succeed(Uint8Array.of(0, 0x1a)))
  })
})

describe("BVLC foreign device messages (Annex J.2)", () => {
  it("encodes Register-Foreign-Device, BVLC-Result and Forwarded-NPDU", () => {
    // J.2.6: type 0x81, function 0x05, length 6, a 2-byte time-to-live.
    expect(hex(encodeRegisterForeignDevice(300))).toBe("81 05 00 06 01 2c")
    expect(decodeRegisterForeignDevice(Uint8Array.of(0x01, 0x2c))).toBe(300)
    // J.2.1: function 0x00, length 6, a 2-byte result code; 0x0030 is the Register-Foreign-Device NAK.
    expect(hex(encodeBvlcResult(BvlcResultCode.RegisterForeignDeviceNak))).toBe("81 00 00 06 00 30")
    expect(decodeBvlcResult(Uint8Array.of(0x00, 0x30))).toBe(BvlcResultCode.RegisterForeignDeviceNak)
    expect(decodeBvlcResult(Uint8Array.of(0x00))).toBeInstanceOf(Error)
    // J.2.5: function 0x04, the origin's four address bytes and port, then the NPDU.
    const forwarded = encodeForwardedNpdu({ ip: Uint8Array.of(10, 0, 0, 1), port: 47_808 }, Uint8Array.of(1, 0))
    expect(hex(forwarded)).toBe("81 04 00 0c 0a 00 00 01 ba c0 01 00")
    const decoded = decodeBvlc(forwarded)
    expect(!(decoded instanceof Error) && decoded.fn).toBe(BvlcFunction.ForwardedNpdu)
  })
})

const routedDevice = (overrides: Partial<BacnetDevice> = {}): BacnetDevice => ({
  protocol: "bacnet-ip",
  id: "vav",
  deviceInstance: 3001,
  address: "10.0.2.1",
  network: 2001,
  mac: "12",
  cov: true,
  pollIntervalMs: 5_000,
  points: [
    {
      id: "temp",
      name: "temp",
      writable: false,
      objectType: "analog-input",
      instance: 1,
      property: "present-value",
      priority: 8
    },
    {
      id: "setpoint",
      name: "setpoint",
      writable: true,
      objectType: "analog-value",
      instance: 1,
      property: "present-value",
      priority: 8
    }
  ],
  ...overrides
})

const gatewayConfig = (bacnet: Record<string, unknown> = {}) =>
  parseConfig(JSON.stringify({ site: "s", building: "b", mqtt: { url: "mqtt://x" }, bacnet, devices: [] }))

/** A router at 10.0.2.1 with one MS/TP controller behind it: network 2001, MAC 12. */
const behindRouter = Effect.fnUntraced(function* (network: MemoryNetwork, device: BacnetDevice) {
  const simulated = simulatedDeviceFor(routedDevice())
  yield* serveSimulatedDevice(
    yield* network.host("10.0.2.1").udp({ address: "10.0.2.1", port: 47_808 }),
    simulated,
    undefined,
    { behindRouter: { network: 2001, address: Uint8Array.of(12) } }
  )
  const config = yield* gatewayConfig({ requestTimeoutMs: 500, retries: 0 })
  const client = yield* makeBacnetNetwork(config.bacnet, network.host("10.0.0.1"))
  const driver = yield* makeBacnetDriverFromClient(device, client)
  return { simulated, client, driver }
})

const point = { id: "temp", name: "temp", objectType: "analog-input", instance: 1 }

/** Why a config with this BACnet device is refused. */
const refused = (device: Record<string, unknown>) =>
  Effect.flip(
    parseConfig(
      JSON.stringify({
        site: "s",
        building: "b",
        mqtt: { url: "mqtt://x" },
        devices: [{ protocol: "bacnet-ip", id: "vav", deviceInstance: 3001, points: [point], ...device }]
      })
    )
  )

const emptyDevice = (instance: number) => makeSimulatedDevice({ instance, name: `device-${instance}`, objects: [] })

describe("a device behind a BACnet router", () => {
  it.effect("is read, written and subscribed to through the router at its network and MAC address", () =>
    Effect.gen(function* () {
      const { simulated, driver } = yield* behindRouter(makeMemoryNetwork(), routedDevice())
      const first = yield* driver.readAll
      expect(first.map((reading) => reading.pointId).toSorted()).toEqual(["setpoint", "temp"])
      yield* driver.write("setpoint", 22.5)
      expect(simulated.writes.map((write) => write.value)).toEqual([{ type: "real", value: 22.5 }])
    }).pipe(Effect.scoped)
  )

  it.effect("is not reached at another MAC address, on another network, or without the two", () =>
    Effect.gen(function* () {
      const network = makeMemoryNetwork()
      for (const wrong of [{ mac: "13" }, { network: 2002 }]) {
        const { driver, simulated } = yield* behindRouter(network, routedDevice(wrong)).pipe(Effect.scoped)
        const reading = yield* Effect.forkChild(Effect.flip(driver.readAll))
        yield* TestClock.adjust("5 seconds")
        // The read fails: nothing answers there.
        expect((yield* Fiber.join(reading)).device).toBe("vav")
        expect(simulated.writes).toEqual([])
      }
    }).pipe(Effect.scoped)
  )

  it.effect("is found by a Who-Is to every network, with the network and MAC address its I-Am came from", () =>
    Effect.gen(function* () {
      const { client } = yield* behindRouter(makeMemoryNetwork(), routedDevice())
      const discovering = yield* Effect.forkChild(client.discover({ within: "1 second" }))
      yield* TestClock.adjust("1 second")
      const found = yield* Fiber.join(discovering)
      expect(
        found.map((device) => [device.instance, formatLinkAddress(device.address), device.network?.network])
      ).toEqual([[3001, "10.0.2.1:47808", 2001]])
      expect(formatMac(found[0]?.network?.address ?? new Uint8Array(0))).toBe("12")
    }).pipe(Effect.scoped)
  )

  it.effect("needs network, mac and the router's address together in the config", () =>
    Effect.gen(function* () {
      expect((yield* refused({ address: "10.0.2.1", network: 2001 })).message).toContain("needs both")
      expect((yield* refused({ address: "10.0.2.1", mac: "12" })).message).toContain("needs both")
      expect((yield* refused({ network: 2001, mac: "12" })).message).toContain("the router's IP address")
      expect((yield* refused({ address: "10.0.2.1", network: 65_535, mac: "12" })).message).toContain("network")
      expect((yield* refused({ address: "10.0.2.1", network: 2001, mac: "0x0c" })).message).toContain("mac")
    })
  )
})

/**
 * A gateway at 10.0.0.1 whose own broadcast reaches no device, a BBMD at 10.0.5.1 (device 5001) and a second device
 * of the BBMD's subnet at 10.0.5.2 (device 5002), which only hears what the BBMD passes on.
 */
const withBbmd = Effect.fnUntraced(function* (
  bbmd: { acceptForeignDevices?: boolean },
  bacnet: Record<string, unknown> = {}
) {
  const network = makeMemoryNetwork()
  const foreignDevices: NonNullable<SimulatedBbmd["foreignDevices"]> = new Map()
  yield* serveSimulatedDevice(
    yield* network.host("10.0.5.1").udp({ address: "10.0.5.1", port: 47_808 }),
    emptyDevice(5001),
    undefined,
    { bbmd: Object.assign(bbmd, { subnet: [at("10.0.5.2")], foreignDevices }) }
  )
  yield* serveSimulatedDevice(
    yield* network.host("10.0.5.2").udp({ address: "10.0.5.2", port: 47_808 }),
    emptyDevice(5002)
  )
  const config = yield* gatewayConfig({
    // A port no device listens on: the isolated VLAN.
    broadcastAddress: "10.0.0.255:47999",
    bbmdAddress: "10.0.5.1",
    foreignDevice: true,
    foreignDeviceTtlSeconds: 60,
    requestTimeoutMs: 1_000,
    ...bacnet
  })
  const client = yield* makeBacnetNetwork(config.bacnet, network.host("10.0.0.1"))
  const discover = Effect.gen(function* () {
    const discovering = yield* Effect.forkChild(client.discover({ within: "1 second" }))
    // In steps: the BBMD passes the Who-Is on and the answers travel while the clock stands.
    yield* Effect.repeat(TestClock.adjust("250 millis"), { times: 7 })
    const found = yield* Fiber.join(discovering)
    return found.map((each) => each.instance).toSorted((left, right) => left - right)
  })
  return { network, client, foreignDevices, discover }
})

describe("a foreign device registration with a BBMD", () => {
  it.effect(
    "lets discover find the devices of the BBMD's subnet, which the gateway's own broadcast does not reach",
    () =>
      Effect.gen(function* () {
        const { client, foreignDevices, discover } = yield* withBbmd({})
        expect(yield* discover).toEqual([5001, 5002])
        expect(yield* client.foreignDevice).toEqual({ _tag: "Registered", bbmd: "10.0.5.1:47808", ttlSeconds: 60 })
        expect([...foreignDevices.keys()]).toEqual(["10.0.0.1:47808"])
      }).pipe(Effect.scoped)
  )

  it.effect("finds nothing without it: the same network with foreignDevice off", () =>
    Effect.gen(function* () {
      const { client, foreignDevices, discover } = yield* withBbmd({}, { foreignDevice: false })
      expect(yield* discover).toEqual([])
      expect(yield* client.foreignDevice).toEqual({ _tag: "Off" })
      expect(foreignDevices.size).toBe(0)
    }).pipe(Effect.scoped)
  )

  it.effect("is refused when the BBMD's table is full, and every one it holds is still renewed", () =>
    Effect.gen(function* () {
      const { network, foreignDevices } = yield* withBbmd({}, { foreignDevice: false })
      for (let index = 0; index < MAX_FOREIGN_DEVICES; index++) {
        foreignDevices.set(`10.1.0.${index}:47808`, { address: at("10.1.0.1"), expiresAt: Infinity })
      }
      const socket = yield* network.host("10.0.0.9").udp({ address: "10.0.0.9", port: 47_808 })
      const [reader, writer] = [yield* socket.reader, yield* socket.writer]
      const register = Effect.gen(function* () {
        yield* writer.write({ payload: encodeRegisterForeignDevice(60), address: at("10.0.5.1") })
        const answers = yield* reader.pull
        return answers.map((answer) => hex(answer.payload))
      })
      expect(yield* register).toEqual([hex(encodeBvlcResult(BvlcResultCode.RegisterForeignDeviceNak))])
      foreignDevices.delete("10.1.0.1:47808")
      expect(yield* register).toEqual([hex(encodeBvlcResult(BvlcResultCode.Success))])
      expect(foreignDevices.size).toBe(MAX_FOREIGN_DEVICES)
      expect(yield* register).toEqual([hex(encodeBvlcResult(BvlcResultCode.Success))])
    }).pipe(Effect.scoped)
  )

  it.effect("is renewed at half its time-to-live, so the BBMD's entry never runs out", () =>
    Effect.gen(function* () {
      const { client, foreignDevices } = yield* withBbmd({})
      yield* client.foreignDevice
      const first = foreignDevices.get("10.0.0.1:47808")?.expiresAt ?? 0
      // Kept for the time-to-live and 30 seconds (Annex J.5.2.3).
      expect(first).toBe(90_000)
      yield* TestClock.adjust("29 seconds")
      expect(foreignDevices.get("10.0.0.1:47808")?.expiresAt).toBe(first)
      yield* TestClock.adjust("2 seconds")
      expect(foreignDevices.get("10.0.0.1:47808")?.expiresAt).toBe(first + 30_000)
      // An hour on, the entry is still there.
      yield* TestClock.adjust("1 hour")
      expect(foreignDevices.size).toBe(1)
    }).pipe(Effect.scoped)
  )

  it.effect("says when the BBMD refuses it, and registers once the BBMD takes foreign devices", () =>
    Effect.gen(function* () {
      const table: { acceptForeignDevices: boolean } = { acceptForeignDevices: false }
      const { client, foreignDevices, discover } = yield* withBbmd(table)
      expect(yield* client.foreignDevice).toEqual({
        _tag: "Refused",
        bbmd: "10.0.5.1:47808",
        code: BvlcResultCode.RegisterForeignDeviceNak
      })
      // Its broadcast is refused too, so nothing answers.
      expect(yield* discover).toEqual([])
      table.acceptForeignDevices = true
      yield* TestClock.adjust("1 minute")
      expect((yield* client.foreignDevice)._tag).toBe("Registered")
      expect(foreignDevices.size).toBe(1)
      expect(yield* discover).toEqual([5001, 5002])
    }).pipe(Effect.scoped)
  )

  it.effect("asks a BBMD that refuses again only when the retry is due, however many Who-Is go out", () =>
    Effect.gen(function* () {
      const network = makeMemoryNetwork()
      const bbmd = yield* network.host("10.0.5.1").udp({ address: "10.0.5.1", port: 47_808 })
      const reader = yield* bbmd.reader
      const writer = yield* bbmd.writer
      const seen = { registrations: 0, broadcasts: 0 }
      // A BBMD that takes no foreign devices: a NAK for each registration and each broadcast.
      yield* Effect.forever(
        Effect.flatMap(reader.pull, (datagrams) =>
          Effect.forEach(
            datagrams,
            (datagram) => {
              const bvlc = decodeBvlc(datagram.payload)
              if (bvlc instanceof Error) return Effect.void
              const registration = bvlc.fn === BvlcFunction.RegisterForeignDevice
              if (registration) seen.registrations++
              else seen.broadcasts++
              return writer.write({
                payload: encodeBvlcResult(
                  registration
                    ? BvlcResultCode.RegisterForeignDeviceNak
                    : BvlcResultCode.DistributeBroadcastToNetworkNak
                ),
                address: datagram.address
              })
            },
            { discard: true }
          )
        )
      ).pipe(Effect.forkScoped)
      const socket = yield* network.host("10.0.0.1").udp({ address: "10.0.0.1", port: 47_808 })
      const client = yield* makeBacnetClient(socket, {
        broadcastAddress: at("10.0.0.255", 47_999),
        bbmdAddress: at("10.0.5.1"),
        foreignDevice: { ttlSeconds: 300 },
        requestTimeout: "100 millis",
        retries: 0
      })
      expect((yield* client.foreignDevice)._tag).toBe("Refused")
      // Five devices looked for, none found: no broadcast goes to the BBMD, and no registration beyond the first.
      for (const instance of [1, 2, 3, 4, 5]) {
        const locating = yield* Effect.forkChild(Effect.flip(client.locate(instance)))
        yield* TestClock.adjust("200 millis")
        yield* Fiber.join(locating)
      }
      expect(seen).toEqual({ registrations: 1, broadcasts: 0 })
      // The retry comes when its pause is over: 5 s, then 10 s.
      yield* TestClock.adjust("5 seconds")
      expect(seen.registrations).toBe(2)
      yield* TestClock.adjust("10 seconds")
      expect(seen.registrations).toBe(3)
    }).pipe(Effect.scoped)
  )

  it.effect("says when nothing answers at the BBMD's address, and keeps trying", () =>
    Effect.gen(function* () {
      const { network, client, foreignDevices } = yield* withBbmd({})
      yield* client.foreignDevice
      network.partition("10.0.5.1", true)
      yield* TestClock.adjust("40 seconds")
      expect(yield* client.foreignDevice).toEqual({ _tag: "NoAnswer", bbmd: "10.0.5.1:47808" })
      network.partition("10.0.5.1", false)
      yield* TestClock.adjust("1 minute")
      expect((yield* client.foreignDevice)._tag).toBe("Registered")
      expect(foreignDevices.size).toBe(1)
    }).pipe(Effect.scoped)
  )

  it.effect("registers again at once when a BBMD that restarted refuses its broadcast", () =>
    Effect.gen(function* () {
      const { foreignDevices, discover } = yield* withBbmd({})
      expect(yield* discover).toEqual([5001, 5002])
      // The BBMD lost its table: the next broadcast gets a NAK, and the one after that goes through.
      foreignDevices.clear()
      expect(yield* discover).toEqual([])
      expect(foreignDevices.size).toBe(1)
      expect(yield* discover).toEqual([5001, 5002])
    }).pipe(Effect.scoped)
  )

  it.effect("takes a BVLC-Result only from the BBMD", () =>
    Effect.gen(function* () {
      const network = makeMemoryNetwork()
      const stranger = yield* network.host("10.0.9.9").udp({ address: "10.0.9.9", port: 47_808 })
      yield* stranger.reader
      const strangerWriter = yield* stranger.writer
      const socket = yield* network.host("10.0.0.1").udp({ address: "10.0.0.1", port: 47_808 })
      const client = yield* makeBacnetClient(socket, {
        broadcastAddress: at("10.0.0.255", 47_999),
        bbmdAddress: at("10.0.5.1"),
        foreignDevice: { ttlSeconds: 60 },
        requestTimeout: "1 second"
      })
      yield* strangerWriter.write({ payload: encodeBvlcResult(BvlcResultCode.Success), address: at("10.0.0.1") })
      yield* TestClock.adjust("2 seconds")
      expect(yield* client.foreignDevice).toEqual({ _tag: "NoAnswer", bbmd: "10.0.5.1:47808" })
    }).pipe(Effect.scoped)
  )
})
