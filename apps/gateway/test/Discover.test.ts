/**
 * The `--discover` draft: slugs from free-text names, ids unique within the
 * draft and against the config, and addresses only for devices on this
 * network that no other address answered for. A draft of devices that each
 * answered from one address and have objects is accepted by the config
 * schema as it is; one drafted with `points: []` (behind a router with no
 * objects read, or claimed from several addresses) is not, until someone
 * fills it in. End to end on an in-memory network: devices answering Who-Is
 * for the same instance from different addresses, and devices already in
 * the config.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { describe, expect, it } from "@effect/vitest"
import {
  type DescribedDevice,
  type FoundDevice,
  makeBacnetNetwork,
  makeSimulatedDevice,
  MAX_CONFLICTS,
  parseDeviceAddress,
  serveSimulatedDevice
} from "@ot-gateway/bacnet"
import { type BacnetDevice, makeMemoryNetwork, parseConfig } from "@ot-gateway/core"
import { Effect, Fiber, FileSystem, Result } from "effect"
import * as NetAddress from "effect/net/NetAddress"
import type * as DatagramSocket from "effect/socket/DatagramSocket"
import { TestClock, TestConsole } from "effect/testing"
import { stepUntil } from "./support/VirtualTime.ts"
import type { LanInterface } from "../src/Networks.ts"
import {
  broadcastEndpoints,
  broadcastToSave,
  discover,
  discoveredJson,
  type DiscoverOptions,
  foundOverview,
  overviewLines,
  selectDrafts,
  discoverToPointsList,
  discoveryDefaults,
  draftDevices,
  pointsListNext,
  draftPointsList,
  pointColumn,
  withoutDeviceName,
  printable,
  withoutControls,
  slugify,
  whoIsOnEachNetwork
} from "../src/Discover.ts"
import { devicesFromPointsList } from "../src/PointsList.ts"

const addressOf = (text: string) => Result.getOrThrow(parseDeviceAddress(text))

const found = (
  instance: number,
  at: string,
  described: DescribedDevice,
  options: { readonly routed?: boolean; readonly conflicts?: ReadonlyArray<string> } = {}
) => {
  const device: FoundDevice<NetAddress.InetAddress> = {
    instance,
    address: addressOf(at),
    maxApdu: 1476,
    segmentation: 3,
    vendorId: 260,
    ...(options.routed === true ? { network: { network: 5, address: new Uint8Array([7]) } } : {}),
    conflicts: (options.conflicts ?? []).map((other) => ({ address: addressOf(other) }))
  }
  return { device, described }
}

describe("slugify", () => {
  it("turns object names into config slugs", () => {
    expect(slugify("Ventilation 2 Supply Air Temp")).toBe("ventilation-2-supply-air-temp")
    expect(slugify("Kühlventil Stellung (%)")).toBe("kuhlventil-stellung")
    expect(slugify("  --Zone_3.Temp--  ")).toBe("zone_3-temp")
    expect(slugify("°C")).toBe("c")
    expect(slugify("★")).toBe("")
    expect(slugify("x".repeat(80))).toHaveLength(64)
  })
})

describe("printable", () => {
  it("keeps escape sequences a device put in its name off the terminal", () => {
    expect(printable("Ventilation 2\u001b]0;pwned\u0007\u001b[2J")).toBe("Ventilation 2?]0;pwned??[2J")
    expect(printable("Kühler‎")).toBe("Kühler?")
    expect(printable("x".repeat(500))).toHaveLength(120)
  })

  it("turns line and paragraph separators into ? too, so a name cannot start a line of its own", () => {
    expect(withoutControls("Pump 1\u2028ERROR fake line\u2029")).toBe("Pump 1?ERROR fake line?")
    expect(printable("a\u2028b")).toBe("a?b")
  })
})

/** Device 2001 as the config has it, with `device`'s keys. */
const configuredAhu = (device: object) =>
  Effect.map(
    parseConfig(
      JSON.stringify({
        site: "s",
        building: "b",
        mqtt: { url: "mqtt://broker" },
        devices: [{ protocol: "bacnet-ip", id: "ahu", deviceInstance: 2001, points: [fan], ...device }]
      })
    ),
    (config) => {
      const [ahu] = config.devices
      return ahu?.protocol === "bacnet-ip" ? ahu : undefined
    }
  )

