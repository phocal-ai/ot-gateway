/**
 * `ot-gateway doctor network`: this machine's networks, as BACnet discovery sees them, one finding each, for a box
 * with an uplink and a BACnet VLAN, a laptop on a direct cable to a demo device, or a gateway reached over a VPN.
 *
 *   config       the config, when there is one (`./ot-gateway.json` or the one named): its bacnet block is checked too
 *   network      each LAN with its subnet and broadcast (a link-local one is a direct cable, not a fault), each
 *                point-to-point link (a VPN: addresses, no broadcast), and none at all is a failure; then one
 *                read-only Who-Is, sent twice, to every LAN's broadcast in one short window, and how many BACnet devices answered
 *                on each; then, with a config, bacnet.broadcastAddress against these networks
 *
 * It works without a config (a fresh box, a demo kit). Nothing is written anywhere; the only traffic is the Who-Is,
 * which is skipped while another program (a running gateway) holds the BACnet/IP port.
 */
import { type FoundDevice as LinkFoundDevice, makeBacnetNetwork } from "@ot-gateway/bacnet"
import type { GatewayConfig, Network } from "@ot-gateway/core"
import { type Duration, Effect, Result } from "effect"
import * as NetAddress from "effect/net/NetAddress"
import { networkInterfaces } from "node:os"
import { discoveryDefaults, whoIsOnEachNetwork } from "./Discover.ts"
import {
  commandFor,
  type DoctorReport,
  type Finding,
  networkConfigFindings,
  ONE_SHOT,
  otGatewayCommand,
  type PortHolder,
  portOwnerCommand,
  report
} from "./Doctor.ts"
import { defaultConfigPath } from "./Import.ts"
import { loadConfig } from "./LoadConfig.ts"
import {
  broadcastHost,
  type InterfaceTable,
  type LanInterface,
  lanInterfaces,
  LIMITED_BROADCAST,
  networkOf,
  pointToPointInterfaces
} from "./Networks.ts"
import { plural } from "./Words.ts"

/** Discovery here is BACnet/IP's: every address is an IP address and port. */
type FoundDevice = LinkFoundDevice<NetAddress.InetAddress>

/** How long the Who-Is answers are collected, every network in one window. */
export const NETWORK_LISTEN = "2 seconds"

export interface NetworkDoctorOptions {
  /** How the user runs the CLI (`ot-gateway`, `npx ot-gateway`), for the commands in `next`. */
  readonly cli?: string
  /** Send the Who-Is through this network instead of Node's (tests). */
  readonly network?: Pick<Network, "udp">
  /** The platform the commands in `next` are for (`process.platform`). */
  readonly platform?: string
  /** The processes that hold a UDP port (Doctor.ts), to tell a running gateway from another program. */
  readonly portHolders?: (port: number) => Effect.Effect<ReadonlyArray<PortHolder>>
  /** This machine's interfaces (`os.networkInterfaces()`), read from the system when not given. */
  readonly interfaces?: InterfaceTable
  /** How long to listen for answers (`NETWORK_LISTEN`). */
  readonly listen?: Duration.Input
}

/** What `doctor network --json` prints: doctor's report, `config` null when no config was read. */
export type NetworkDoctorReport = Omit<DoctorReport, "config"> & { readonly config: string | null }

/** A LAN in a finding: its address and subnet, and what it is. */
export const lanMessage = (lan: LanInterface) =>
  lan.kind === "link-local"
    ? `${lan.address}/${lan.prefix}, link-local: no DHCP server answered here, which is normal for a cable straight to one device`
    : `${lan.address}/${lan.prefix}, broadcast ${lan.broadcast}`

const hostOf = (device: FoundDevice) => NetAddress.formatHost(device.address)

/** How many BACnet devices answered on a network. */
const answeredText = (count: number) =>
  count === 0 ? "no BACnet device answered" : `${plural(count, "BACnet device")} answered`

