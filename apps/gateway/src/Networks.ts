/**
 * This machine's IPv4 networks, as discovery and `doctor network` use them: each LAN with its subnet and broadcast
 * address, wired before Wi-Fi where the interface's name tells (`eth*`, `en*` before `wl*`; macOS names both `enN`,
 * so there the system's order stays), and the point-to-point links (a VPN such as Tailscale or WireGuard: a /32 that
 * reaches addresses but carries no broadcast) apart from them.
 *
 * A link-local network (169.254.0.0/16) is a LAN here: two machines on a cable with no DHCP server between them each
 * take such an address by themselves, which is how a laptop reaches a demo device on a direct cable.
 */
import type { GatewayConfig } from "@ot-gateway/core"
import { Result, Schema } from "effect"
import type { NetworkInterfaceInfo } from "node:os"

/** `lan`: a network with a DHCP server or a fixed address; `link-local`: 169.254/16, an address the machine took itself. */
export type LanKind = "lan" | "link-local"

/** An IPv4 interface on a LAN, its subnet and the broadcast address of that subnet. */
export interface LanInterface {
  readonly name: string
  readonly address: string
  readonly broadcast: string
  readonly netmask: string
  /** The netmask's length: 24 for 255.255.255.0. */
  readonly prefix: number
  readonly kind: LanKind
}

/** A point-to-point link: an address with a /32 netmask, as a VPN gives one. */
export interface PointToPoint {
  readonly name: string
  readonly address: string
}

/** What `os.networkInterfaces()` returns. */
export type InterfaceTable = Readonly<Record<string, ReadonlyArray<NetworkInterfaceInfo> | undefined>>

/** The broadcast `bacnet.broadcastAddress` defaults to: the limited broadcast, which leaves through the default route. */
export const LIMITED_BROADCAST = "255.255.255.255"

const toNumber = (address: string) => address.split(".").reduce((value, octet) => value * 256 + Number(octet), 0)
const toAddress = (value: number) => [24, 16, 8, 0].map((shift) => Math.floor(value / 2 ** shift) % 256).join(".")

/**
 * Interfaces of container and VM networks: the host side of Docker's bridges (`docker0`, and `br-` with the network's
 * 12-hex id, so that a LAN bridge such as `br-lan` stays), their veth pairs, libvirt's.
 */
const virtualInterface = /^(docker|br-[0-9a-f]{12}$|veth|virbr|cni|flannel|cali)/

/** 0 for a wired interface by its name, 2 for Wi-Fi, 1 for one whose name does not say. */
const wiredRank = (name: string) => (/^(eth|en)/.test(name) ? 0 : name.startsWith("wl") ? 2 : 1)

const isLinkLocal = (address: string) => address.startsWith("169.254.")

/** The netmask's length, for a contiguous netmask. */
const prefixOf = (netmask: string) => {
  const value = toNumber(netmask)
  let bits = 0
  while (bits < 32 && Math.floor(value / 2 ** (31 - bits)) % 2 === 1) bits++
  return bits
}

/**
 * Every IPv4 LAN interface with its subnet's broadcast address, wired first: loopback, point-to-point links and the
 * bridges of containers and VMs left out.
 */
export const lanInterfaces = (interfaces: InterfaceTable): ReadonlyArray<LanInterface> =>
  Object.entries(interfaces)
    .flatMap(([name, addresses]) =>
      (addresses ?? []).flatMap((info): ReadonlyArray<LanInterface> => {
        if (info.family !== "IPv4" || info.internal || info.netmask === "255.255.255.255") return []
        if (virtualInterface.test(name)) return []
        // A contiguous netmask: the subnet holds `size` addresses, and the broadcast is its last.
        const size = 2 ** 32 - toNumber(info.netmask)
        const broadcast = toAddress(Math.floor(toNumber(info.address) / size) * size + size - 1)
        return [
          {
            name,
            address: info.address,
            broadcast,
            netmask: info.netmask,
            prefix: prefixOf(info.netmask),
            kind: isLinkLocal(info.address) ? "link-local" : "lan"
          }
        ]
      })
    )
    .map((lan, index) => ({ lan, index }))
    .toSorted((a, b) => wiredRank(a.lan.name) - wiredRank(b.lan.name) || a.index - b.index)
    .map(({ lan }) => lan)