describe("draftDevices", () => {
  it("keeps ids unique, falls back to type and instance, and gives a routed device its network and mac", () => {
    const draft = draftDevices(
      [
        found(2001, "10.0.0.5", {
          name: "Ventilation 2",
          listed: 5,
          objects: [
            { objectType: "analog-input", instance: 1, name: "Supply Temp", unit: "unit:DEG_C" },
            { objectType: "analog-input", instance: 2, name: "Supply Temp" },
            { objectType: "binary-output", instance: 3, name: "" },
            // The device's name again in front: the topic already has it.
            { objectType: "binary-input", instance: 4, name: "Ventilation 2 Fan Status" }
          ]
        }),
        found(2002, "10.0.0.6:47810", {
          name: "Ventilation 2",
          listed: 1,
          objects: [{ objectType: "analog-value", instance: 9, name: "Setpoint" }]
        }),
        found(3001, "10.0.0.1", { name: "", listed: 1, objects: [] }, { routed: true })
      ],
      ["energy-meter"]
    )
    expect(draft).toEqual([
      {
        protocol: "bacnet-ip",
        id: "ventilation-2",
        deviceInstance: 2001,
        address: "10.0.0.5",
        pollIntervalMs: 10_000,
        points: [
          {
            id: "supply-temp",
            name: "Supply Temp",
            unit: "unit:DEG_C",
            publish: { mode: "aggregate", intervalMs: 60_000 },
            objectType: "analog-input",
            instance: 1
          },
          {
            id: "supply-temp-2",
            name: "Supply Temp",
            publish: { mode: "aggregate", intervalMs: 60_000 },
            objectType: "analog-input",
            instance: 2
          },
          {
            id: "binary-output-3",
            name: "binary-output-3",
            publish: { mode: "change" },
            objectType: "binary-output",
            instance: 3
          },
          { id: "fan-status", name: "Fan Status", publish: { mode: "change" }, objectType: "binary-input", instance: 4 }
        ]
      },
      {
        protocol: "bacnet-ip",
        id: "ventilation-2-2002",
        deviceInstance: 2002,
        address: "10.0.0.6:47810",
        pollIntervalMs: 10_000,
        points: [
          {
            id: "setpoint",
            name: "Setpoint",
            publish: { mode: "change" },
            objectType: "analog-value",
            instance: 9
          }
        ]
      },
      // Behind a router: the router's address, with the device's network and MAC address there.
      {
        protocol: "bacnet-ip",
        id: "device-3001",
        deviceInstance: 3001,
        address: "10.0.0.1",
        network: 5,
        mac: "7",
        pollIntervalMs: 10_000,
        points: []
      }
    ])
  })

  it.effect("sends new points of a device in the config as its others when it says how or is read slowly", () =>
    Effect.gen(function* () {
      const objects = [{ objectType: "analog-input" as const, instance: 1, name: "Supply" }]
      const draftFor = (device: BacnetDevice | undefined) => {
        const input = found(2001, "10.0.0.5", { name: "AHU", listed: 1, objects })
        const [draft] = draftDevices([device === undefined ? input : { ...input, configured: device }])
        return draft
      }
      // Read every 5 s, sent on every read: the point is drafted like any other, and the device keeps its interval.
      const plain = draftFor(yield* configuredAhu({}))
      expect(plain?.pollIntervalMs).toBeUndefined()
      expect(plain?.points[0]?.publish).toEqual({ mode: "aggregate", intervalMs: 60_000 })
      // A device that says how its points go out, or is read less often than a drafted window: as its others.
      const fifteen = yield* configuredAhu({ publish: { mode: "aggregate", intervalMs: 900_000 } })
      expect(draftFor(fifteen)?.points[0]?.publish).toBeUndefined()
      const slow = yield* configuredAhu({ pollIntervalMs: 300_000 })
      expect(draftFor(slow)?.points[0]?.publish).toBeUndefined()
    })
  )

  it("leaves the address out for a device that more than one address answered for", () => {
    const [draft] = draftDevices([
      found(2001, "10.0.0.5", { name: "", listed: 0, objects: [] }, { conflicts: ["10.0.0.9:47809"] })
    ])
    expect(draft).toEqual({
      protocol: "bacnet-ip",
      id: "device-2001",
      deviceInstance: 2001,
      pollIntervalMs: 10_000,
      points: []
    })
  })

  it.effect("drafts devices the config schema accepts as they are", () =>
    Effect.gen(function* () {
      const draft = draftDevices([
        found(2001, "10.0.0.5", {
          name: "Boiler Plant",
          listed: 2,
          objects: [
            { objectType: "analog-input", instance: 1, name: "Flow Temp", unit: "unit:DEG_C" },
            { objectType: "multi-state-value", instance: 4, name: "Mode" }
          ]
        })
      ])
      const config = yield* parseConfig(
        JSON.stringify({ site: "s", building: "b", mqtt: { url: "mqtt://broker" }, devices: draft })
      )
      expect(config.devices.map((device) => device.id)).toEqual(["boiler-plant"])
      expect(config.devices[0]?.points.every((point) => !point.writable)).toBe(true)
    })
  )
})

const ahu = (instance: number, name = "Ventilation 2") =>
  makeSimulatedDevice({
    instance,
    name,
    objects: [
      {
        objectType: "analog-input",
        instance: 1,
        name: "Supply Temp",
        presentValue: { type: "real", value: 18.5 },
        units: 62
      },
      { objectType: "binary-output", instance: 2, name: "Fan", presentValue: { type: "enumerated", value: 1 } }
    ]
  })

const supplyTemp = {
  id: "supply-temp",
  name: "Supply Temp",
  unit: "unit:DEG_C",
  objectType: "analog-input",
  instance: 1
}
const fan = { id: "fan", name: "Fan", objectType: "binary-output", instance: 2 }
/** The two as discovery drafts them: the temperature read every 10 s and sent as a minute's aggregate, the fan on change. */
const supplyTempDraft = { ...supplyTemp, publish: { mode: "aggregate", intervalMs: 60_000 } }
const fanDraft = { ...fan, publish: { mode: "change" } }

/**
 * Serve an AHU with each instance from its own host, run `--discover` from
 * 10.0.0.1 with `devices` in the config, and return its stdout draft and
 * stderr.
 */
/** Answers every datagram with an I-Am for `instance` (ASHRAE 135 16.10.2): max APDU 1476, no segmentation, vendor 0. */
const answerWithIAm = (socket: DatagramSocket.DatagramSocket, instance: number) =>
  Effect.gen(function* () {
    const reader = yield* socket.reader
    const writer = yield* socket.writer
    const id = `02${instance.toString(16).padStart(6, "0")}`
    const payload = Uint8Array.from(Buffer.from(`810a001401001000c4${id}2205c491032100`, "hex"))
    yield* Effect.forkScoped(
      Effect.forever(
        Effect.flatMap(reader.pull, (datagrams) =>
          Effect.forEach(datagrams, ({ address }) => writer.write({ payload, address }), { discard: true })
        )
      )
    )
  })

const run = Effect.fnUntraced(
  function* (
    hosts: ReadonlyArray<{
      readonly ip: string
      readonly instance: number
      readonly port?: number
      readonly name?: string
      /** It answers Who-Is, and nothing else. */
      readonly onlyIAm?: boolean
    }>,
    devices: ReadonlyArray<unknown> = [],
    options: DiscoverOptions = {},
    /** Another program on the discovering host already holds its BACnet port. */
    portTaken = false,
    bacnet: object = {}
  ) {
    const network = makeMemoryNetwork()
    if (portTaken) {
      // Acquiring the reader binds the port, for as long as the run's scope.
      yield* Effect.flatMap(
        network.host("10.0.0.1").udp({ address: "0.0.0.0", port: 47_808 }),
        (socket) => socket.reader
      )
    }
    yield* Effect.forEach(hosts, ({ ip, instance, port, name, onlyIAm }) =>
      Effect.flatMap(network.host(ip).udp({ address: ip, port: port ?? 47_808 }), (socket) =>
        onlyIAm === true ? answerWithIAm(socket, instance) : serveSimulatedDevice(socket, ahu(instance, name))
      )
    )
    const config = yield* parseConfig(
      JSON.stringify({ site: "s", building: "b", mqtt: { url: "mqtt://broker" }, bacnet, devices })
    )
    const running = yield* discover(config, network.host("10.0.0.1"), options).pipe(Effect.forkChild)
    yield* TestClock.adjust("4 seconds")
    // Long enough for the reply timeouts and retries of a device asked at an address where nothing answers.
    yield* TestClock.adjust("60 seconds")
    yield* Fiber.join(running)
    const [draft] = yield* TestConsole.logLines
    const errors = yield* TestConsole.errorLines
    const parsed: {
      readonly devices: unknown
      readonly found: unknown
      readonly moved: unknown
      readonly next: unknown
    } = JSON.parse(String(draft))
    return {
      draft: { devices: parsed.devices },
      found: parsed.found,
      moved: parsed.moved,
      next: parsed.next,
      errors: errors.map(String),
      warnings: errors.map(String).filter((line) => line.includes("WARNING"))
    }
  },
  Effect.scoped,
  Effect.provide(TestConsole.layer)
)