/** Why the Who-Is was not sent: the BACnet/IP port is held, and by whom when that can be told. */
const portHeld = Effect.fnUntraced(function* (
  port: number,
  bind: string,
  options: {
    readonly portHolders: NetworkDoctorOptions["portHolders"]
    readonly status: string
    readonly platform: string
  }
) {
  const holders = options.portHolders === undefined ? [] : yield* options.portHolders(port)
  const ours = holders.flatMap((holder) => {
    const what = otGatewayCommand(holder.command)
    return what === undefined ? [] : [{ pid: holder.pid, command: what.command }]
  })[0]
  const at = `UDP ${bind}:${port}`
  if (ours !== undefined && ours.command === "run") {
    return {
      check: "network",
      status: "skip",
      subject: "bacnet",
      message: `no Who-Is sent: ${at} is held by a running gateway (pid ${ours.pid}), which reads the BACnet devices`,
      code: "bacnet-port-in-use",
      hint: "ask the running gateway what it reads, or stop it to ask the networks from here",
      next: options.status
    } satisfies Finding
  }
  const holder =
    ours !== undefined
      ? `ot-gateway ${ours.command} (pid ${ours.pid})${ONE_SHOT.has(ours.command) ? ", which gives it back when it is done" : ""}`
      : "another program"
  return {
    check: "network",
    status: "skip",
    subject: "bacnet",
    message: `no Who-Is sent: ${at} is held by ${holder}`,
    code: "bacnet-port-in-use",
    hint: "only one program on a machine can hold the BACnet/IP port: stop it, or ask from another machine",
    next: portOwnerCommand(port, options.platform)
  } satisfies Finding
})

/** Who-Is to every LAN's broadcast, in one window: the devices that answered, or the finding that says why none. */
const askNetworks = Effect.fnUntraced(function* (
  settings: GatewayConfig["bacnet"],
  lans: ReadonlyArray<LanInterface>,
  options: {
    readonly network: Pick<Network, "udp"> | undefined
    readonly listen: Duration.Input
    readonly portHolders: NetworkDoctorOptions["portHolders"]
    readonly status: string
    readonly platform: string
  }
) {
  const opened = yield* Effect.result(makeBacnetNetwork(settings, options.network))
  if (Result.isFailure(opened)) {
    if (opened.failure.addressInUse === true) {
      return Result.fail(yield* portHeld(settings.port, settings.bindAddress, options))
    }
    return Result.fail<Finding>({
      check: "network",
      status: "skip",
      subject: "bacnet",
      message: `no Who-Is sent: the BACnet/IP port could not be opened: ${opened.failure.message}`,
      code: "bacnet-port-unavailable",
      hint: "check bacnet.bindAddress and bacnet.port, and that this user may open a UDP port"
    })
  }
  // Each network asked from its own address: from the BACnet port, macOS may send a link-local Who-Is with another
  // network's source address, and a device on the cable answers there.
  const sent = yield* Effect.result(
    Effect.map(
      whoIsOnEachNetwork(opened.success, settings, lans, true, { within: options.listen }, options.network),
      (asked) => asked.devices
    )
  )
  if (Result.isFailure(sent)) {
    return Result.fail<Finding>({
      check: "network",
      status: "skip",
      subject: "bacnet",
      message: `no Who-Is sent: ${sent.failure.message}`
    })
  }
  return Result.succeed<ReadonlyArray<FoundDevice>>(sent.success)
}, Effect.scoped)

