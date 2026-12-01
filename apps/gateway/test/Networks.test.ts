/**
 * This machine's networks as discovery and `doctor network` see them: LANs with their subnet and broadcast, wired
 * before Wi-Fi, link-local (a direct cable) told apart, point-to-point links (a VPN) apart from them, and which
 * networks a Who-Is goes to: every LAN with the default broadcast, one with --interface, none with --address or a
 * broadcast the config names.
 */
import { describe, expect, it } from "@effect/vitest"
import { Result } from "effect"
import type { NetworkInterfaceInfo } from "node:os"
import {
  alsoLimitedBroadcast,
  broadcastsOf,
  inSubnet,
  type LanInterface,
  lanInterfaces,
  networkOf,
  pointToPointInterfaces,
  whoIsNetworks
} from "../src/Networks.ts"

const ipv4 = (address: string, netmask: string, internal = false): NetworkInterfaceInfo => ({
  family: "IPv4",
  address,
  netmask,
  internal,
  mac: "00:00:00:00:00:00",
  cidr: null
})

/** A Linux gateway with an uplink, a BACnet VLAN, Wi-Fi, Docker's bridge and a VPN. */
const field = {
  lo: [ipv4("127.0.0.1", "255.0.0.0", true)],
  wlan0: [ipv4("10.1.0.7", "255.255.255.0")],
  "eth0.20": [ipv4("192.168.20.14", "255.255.255.0")],
  docker0: [ipv4("172.17.0.1", "255.255.0.0")],
  eth0: [
    ipv4("10.20.3.4", "255.255.240.0"),
    { ...ipv4("fe80::1", "ffff:ffff:ffff:ffff::"), family: "IPv6", scopeid: 4 } satisfies NetworkInterfaceInfo
  ],
  tailscale0: [ipv4("100.64.0.2", "255.255.255.255")]
}

describe("lanInterfaces", () => {
  it("gives each LAN's subnet and broadcast, wired first, and leaves loopback, IPv6, VPNs and bridges out", () => {
    expect(lanInterfaces(field)).toEqual([
      {
        name: "eth0.20",
        address: "192.168.20.14",
        broadcast: "192.168.20.255",
        netmask: "255.255.255.0",
        prefix: 24,
        kind: "lan"
      },
      {
        name: "eth0",
        address: "10.20.3.4",
        broadcast: "10.20.15.255",
        netmask: "255.255.240.0",
        prefix: 20,
        kind: "lan"
      },
      { name: "wlan0", address: "10.1.0.7", broadcast: "10.1.0.255", netmask: "255.255.255.0", prefix: 24, kind: "lan" }
    ])
  })

  it("keeps a LAN bridge (br-lan) and leaves Docker's br-<id> bridges out", () => {
    const router = {
      "br-lan": [ipv4("192.168.1.1", "255.255.255.0")],
      "br-3f2a9c81d0e4": [ipv4("172.18.0.1", "255.255.0.0")]
    }
    expect(lanInterfaces(router).map((lan) => lan.name)).toEqual(["br-lan"])
  })

  it("names a 169.254 address link-local, and keeps the system's order where the names do not tell (macOS)", () => {
    const mac = {
      en0: [ipv4("192.168.1.23", "255.255.255.0")],
      en7: [ipv4("169.254.12.7", "255.255.0.0")],
      utun3: [ipv4("100.64.0.9", "255.255.255.255")]
    }
    const lans = lanInterfaces(mac)
    expect(lans.map((lan) => [lan.name, lan.kind, lan.broadcast])).toEqual([
      ["en0", "lan", "192.168.1.255"],
      ["en7", "link-local", "169.254.255.255"]
    ])
    expect(pointToPointInterfaces(mac)).toEqual([{ name: "utun3", address: "100.64.0.9" }])
  })
})

describe("networkOf", () => {
  it("is the LAN whose subnet holds the address", () => {
    const lans = lanInterfaces(field)
    expect(networkOf("192.168.20.31", lans)?.name).toBe("eth0.20")
    expect(networkOf("10.20.9.200", lans)?.name).toBe("eth0")
    expect(networkOf("10.20.16.1", lans)).toBeUndefined()
    expect(inSubnet("not an address", { address: "10.0.0.1", netmask: "255.0.0.0" })).toBe(false)
  })
})

describe("whoIsNetworks", () => {
  const lans: ReadonlyArray<LanInterface> = lanInterfaces(field)
  const fallback = { broadcastAddress: "255.255.255.255" }

  it("asks every LAN with the default broadcast, each broadcast once", () => {
    const asked = Result.getOrThrow(whoIsNetworks(fallback, lans))
    expect(broadcastsOf(asked)).toEqual(["192.168.20.255", "10.20.15.255", "10.1.0.255"])
    expect(broadcastsOf([...asked, ...asked])).toHaveLength(3)
  })

  it("adds the limited broadcast when every network is asked, not for the one --interface names", () => {
    expect(alsoLimitedBroadcast(lans)).toBe(true)
    expect(alsoLimitedBroadcast(lans.slice(0, 1), { interface: "eth0.20" })).toBe(false)
    expect(alsoLimitedBroadcast([])).toBe(false)
  })

  it("leaves a broadcast the config names, and one device asked by address, as they are", () => {
    expect(Result.getOrThrow(whoIsNetworks({ broadcastAddress: "192.168.20.255" }, lans))).toEqual([])
    expect(Result.getOrThrow(whoIsNetworks({ broadcastAddress: "255.255.255.255:47809" }, lans))).toHaveLength(3)
    expect(Result.getOrThrow(whoIsNetworks(fallback, lans, { address: "192.168.20.31" }))).toEqual([])
  })

  it("asks only the network --interface names, whatever the config says, and lists the networks for a wrong name", () => {
    const one = Result.getOrThrow(whoIsNetworks({ broadcastAddress: "10.1.0.255" }, lans, { interface: "eth0.20" }))
    expect(one.map((lan) => lan.broadcast)).toEqual(["192.168.20.255"])
    const wrong = whoIsNetworks(fallback, lans, { interface: "eth1" }, "npx ot-gateway")
    expect(Result.isFailure(wrong) && wrong.failure).toMatchObject({
      _tag: "UnknownInterface",
      code: "unknown-interface",
      message:
        "no network eth1 on this machine; its networks: eth0.20 192.168.20.14/24, eth0 10.20.3.4/20, wlan0 10.1.0.7/24",
      next: "npx ot-gateway doctor network"
    })
  })
})