const twoHosts = [
  { ip: "10.0.2.1", instance: 2001 },
  { ip: "10.0.2.2", instance: 2001 }
]

describe("discover", () => {
  it.effect("drafts one device without an address, and warns, when two addresses answer for its instance", () =>
    Effect.gen(function* () {
      const { draft, warnings } = yield* run(twoHosts)
      expect(draft).toEqual({
        devices: [
          { protocol: "bacnet-ip", id: "device-2001", deviceInstance: 2001, pollIntervalMs: 10_000, points: [] }
        ]
      })
      expect(warnings).toHaveLength(1)
      expect(warnings[0]).toContain("device 2001")
      expect(warnings[0]).toContain("10.0.2.1:47808, 10.0.2.2:47808.")
      expect(warnings[0]).toContain("Two devices may share instance 2001, or one device answers on several addresses.")
      expect(warnings[0]).toContain("Its draft entry has no address and no points.")
      expect(warnings[0]).toContain("a source you trust")
      expect(warnings[0]).toContain("the list only says which hosts to check")
    })
  )

  it.effect("says that the list may be incomplete once MAX_CONFLICTS other addresses answered", () =>
    Effect.gen(function* () {
      const hosts = Array.from({ length: MAX_CONFLICTS + 2 }, (_, index) => ({
        ip: `10.0.2.${index + 1}`,
        instance: 2001
      }))
      const { warnings } = yield* run(hosts)
      expect(warnings).toHaveLength(1)
      expect(warnings[0]?.match(/10\.0\.2\.\d+:47808/g)).toHaveLength(MAX_CONFLICTS + 1)
      expect(warnings[0]).toContain(" and possibly more.")
    })
  )

  it.effect("tells how to fix a device in the config that several addresses answer for, without a draft entry", () =>
    Effect.gen(function* () {
      const configured = { protocol: "bacnet-ip", id: "ahu", deviceInstance: 2001, points: [supplyTemp] }
      const { draft, errors, warnings } = yield* run(twoHosts, [configured])
      expect(draft).toEqual({ devices: [] })
      expect(warnings).toHaveLength(1)
      expect(warnings[0]).toContain("It is in the config as ahu: set its address from a source you trust")
      expect(warnings[0]).not.toContain("draft entry")
      expect(errors.some((line) => line.includes("already in the config as ahu"))).toBe(true)
    })
  )

  it.effect("reads a device in the config at its address and drafts the objects it has no point for", () =>
    Effect.gen(function* () {
      // The configured point names its type by number, and has the id the new point would get.
      const configured = {
        protocol: "bacnet-ip",
        id: "ahu",
        deviceInstance: 2001,
        address: "10.0.2.1",
        points: [{ id: "fan", name: "Supply Temp", objectType: "0", instance: 1 }]
      }
      const { draft, errors, warnings } = yield* run([{ ip: "10.0.2.1", instance: 2001 }], [configured])
      expect(draft).toEqual({
        devices: [
          {
            protocol: "bacnet-ip",
            id: "ahu",
            deviceInstance: 2001,
            address: "10.0.2.1",
            points: [{ ...fanDraft, id: "fan-2" }]
          }
        ]
      })
      expect(warnings).toEqual([])
      expect(errors.some((line) => line.includes("in the config as ahu, read at 10.0.2.1: 1 point"))).toBe(true)
    })
  )

  it.effect("names a device in the config that answered at another address, and the command that updates it", () =>
    Effect.gen(function* () {
      const configured = {
        protocol: "bacnet-ip",
        id: "ahu",
        deviceInstance: 2001,
        address: "10.0.2.1",
        points: [{ id: "fan", name: "Supply Temp", objectType: "0", instance: 1 }]
      }
      const { draft, errors, next, moved } = yield* run([{ ip: "10.0.2.7", instance: 2001 }], [configured], {
        configPath: "site/ot-gateway.json",
        command: "otg"
      })
      const command = "otg config set devices.ahu.address 10.0.2.7 --config=site/ot-gateway.json"
      expect(moved).toEqual([
        { id: "ahu", deviceInstance: 2001, from: "10.0.2.1", to: "10.0.2.7", writable: false, command }
      ])
      // A person checks the address first, so the command is in `moved` and the message, not the next step.
      expect(next).toEqual([
        "otg discover site/ot-gateway.json --save all",
        "otg discover site/ot-gateway.json --save ahu"
      ])
      // Read at the address it answered from, so its other objects are still drafted under its id.
      expect(draft).toEqual({
        devices: [
          {
            protocol: "bacnet-ip",
            id: "ahu",
            deviceInstance: 2001,
            address: "10.0.2.1",
            points: [{ ...fanDraft, id: "fan-2" }]
          }
        ]
      })
      expect(errors.some((line) => line.includes("in the config as ahu at 10.0.2.1, answered at 10.0.2.7"))).toBe(true)
      expect(errors.some((line) => line.includes("left out"))).toBe(false)
    })
  )

  it.effect("does not say a device moved to an address that answers no read", () =>
    Effect.gen(function* () {
      const configured = {
        protocol: "bacnet-ip",
        id: "ahu",
        deviceInstance: 2001,
        address: "10.0.2.1",
        points: [supplyTemp]
      }
      const { moved, next, errors } = yield* run([{ ip: "10.0.2.7", instance: 2001, onlyIAm: true }], [configured])
      expect(moved).toEqual([])
      expect(next).toEqual([])
      expect(errors.some((line) => line.includes("answers neither at 10.0.2.1"))).toBe(true)
    })
  )

  it.effect("leaves moving a device whose points take commands to a person", () =>
    Effect.gen(function* () {
      const writable = {
        protocol: "bacnet-ip",
        id: "ahu",
        deviceInstance: 2001,
        address: "10.0.2.1:47808",
        points: [{ ...supplyTemp, writable: true, limits: { min: 10, max: 30 } }]
      }
      const moved = yield* run([{ ip: "10.0.2.7", instance: 2001 }], [writable])
      expect(moved.moved).toMatchObject([{ id: "ahu", from: "10.0.2.1:47808", to: "10.0.2.7", writable: true }])
      expect(moved.next).not.toContainEqual(expect.stringContaining("config set"))
      expect(moved.errors.some((line) => line.includes("make them read-only (points read-only)"))).toBe(true)
      // Not read at an address nobody checked: what answers there drafts nothing under its id.
      expect(moved.draft).toEqual({ devices: [] })
    })
  )

  it.effect("leaves a device that still answers at its own address alone when it answers a broadcast elsewhere", () =>
    Effect.gen(function* () {
      // On a port a broadcast does not reach, and on another host as well: two networks, one device.
      const configured = {
        protocol: "bacnet-ip",
        id: "ahu",
        deviceInstance: 2001,
        address: "10.0.2.1:47809",
        points: [supplyTemp]
      }
      const hosts = [
        { ip: "10.0.2.1", instance: 2001, port: 47_809 },
        { ip: "10.0.2.7", instance: 2001 }
      ]
      const { moved, errors } = yield* run(hosts, [configured])
      expect(moved).toEqual([])
      expect(errors.some((line) => line.includes("in the config as ahu, read at 10.0.2.1:47809"))).toBe(true)
    })
  )

  it.effect("leaves a device that answered at its address alone, with or without the default port", () =>
    Effect.gen(function* () {
      const configured = {
        protocol: "bacnet-ip",
        id: "ahu",
        deviceInstance: 2001,
        address: "10.0.2.1:47808",
        points: [supplyTemp]
      }
      const { moved, next } = yield* run([{ ip: "10.0.2.1", instance: 2001 }], [configured])
      expect(moved).toEqual([])
      expect(next).not.toContainEqual(expect.stringContaining("config set"))
    })
  )

  it.effect("drafts a device that one address answered for with that address and its points", () =>
    Effect.gen(function* () {
      const { draft, warnings } = yield* run([{ ip: "10.0.2.1", instance: 2001 }])
      expect(draft).toEqual({
        devices: [
          {
            protocol: "bacnet-ip",
            id: "ventilation-2",
            deviceInstance: 2001,
            address: "10.0.2.1",
            pollIntervalMs: 10_000,
            points: [supplyTempDraft, fanDraft]
          }
        ]
      })
      expect(warnings).toEqual([])
    })
  )
})