/** The findings of `doctor network`, with a config at `path` when there is one; `named`: the user named that path. */
export const runNetworkDoctor = Effect.fn("runNetworkDoctor")(function* (
  path: string,
  named: boolean,
  options: NetworkDoctorOptions = {}
) {
  const cli = options.cli ?? "ot-gateway"
  const platform = options.platform ?? process.platform
  const command = commandFor(cli, path)
  const findings: Array<Finding> = []
  const loaded = yield* Effect.result(loadConfig(path))
  let config: GatewayConfig | undefined
  if (Result.isSuccess(loaded)) {
    config = loaded.success
    findings.push({
      check: "config",
      status: "ok",
      message: `${config.site}/${config.building} gateway ${config.id}: its bacnet block is checked against these networks`
    })
  } else {
    const error = loaded.failure
    const code = error._tag === "ConfigFileError" ? (error.code ?? "invalid-config") : "invalid-config"
    if (code === "no-config" && named) {
      // A config named that is not there is a typo: no traffic with other settings than the config's.
      const missing: Finding = {
        check: "config",
        status: "fail",
        message: `no config at ${path}`,
        code: "no-config",
        hint: `name the gateway's config, or leave it out to check this machine's networks alone: ${cli} doctor network`,
        next: `${cli} doctor network`
      }
      return { ...report(path, [missing]), config: path } satisfies NetworkDoctorReport
    }
    findings.push(
      code === "no-config"
        ? { check: "config", status: "skip", message: `no ${path} here: this machine's networks only` }
        : {
            check: "config",
            status: "fail",
            message: error.message.split("\n")[0] ?? error.message,
            code,
            hint: "every mistake with its path: ot-gateway check; the networks are checked without it",
            next: command("check")
          }
    )
  }

  const table = options.interfaces ?? networkInterfaces()
  const lans = lanInterfaces(table)
  const links = pointToPointInterfaces(table)
  if (lans.length === 0 && links.length === 0) {
    findings.push({
      check: "network",
      status: "fail",
      message: "no network besides loopback: this machine has no IPv4 address on any interface",
      code: "no-network",
      hint: "connect a cable or Wi-Fi and give the interface an address (DHCP, or a fixed one); on a direct cable both ends take a 169.254 address within about a minute",
      next: platform === "darwin" ? "ifconfig" : platform === "win32" ? "ipconfig" : "ip -4 address"
    })
  }

  const settings = config?.bacnet ?? (yield* discoveryDefaults).bacnet
  const asked =
    lans.length === 0
      ? undefined
      : yield* askNetworks(settings, lans, {
          network: options.network,
          listen: options.listen ?? NETWORK_LISTEN,
          portHolders: options.portHolders,
          status: command("status"),
          platform
        })
  const answered = asked !== undefined && Result.isSuccess(asked) ? asked.success : undefined
  for (const lan of lans) {
    const count = answered?.filter((device) => networkOf(hostOf(device), lans) === lan).length
    findings.push({
      check: "network",
      status: "ok",
      subject: lan.name,
      message: lanMessage(lan) + (count === undefined ? "" : `; ${answeredText(count)}`),
      network: { address: lan.address, prefix: lan.prefix, broadcast: lan.broadcast, kind: lan.kind }
    })
  }
  for (const link of links) {
    findings.push({
      check: "network",
      status: "ok",
      subject: link.name,
      message: `${link.address}/32, point-to-point (a VPN): reaches addresses, carries no broadcast: devices there are found with discover --address`,
      network: { address: link.address, prefix: 32, kind: "point-to-point" }
    })
  }
  if (asked !== undefined && Result.isFailure(asked)) findings.push(asked.failure)
  if (answered !== undefined) {
    const elsewhere = answered.filter((device) => networkOf(hostOf(device), lans) === undefined)
    if (elsewhere.length > 0) {
      findings.push({
        check: "network",
        status: "ok",
        subject: "bacnet",
        message: `${plural(elsewhere.length, "BACnet device")} answered from an address in none of these subnets (a factory address on one of these wires, or through a BBMD or a BACnet router)`
      })
    }
    // Only devices without an address rely on a broadcast: one asked at its address may be on a routed subnet.
    const expected =
      config?.devices.filter((device) => device.protocol === "bacnet-ip" && device.address === undefined) ?? []
    if (answered.length === 0 && expected.length > 0) {
      findings.push({
        check: "network",
        status: "warn",
        subject: "bacnet",
        message: `the config has ${plural(expected.length, "BACnet device")} without an address, found by broadcast, and none answered on any network of this machine`,
        code: "bacnet-no-answer",
        hint: "check that the devices are powered and on one of these networks (a VLAN needs its own interface here), that BACnet/IP is on for them, and that devices on other subnets have a BBMD; ask one device by its address",
        next: command("discover", "--address <ip>")
      })
    }
  }

  // With no network at all, no-network above says it.
  if (config !== undefined && (lans.length > 0 || links.length > 0)) {
    const relevant =
      config.devices.some((device) => device.protocol === "bacnet-ip") ||
      broadcastHost(config.bacnet.broadcastAddress) !== LIMITED_BROADCAST
    const heard = new Map((answered ?? []).map((device) => [device.instance, device]))
    if (relevant) {
      findings.push(
        ...networkConfigFindings(config, lans, {
          cli,
          path,
          links,
          addressOf: (instance) => {
            const device = heard.get(instance)
            if (device === undefined || device.network !== undefined || device.conflicts.length > 0) return undefined
            const host = hostOf(device)
            return device.address.port === 47_808 ? host : `${host}:${device.address.port}`
          }
        })
      )
    }
  }
  return {
    ...report(path, findings),
    config: config === undefined ? null : path
  } satisfies NetworkDoctorReport
})

/** The report as `formatDoctor` prints it: a report without a config counts as the default one, for `--all`. */
export const printableNetworkReport = (doctor: NetworkDoctorReport): DoctorReport => ({
  ...doctor,
  config: doctor.config ?? defaultConfigPath
})