/** The point-to-point links (an IPv4 address with a /32 netmask, a VPN's), which `lanInterfaces` leaves out. */
export const pointToPointInterfaces = (interfaces: InterfaceTable): ReadonlyArray<PointToPoint> =>
  Object.entries(interfaces).flatMap(([name, addresses]) =>
    (addresses ?? []).flatMap((info) =>
      info.family === "IPv4" && !info.internal && info.netmask === "255.255.255.255"
        ? [{ name, address: info.address }]
        : []
    )
  )

/** Whether `address` (an IPv4 address, without a port) is in the subnet of `lan`. */
export const inSubnet = (address: string, lan: Pick<LanInterface, "address" | "netmask">) => {
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(address)) return false
  const size = 2 ** 32 - toNumber(lan.netmask)
  return Math.floor(toNumber(address) / size) === Math.floor(toNumber(lan.address) / size)
}

/** The network `address` is on, of `lans`: the first whose subnet holds it. */
export const networkOf = (address: string, lans: ReadonlyArray<LanInterface>) =>
  lans.find((lan) => inSubnet(address, lan))

/** The networks one per line or in a list: `eth0 192.168.20.14/24`. */
export const networkText = (lan: Pick<LanInterface, "name" | "address" | "prefix">) =>
  `${lan.name} ${lan.address}/${lan.prefix}`

/** `--interface` named no network of this machine: the message lists the ones it has. */
export class UnknownInterface extends Schema.TaggedError<UnknownInterface>()("UnknownInterface", {
  message: Schema.String,
  code: Schema.Literal("unknown-interface"),
  hint: Schema.String,
  next: Schema.String
}) {}

/** The failure for `--interface name` when this machine has no LAN by that name. */
export const unknownInterface = (name: string, lans: ReadonlyArray<LanInterface>, cli = "ot-gateway") =>
  new UnknownInterface({
    code: "unknown-interface",
    message:
      lans.length === 0
        ? `no network ${name} on this machine: it has no LAN with an IPv4 address`
        : `no network ${name} on this machine; its networks: ${lans.map(networkText).join(", ")}`,
    hint: "give --interface one of the names listed, or leave it out to ask every network",
    next: `${cli} doctor network`
  })

/** The host of a `bacnet.broadcastAddress` (`ip` or `ip:port`). */
export const broadcastHost = (setting: string) => setting.split(":")[0] ?? setting

/**
 * The networks a Who-Is goes to, each to its broadcast: only `interface` when it is named; none when a device is
 * asked by `address` or the config names a broadcast of its own (which is respected as it is); otherwise every LAN
 * of this machine. An empty list leaves the config's broadcast (the limited broadcast without LANs).
 */
export const whoIsNetworks = (
  bacnet: Pick<GatewayConfig["bacnet"], "broadcastAddress">,
  lans: ReadonlyArray<LanInterface>,
  options: { readonly address?: string | undefined; readonly interface?: string | undefined } = {},
  cli = "ot-gateway"
): Result.Result<ReadonlyArray<LanInterface>, UnknownInterface> => {
  if (options.interface !== undefined) {
    const named = lans.filter((lan) => lan.name === options.interface)
    return named.length === 0 ? Result.fail(unknownInterface(options.interface, lans, cli)) : Result.succeed(named)
  }
  if (options.address !== undefined) return Result.succeed([])
  if (broadcastHost(bacnet.broadcastAddress) !== LIMITED_BROADCAST) return Result.succeed([])
  return Result.succeed(lans)
}

/**
 * Whether a Who-Is to `asked` also goes to the limited broadcast: when every network is asked (no `--interface`), so
 * that a device on the default route's wire with an address outside its subnet (a factory address while it is
 * commissioned) still answers, as it did when discovery sent only the limited broadcast.
 */
export const alsoLimitedBroadcast = (
  asked: ReadonlyArray<LanInterface>,
  options: { readonly interface?: string | undefined } = {}
) => asked.length > 0 && options.interface === undefined

/** The broadcast addresses of `lans`, each once, in their order. */
export const broadcastsOf = (lans: ReadonlyArray<LanInterface>) => [...new Set(lans.map((lan) => lan.broadcast))]