/** A gateway on a BACnet VLAN and a laptop's direct cable (link-local), as `lanInterfaces` gives them. */
const twoNetworks: ReadonlyArray<LanInterface> = [
  {
    name: "eth0.20",
    address: "192.168.20.14",
    broadcast: "192.168.20.255",
    netmask: "255.255.255.0",
    prefix: 24,
    kind: "lan"
  },
  {
    name: "en7",
    address: "169.254.12.7",
    broadcast: "169.254.255.255",
    netmask: "255.255.0.0",
    prefix: 16,
    kind: "link-local"
  }
]

/** Where `broadcastEndpoints` sends for `twoNetworks`, as host:port, with and without the limited broadcast. */
const hosts = (limited: boolean) =>
  broadcastEndpoints({ broadcastAddress: "255.255.255.255:47809" }, twoNetworks, limited).map(
    (address) => `${NetAddress.formatHost(address)}:${address.port}`
  )

describe("discover on every network of this machine", () => {
  const onBoth = [
    { ip: "192.168.20.31", instance: 2001 },
    { ip: "169.254.3.3", instance: 2002 }
  ]

  it.effect("sends Who-Is to each network's broadcast and says which network each device answered on", () =>
    Effect.gen(function* () {
      const asked = yield* run(onBoth, [], { lans: twoNetworks })
      // And the limited broadcast: a device on the default route's wire with an address in no subnet answers it.
      expect(asked.errors[0]).toContain(
        "Who-Is to 192.168.20.255 (eth0.20), 169.254.255.255 (en7), 255.255.255.255 (the default route)"
      )
      expect(asked.found).toMatchObject([
        { deviceInstance: 2001, address: "192.168.20.31", network: "eth0.20" },
        { deviceInstance: 2002, address: "169.254.3.3", network: "en7" }
      ])
    })
  )

  it.effect("sends each network's Who-Is from that network's own address, so a device answers on its own network", () =>
    Effect.gen(function* () {
      const network = makeMemoryNetwork()
      // A device on the cable that records where each Who-Is came from.
      const sources: Array<string> = []
      const device = yield* network.host("169.254.3.3").udp({ address: "169.254.3.3", port: 47_808 })
      const reader = yield* device.reader
      yield* reader.pull.pipe(
        Effect.tap((batch) =>
          Effect.sync(() => sources.push(...batch.map((datagram) => NetAddress.formatHost(datagram.address))))
        ),
        Effect.forever,
        Effect.forkScoped
      )
      const config = yield* parseConfig(
        JSON.stringify({ site: "s", building: "b", mqtt: { url: "mqtt://broker" }, devices: [] })
      )
      const laptop = network.host("10.0.0.1")
      const main = yield* makeBacnetNetwork(config.bacnet, laptop)
      const asking = yield* whoIsOnEachNetwork(
        main,
        config.bacnet,
        twoNetworks,
        true,
        { within: "1 second" },
        laptop
      ).pipe(Effect.forkChild)
      yield* TestClock.adjust("2 seconds")
      yield* Fiber.join(asking)
      // Each network's own address, and the limited broadcast from the BACnet port.
      expect(new Set(sources)).toEqual(new Set(["192.168.20.14", "169.254.12.7", "10.0.0.1"]))
    }).pipe(Effect.scoped)
  )

  it.effect("takes one device on two networks of this machine for one, at the address on the wired network", () =>
    Effect.gen(function* () {
      // A Pi on the cable and on Wi-Fi answers on each; en7 is listed after eth0.20, so the VLAN's address wins.
      const both = [
        { ip: "169.254.3.3", instance: 2001 },
        { ip: "192.168.20.31", instance: 2001 }
      ]
      const { draft, warnings, errors } = yield* run(both, [], { lans: twoNetworks })
      expect(warnings).toEqual([])
      expect(draft).toEqual({
        devices: [
          {
            protocol: "bacnet-ip",
            id: "ventilation-2",
            deviceInstance: 2001,
            address: "192.168.20.31",
            pollIntervalMs: 10_000,
            points: [supplyTempDraft, fanDraft]
          }
        ]
      })
      expect(errors.some((line) => line.includes("one device on several networks of this machine"))).toBe(true)
    })
  )

  it.effect("keeps two answers for one instance a conflict when the names differ", () =>
    Effect.gen(function* () {
      const two = [
        { ip: "169.254.3.3", instance: 2001, name: "Pump" },
        { ip: "192.168.20.31", instance: 2001 }
      ]
      const { draft, warnings } = yield* run(two, [], { lans: twoNetworks })
      expect(warnings).toHaveLength(1)
      expect(draft).toEqual({
        devices: [
          { protocol: "bacnet-ip", id: "device-2001", deviceInstance: 2001, pollIntervalMs: 10_000, points: [] }
        ]
      })
    })
  )

  it.effect("keeps two answers for one instance a conflict when the device gives no name", () =>
    Effect.gen(function* () {
      const two = [
        { ip: "169.254.3.3", instance: 2001, name: "" },
        { ip: "192.168.20.31", instance: 2001, name: "" }
      ]
      const { warnings } = yield* run(two, [], { lans: twoNetworks })
      expect(warnings).toHaveLength(1)
    })
  )

  it.effect("keeps two answers for one instance on one network a conflict, even with the same name", () =>
    Effect.gen(function* () {
      const two = [
        { ip: "192.168.20.31", instance: 2001 },
        { ip: "192.168.20.32", instance: 2001 }
      ]
      const { warnings } = yield* run(two, [], { lans: twoNetworks })
      expect(warnings).toHaveLength(1)
      expect(warnings[0]).toContain("Two devices may share instance 2001")
    })
  )

  it.effect("keeps a broadcast the config names, and asks one network with --interface", () =>
    Effect.gen(function* () {
      const named = yield* run(onBoth, [], { lans: twoNetworks }, false, { broadcastAddress: "192.168.20.255" })
      expect(named.errors[0]).toContain("Who-Is to 192.168.20.255,")
      const one = yield* run(onBoth, [], { lans: twoNetworks, interface: "en7" })
      // The console is the test's: the second run's lines come after the first's.
      expect(one.errors.some((line) => line.startsWith("Who-Is to 169.254.255.255 (en7),"))).toBe(true)
      expect(one.errors.some((line) => line.includes("(the default route)") && line.includes("(en7)"))).toBe(false)
    })
  )

  it.effect(
    "refuses an interface this machine does not have, naming its networks, and --interface with --address",
    () =>
      Effect.gen(function* () {
        const unknown = yield* run(onBoth, [], { lans: twoNetworks, interface: "eth1" }).pipe(Effect.flip)
        expect(unknown).toMatchObject({
          _tag: "UnknownInterface",
          code: "unknown-interface",
          message: "no network eth1 on this machine; its networks: eth0.20 192.168.20.14/24, en7 169.254.12.7/16"
        })
        const both = yield* run(onBoth, [], { lans: twoNetworks, interface: "en7", address: "169.254.3.3" }).pipe(
          Effect.flip
        )
        expect(both.message).toContain("give one of them, not both")
      })
  )

  it("sends each network's broadcast once, on the config's port, and the limited broadcast when asked to", () => {
    expect(hosts(true)).toEqual(["192.168.20.255:47809", "169.254.255.255:47809", "255.255.255.255:47809"])
    expect(hosts(false)).toEqual(["192.168.20.255:47809", "169.254.255.255:47809"])
  })

  it.effect("names doctor network when nothing answered on any of them", () =>
    Effect.gen(function* () {
      const { errors } = yield* run([], [], { lans: twoNetworks })
      expect(errors.some((line) => line.includes("No device answered on eth0.20, en7"))).toBe(true)
      expect(errors.some((line) => line.includes("doctor network"))).toBe(true)
    })
  )
})

/** A BACnet device picked to save, with or without its address. */
const picked = (deviceInstance: number, address?: string) => ({
  protocol: "bacnet-ip",
  deviceInstance,
  ...(address === undefined ? {} : { address })
})

describe("broadcastToSave", () => {
  const networks = new Map<number, LanInterface>()
  for (const [index, lan] of twoNetworks.entries()) networks.set(2001 + index, lan)
  const device = picked

  it("writes nothing when every device has its address", () => {
    expect(broadcastToSave([device(2001, "192.168.20.31")], { networks, asked: twoNetworks })).toEqual({})
  })

  it("writes the broadcast of the network the devices without an address answered on", () => {
    expect(broadcastToSave([device(2001), device(2003, "10.0.0.1")], { networks, asked: twoNetworks })).toEqual({
      broadcast: "192.168.20.255"
    })
  })

  it("writes none, and says why, when they answered on different networks", () => {
    const saved = broadcastToSave([device(2001), device(2002)], { networks, asked: twoNetworks })
    expect(saved.broadcast).toBeUndefined()
    expect(saved.warning).toContain("2 devices without an address (2001, 2002)")
  })

  it("leaves the default broadcast alone, and says so, when the config has devices without an address already", () => {
    const config = { bacnet: { broadcastAddress: "255.255.255.255" }, devices: [device(3001), device(2001)] }
    const saved = broadcastToSave([device(2001)], { networks, asked: twoNetworks }, config)
    expect(saved.broadcast).toBeUndefined()
    expect(saved.warning).toContain("the config has 1 device without an address already (3001)")
    // The device picked again is not one of the others.
    expect(
      broadcastToSave([device(2001)], { networks, asked: twoNetworks }, { ...config, devices: [device(2001)] })
    ).toEqual({ broadcast: "192.168.20.255" })
  })

  it("says so when the config names a broadcast of its own that the devices do not answer on", () => {
    const own = { bacnet: { broadcastAddress: "10.9.9.255:47808" }, devices: [] }
    const saved = broadcastToSave([device(2001)], { networks, asked: [] }, own)
    expect(saved.broadcast).toBeUndefined()
    expect(saved.warning).toContain("bacnet.broadcastAddress is 10.9.9.255:47808")
    expect(
      broadcastToSave(
        [device(2001)],
        { networks, asked: [] },
        { ...own, bacnet: { broadcastAddress: "192.168.20.255" } }
      )
    ).toEqual({})
  })

  it("writes the only network's broadcast for a device it cannot place, as on a machine with one network", () => {
    expect(broadcastToSave([device(4001)], { networks: new Map(), asked: twoNetworks.slice(0, 1) })).toEqual({
      broadcast: "192.168.20.255"
    })
  })
})

describe("discover --address", () => {
  const twoPorts = [
    { ip: "10.0.2.1", instance: 2001 },
    { ip: "10.0.2.2", instance: 2002, port: 47_809 }
  ]

  it.effect("asks the one device at a known address, on a port a broadcast does not reach", () =>
    Effect.gen(function* () {
      const { draft, errors } = yield* run(twoPorts, [], { address: "10.0.2.2:47809" })
      expect(draft).toMatchObject({
        devices: [{ id: "ventilation-2", deviceInstance: 2002, address: "10.0.2.2:47809" }]
      })
      expect(errors[0]).toContain("Who-Is to 10.0.2.2:47809")
    })
  )

  it.effect("names the address and what to check when that device does not answer", () =>
    Effect.gen(function* () {
      const { draft, errors } = yield* run(twoPorts, [], { address: "10.0.2.9" })
      expect(draft).toEqual({ devices: [] })
      expect(errors.some((line) => line.includes("No device answered at 10.0.2.9"))).toBe(true)
    })
  )

  it.effect("points at --address when a broadcast finds nothing", () =>
    Effect.gen(function* () {
      const { errors } = yield* run([{ ip: "10.0.2.2", instance: 2002, port: 47_809 }])
      expect(errors.some((line) => line.includes("discover --address ip[:port]"))).toBe(true)
    })
  )

  it.effect("asks from a free port when another program holds the BACnet port", () =>
    Effect.gen(function* () {
      const { draft, errors } = yield* run(twoPorts, [], { address: "10.0.2.2:47809" }, true)
      expect(draft).toMatchObject({ devices: [{ id: "ventilation-2", deviceInstance: 2002 }] })
      expect(errors[0]).toBe("UDP 0.0.0.0:47808 is in use by another program; asking from a free port instead")
    })
  )

  it.effect("says to stop the other program or set bacnet.port when a broadcast finds the port taken", () =>
    Effect.gen(function* () {
      const error = yield* run(twoPorts, [], { configPath: "site/ot-gateway.json" }, true).pipe(Effect.flip)
      expect(error.message).toContain("the BACnet/IP port 0.0.0.0:47808 is in use by another program")
      expect(error.message).toContain('set "bacnet.port" in site/ot-gateway.json')
    })
  )

  it.effect("refuses an address that is not ip or ip:port", () =>
    Effect.gen(function* () {
      const config = yield* parseConfig(
        JSON.stringify({ site: "s", building: "b", mqtt: { url: "mqtt://broker" }, devices: [] })
      )
      const error = yield* discover(config, makeMemoryNetwork().host("10.0.0.1"), { address: "ahu.local" }).pipe(
        Effect.flip
      )
      expect(error.message).toContain("--address takes ip or ip:port")
    }).pipe(Effect.provide(TestConsole.layer))
  )
})

describe("draftPointsList", () => {
  it("writes a routed device's network and mac, which import reads back, and only then has the two columns", () =>
    Effect.gen(function* () {
      const objects = [{ objectType: "analog-input" as const, instance: 1, name: "Room temperature" }]
      const drafts = draftDevices([
        found(3001, "10.0.0.1", { name: "VAV 12", listed: 1, objects }, { routed: true }),
        found(2001, "10.0.0.5", { name: "Boiler", listed: 1, objects })
      ])
      const list = draftPointsList(drafts)
      expect(list.split("\n")[0]).toBe(
        "device,point,unit,interval_s,publish,publish_s,device_instance,address,network,mac,object_type,object_instance"
      )
      expect(list).toContain("3001,10.0.0.1,5,7,analog-input,1")
      expect(list).toContain("2001,10.0.0.5,,,analog-input,1")
      const [routed, plain] = yield* devicesFromPointsList(list)
      expect(routed?.protocol === "bacnet-ip" && [routed.address, routed.network, routed.mac]).toEqual([
        "10.0.0.1",
        5,
        "7"
      ])
      expect(plain?.protocol === "bacnet-ip" && [plain.address, plain.network, plain.mac]).toEqual([
        "10.0.0.5",
        undefined,
        undefined
      ])
      // A network without its mac is refused with the column to fill in.
      const broken = yield* Effect.flip(devicesFromPointsList(list.replace(",5,7,", ",5,,")))
      expect(broken.message).toContain("mac")
    }).pipe(Effect.runSync))

  it("writes the objects' Description after the point, which import reads back, and only then has the column", () =>
    Effect.gen(function* () {
      const drafts = draftDevices([
        found(2001, "10.0.0.5", {
          name: "Boiler",
          listed: 2,
          objects: [
            {
              objectType: "analog-input",
              instance: 1,
              name: "Flow temperature",
              description: "After the boiler\u0007 "
            },
            { objectType: "analog-input", instance: 2, name: "Return temperature" }
          ]
        })
      ])
      const list = draftPointsList(drafts)
      expect(list.split("\n")[0]).toBe(
        "device,point,description,unit,interval_s,publish,publish_s,device_instance,address,object_type,object_instance"
      )
      const [device] = yield* devicesFromPointsList(list)
      expect(device?.points.map((point) => [point.id, point.description])).toEqual([
        ["flow-temperature", "After the boiler?"],
        ["return-temperature", undefined]
      ])
    }).pipe(Effect.runSync))

  it("writes one row per object that import turns back into the same devices and point ids", () =>
    Effect.gen(function* () {
      const drafts = draftDevices([
        found(2001, "10.0.0.5", {
          name: "Ventilation 2",
          listed: 4,
          objects: [
            { objectType: "analog-input", instance: 1, name: "Supply Temp, °C", unit: "unit:DEG_C" },
            { objectType: "analog-input", instance: 2, name: "Supply Temp, °C" },
            { objectType: "binary-input", instance: 3, name: '=HYPERLINK("x")' },
            { objectType: "binary-output", instance: 4, name: "Fan" }
          ]
        })
      ])
      const list = draftPointsList(drafts)
      expect(list.split("\n")[0]).toBe(
        "device,point,unit,interval_s,publish,publish_s,device_instance,address,object_type,object_instance"
      )
      expect(list).toContain('ventilation-2,"Supply Temp, °C",unit:DEG_C,10,aggregate,60,2001,10.0.0.5,analog-input,1')
      expect(list).not.toContain("=HYPERLINK")
      const [device] = yield* devicesFromPointsList(list)
      expect(device?.id).toBe("ventilation-2")
      expect(device?.points.map((point) => point.id)).toEqual(drafts[0]?.points.map((point) => point.id))
      // Measurements read every 10 s and sent once a minute, states on change: written out, so the list shows where
      // to change it, and import gives the points what discover would have.
      expect(device?.pollIntervalMs).toBe(10_000)
      expect(device?.points.map((point) => point.publish)).toEqual(drafts[0]?.points.map((point) => point.publish))
      expect(device?.points.map((point) => point.publish?.mode)).toEqual(["aggregate", "aggregate", "change", "change"])
    }).pipe(Effect.runSync))

  it("names points without the device's name in front, and import keeps the ids and takes the names", () =>
    Effect.gen(function* () {
      const drafts = draftDevices([
        found(2001, "127.0.0.1:47809", {
          name: "heat-pump",
          listed: 4,
          objects: [
            { objectType: "analog-input", instance: 1, name: "Heat pump flow temperature", unit: "unit:DEG_C" },
            { objectType: "analog-input", instance: 2, name: "Heat Pump return temperature", unit: "unit:DEG_C" },
            { objectType: "binary-input", instance: 1, name: "compressor running" },
            // Made unique with a suffix: no name slugs to its id.
            { objectType: "binary-input", instance: 2, name: "Compressor running" }
          ]
        })
      ])
      const list = draftPointsList(drafts)
      expect(list.split("\n").slice(1, 5)).toEqual([
        "heat-pump,Flow temperature,unit:DEG_C,10,aggregate,60,2001,127.0.0.1:47809,analog-input,1",
        "heat-pump,Return temperature,unit:DEG_C,10,aggregate,60,2001,127.0.0.1:47809,analog-input,2",
        "heat-pump,Compressor running,,10,change,,2001,127.0.0.1:47809,binary-input,1",
        "heat-pump,compressor-running-2,,10,change,,2001,127.0.0.1:47809,binary-input,2"
      ])
      const [device] = yield* devicesFromPointsList(list)
      expect(device?.points.map((point) => [point.id, point.name])).toEqual([
        ["flow-temperature", "Flow temperature"],
        ["return-temperature", "Return temperature"],
        ["compressor-running", "Compressor running"],
        ["compressor-running-2", "Compressor running 2"]
      ])
    }).pipe(Effect.runSync))

  it("drops the device's name from a point's name in the config draft too: whole words, any case", () => {
    const [draft] = draftDevices([
      found(2001, "10.0.0.5", {
        name: "Heat pump",
        listed: 4,
        objects: [
          { objectType: "analog-input", instance: 1, name: "Heat pump flow temperature" },
          { objectType: "analog-input", instance: 2, name: "HEAT PUMP ★ return" },
          { objectType: "analog-input", instance: 3, name: "Heat pumps outside" },
          { objectType: "analog-input", instance: 4, name: "Heat pump" }
        ]
      })
    ])
    expect(draft?.points.map((point) => [point.id, point.name])).toEqual([
      ["flow-temperature", "Flow temperature"],
      ["return", "Return"],
      ["heat-pumps-outside", "Heat pumps outside"],
      // Nothing would be left: the name stays.
      ["heat-pump", "Heat pump"]
    ])
    expect(withoutDeviceName("Heat_pump_flow temp", "Heat pump")).toBe("Heat_pump_flow temp")
  })

  it("starts names with a letter or digit, and writes the id for one that would run as a formula", () => {
    expect(pointColumn({ id: "sum-a1", name: "=SUM(A1)" })).toBe("sum-a1")
    expect(pointColumn({ id: "x", name: "Heat pump =x" })).toBe("x")
    expect(pointColumn({ id: "flow", name: "Heat pump ★ flow" })).toBe("Flow")
    expect(pointColumn({ id: "flow-temp", name: "Heat_pump_flow temp" })).toBe("flow-temp")
  })
})

describe("discover --points-list", () => {
  it.effect("writes the devices not in the config yet, says how many, and fails on an existing file", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped()
      const path = `${directory}/points.csv`
      const network = makeMemoryNetwork()
      yield* Effect.forEach([2001, 2002], (instance, index) =>
        Effect.flatMap(
          network.host(`10.0.2.${index + 1}`).udp({ address: `10.0.2.${index + 1}`, port: 47_808 }),
          (socket) => serveSimulatedDevice(socket, ahu(instance))
        )
      )
      const config = yield* parseConfig(
        JSON.stringify({
          site: "s",
          building: "b",
          mqtt: { url: "mqtt://broker" },
          devices: [
            {
              protocol: "bacnet-ip",
              id: "ahu",
              deviceInstance: 2002,
              address: "10.0.2.2",
              points: [{ ...fan, objectType: "binary-output" }]
            }
          ]
        })
      )
      const running = yield* discoverToPointsList(config, path, network.host("10.0.0.1")).pipe(Effect.forkChild)
      // The file check before discovery is real I/O, so virtual time moves in steps until the fiber listens.
      yield* stepUntil(() => running.pollUnsafe() !== undefined, "200 millis", 30)
      const written = yield* Fiber.join(running)
      const next = `ot-gateway import ${path}`
      expect(written).toEqual({ path, devices: 1, points: 2, added: 2, skipped: 0, appended: false, next })
      expect(yield* fs.readDirectory(directory)).toEqual(["points.csv"])
      const list = yield* fs.readFileString(path)
      const devices = yield* devicesFromPointsList(list, ["ahu"])
      expect(devices.map((device) => device.id)).toEqual(["ventilation-2"])
      expect(devices[0]?.points.map((point) => point.id)).toEqual(["supply-temp", "fan"])
      const errors = (yield* TestConsole.errorLines).map(String)
      expect(errors.some((line) => line.includes("1 device already in the config are left out"))).toBe(true)
      expect(errors.some((line) => line.includes(`ot-gateway import ${path}`))).toBe(true)

      const exists = yield* Effect.flip(discoverToPointsList(config, path, network.host("10.0.0.1")))
      expect(exists._tag).toBe("DiscoverError")
      expect(exists.message).toBe(
        `${path} exists; add --append to add the devices found to it, give another file name, or move it away first. Nothing was written.`
      )
      expect(yield* fs.readFileString(path)).toBe(list)
    }).pipe(Effect.scoped, Effect.provide([TestConsole.layer, NodeServices.layer]))
  )

  it.effect("with append, adds to a hand-written list and skips what it has on a second run", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped()
      const path = `${directory}/points.csv`
      const modbus = "device;point;unit;host;register;type\nboiler;Supply temperature;°C;10.0.1.5;100;int16\n"
      yield* fs.writeFileString(path, modbus)
      const network = makeMemoryNetwork()
      yield* Effect.flatMap(network.host("10.0.2.1").udp({ address: "10.0.2.1", port: 47_808 }), (socket) =>
        serveSimulatedDevice(socket, ahu(2001))
      )
      const config = yield* parseConfig(
        JSON.stringify({ site: "s", building: "b", mqtt: { url: "mqtt://broker" }, devices: [] })
      )
      const appendOnce = Effect.gen(function* () {
        const options = { append: true, configPath: "/srv/site 1/ot-gateway.json" }
        const running = yield* discoverToPointsList(config, path, network.host("10.0.0.1"), options).pipe(
          Effect.forkChild
        )
        yield* stepUntil(() => running.pollUnsafe() !== undefined, "200 millis", 30)
        return yield* Fiber.join(running)
      })
      const next = `ot-gateway import ${path} '/srv/site 1/ot-gateway.json'`
      expect(yield* appendOnce).toEqual({ path, devices: 1, points: 2, added: 2, skipped: 0, appended: true, next })
      const list = yield* fs.readFileString(path)
      expect(list.split("\n")).toEqual([
        "device;point;unit;host;register;type;interval_s;publish;publish_s;device_instance;address;object_type;object_instance",
        "boiler;Supply temperature;°C;10.0.1.5;100;int16;;;;;;;",
        "ventilation-2;Supply Temp;unit:DEG_C;;;;10;aggregate;60;2001;10.0.2.1;analog-input;1",
        "ventilation-2;Fan;;;;;10;change;;2001;10.0.2.1;binary-output;2",
        ""
      ])
      const devices = yield* devicesFromPointsList(list)
      expect(devices.map((device) => device.id)).toEqual(["boiler", "ventilation-2"])
      expect(yield* fs.readDirectory(directory)).toEqual(["points.csv"])

      expect(yield* appendOnce).toEqual({ path, devices: 1, points: 2, added: 0, skipped: 2, appended: true })
      expect(yield* fs.readFileString(path)).toBe(list)
      const errors = (yield* TestConsole.errorLines).map(String)
      expect(errors.some((line) => line.includes("added 2 points, skipped 0 already in the list"))).toBe(true)
      expect(errors.some((line) => line.endsWith(`then: ${next}`))).toBe(true)
      expect(errors.some((line) => line.includes("added 0 points, skipped 2 already in the list"))).toBe(true)
    }).pipe(Effect.scoped, Effect.provide([TestConsole.layer, NodeServices.layer]))
  )

  it.effect("fails and writes no file when nothing answered", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped()
      const path = `${directory}/points.csv`
      const config = yield* parseConfig(
        JSON.stringify({ site: "s", building: "b", mqtt: { url: "mqtt://broker" }, devices: [] })
      )
      const running = yield* discoverToPointsList(config, path, makeMemoryNetwork().host("10.0.0.1")).pipe(
        Effect.flip,
        Effect.forkChild
      )
      yield* stepUntil(() => running.pollUnsafe() !== undefined, "200 millis", 30)
      const error = yield* Fiber.join(running)
      expect(error._tag).toBe("DiscoverError")
      expect(error.message).toBe(`no points to list; ${path} was not written.`)
      expect(yield* fs.exists(path)).toBe(false)
    }).pipe(Effect.scoped, Effect.provide([TestConsole.layer, NodeServices.layer]))
  )
})

describe("discover without a config", () => {
  it.effect("asks with the BACnet/IP defaults and no devices", () =>
    Effect.gen(function* () {
      const config = yield* discoveryDefaults
      expect(config.bacnet).toMatchObject({ port: 47808, broadcastAddress: "255.255.255.255" })
      expect(config.devices).toEqual([])
    })
  )

  it("names init --points as the next step, not import", () => {
    expect(pointsListNext("found list.csv", { noConfig: true })).toBe("ot-gateway init . --points 'found list.csv'")
    expect(pointsListNext("points.csv", { configPath: "ot-gateway.json" })).toBe(
      "ot-gateway import points.csv ot-gateway.json"
    )
  })
})

describe("discover's overview and --save", () => {
  const flow = {
    id: "flow",
    name: "Flow",
    publish: { mode: "aggregate" as const, intervalMs: 60_000 },
    objectType: "analog-input" as const,
    instance: 1
  }
  const boiler = {
    protocol: "bacnet-ip" as const,
    id: "boiler",
    deviceInstance: 1001,
    address: "10.0.2.1",
    points: [
      flow,
      {
        id: "return",
        name: "Return",
        publish: { mode: "aggregate" as const, intervalMs: 60_000 },
        objectType: "analog-input" as const,
        instance: 2
      },
      {
        id: "pump",
        name: "Pump",
        publish: { mode: "change" as const },
        objectType: "binary-output" as const,
        instance: 3
      }
    ]
  }
  const roof = { ...boiler, id: "ahu-1", deviceInstance: 1002, address: "10.0.2.2", points: [flow] }
  const shared = { protocol: "bacnet-ip" as const, id: "device-1003", deviceInstance: 1003, points: [] }
  const drafts = [boiler, roof, shared]
  const names = new Map([
    [1001, "Boiler"],
    [1002, "AHU 1 (roof)"]
  ])

  it("lists each device with its name, address, points and their object types", () => {
    const overview = foundOverview(drafts, names)
    expect(overview[0]).toEqual({
      id: "boiler",
      name: "Boiler",
      deviceInstance: 1001,
      address: "10.0.2.1",
      points: 3,
      objectTypes: { "analog-input": 2, "binary-output": 1 },
      inConfig: false
    })
    expect(overview[2]?.address).toBeNull()
    expect(overview[2]?.note).toContain("no points to read")
    expect(overviewLines(overview)).toEqual([
      "boiler (instance 1001 at 10.0.2.1): 3 points (2 analog-input, 1 binary-output)",
      'ahu-1 "AHU 1 (roof)" (instance 1002 at 10.0.2.2): 1 point (1 analog-input)',
      "device-1003 (instance 1003): 0 points; no points to read: it lists none, or more than one address answered"
    ])
  })

  it("selects all with points, or by id and instance, and refuses a name that matches nothing", () => {
    const ids = (selection: string, configured?: ReadonlySet<string>) =>
      Result.getOrThrow(selectDrafts(drafts, selection, configured)).picked.map((draft) => draft.id)
    expect(ids("all")).toEqual(["boiler", "ahu-1"])
    expect(ids("1002, boiler,1002")).toEqual(["ahu-1", "boiler"])
    // Saved before, with every point: unchanged, not a mistake, so the same save twice works.
    const again = Result.getOrThrow(selectDrafts(drafts, "device-1003,boiler", new Set(["device-1003"])))
    expect(again.picked.map((draft) => draft.id)).toEqual(["boiler"])
    expect(again.unchanged).toEqual(["device-1003"])
    expect(Result.getOrThrow(selectDrafts(drafts, "all", new Set(["device-1003"]))).unchanged).toEqual(["device-1003"])
    const unknown = selectDrafts(drafts, "boiler,chiller")
    expect(Result.isFailure(unknown) && unknown.failure).toBe(
      "no device found as chiller; found: boiler (1001), ahu-1 (1002)"
    )
    const empty = selectDrafts(drafts, "1003")
    expect(Result.isFailure(empty) && empty.failure).toContain("device-1003 has no points to read")
    expect(Result.isFailure(selectDrafts(drafts, " , "))).toBe(true)
  })

  it("prints the drafts with the overview and the commands that save them", () => {
    const printed = discoveredJson(drafts, names, new Set(), {
      configPath: "site/ot-gateway.json",
      command: "ot-gateway"
    })
    expect(printed.devices).toBe(drafts)
    expect(printed.found).toHaveLength(3)
    expect(printed.next).toEqual([
      "ot-gateway discover site/ot-gateway.json --save all",
      "ot-gateway discover site/ot-gateway.json --save boiler,ahu-1"
    ])
    expect(discoveredJson(drafts, names, new Set(), { noConfig: true }).next[0]).toContain("init . --site <site>")
    expect(discoveredJson([shared], names, new Set()).next).toEqual([])
    // A device the config has with every point is said to be there, not to have none.
    expect(discoveredJson([shared], names, new Set(["device-1003"])).found[0]).toMatchObject({
      inConfig: true,
      note: "in the config already, with every point it lists"
    })
  })
})
