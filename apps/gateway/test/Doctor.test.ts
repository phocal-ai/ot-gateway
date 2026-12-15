/**
 * `ot-gateway doctor`: every check in order on an in-memory network (a broker, a Modbus device and a BACnet device
 * that answer, or do not), read-only, and the pure parts: the clock, the disk, the devices a running gateway reports,
 * the next command and the two ways the report is printed.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { describe, expect, it } from "@effect/vitest"
import type { GatewayStatus } from "@ot-gateway/api"
import { makeSimulatedDevice, serveSimulatedDevice } from "@ot-gateway/bacnet"
import { makeMemoryNetwork, type MemoryNetwork, parseConfig } from "@ot-gateway/core"
import { makeRegisterBank, makeSimulatorControl, serveModbus } from "@ot-gateway/modbus"
import { makeBrokerControl, serveMqtt } from "@ot-gateway/mqtt"
import { Effect, FileSystem } from "effect"
import { join } from "node:path"
import {
  CLOCK_SLACK_MS,
  clockFinding,
  networkConfigFindings,
  deviceNext,
  devicesFromStatus,
  DISK_WARN_BYTES,
  diskFinding,
  doctorProblems,
  type Finding,
  formatDoctor,
  otGatewayCommand,
  report,
  runDoctor,
  telemetryFinding
} from "../src/Doctor.ts"
import { LOW_DISK_BYTES } from "../src/Host.ts"
import { type LanInterface, lanInterfaces } from "../src/Networks.ts"
import { printableNetworkReport, runNetworkDoctor } from "../src/NetworkDoctor.ts"
import { pidsIn } from "../src/PortHolders.ts"
import { defaultConfigPath } from "../src/Import.ts"

const configJson = (extra: { readonly modbusHost?: string; readonly bacnetInstance?: number } = {}) => ({
  site: "s",
  building: "b",
  mqtt: { url: "mqtt://10.0.0.2:1883" },
  bacnet: { requestTimeoutMs: 200, retries: 0 },
  devices: [
    {
      id: "meter",
      protocol: "modbus-tcp",
      host: extra.modbusHost ?? "10.0.0.5",
      unitId: 1,
      points: [{ id: "power", name: "Power", table: "holding", address: 100, dataType: "float32" }]
    },
    {
      id: "ahu",
      protocol: "bacnet-ip",
      deviceInstance: extra.bacnetInstance ?? 2001,
      address: "10.0.0.9",
      points: [{ id: "supply", name: "Supply", objectType: "analog-input", instance: 1 }]
    },
    {
      id: "pv",
      protocol: "simulator",
      points: [{ id: "power", name: "Power", waveform: "sine", min: 0, max: 10, periodSeconds: 60 }]
    }
  ]
})

/** A broker, a Modbus device and a BACnet device on `network`, until the scope closes. */
const building = (network: MemoryNetwork) =>
  Effect.gen(function* () {
    yield* serveMqtt(yield* network.listen("10.0.0.2", 1883), makeBrokerControl()).pipe(Effect.forkScoped)
    const control = makeSimulatorControl()
    const bank = makeRegisterBank()
    bank.holding.set(100, 0x4148)
    bank.holding.set(101, 0)
    yield* serveModbus(yield* network.listen("10.0.0.5", 502), bank, control).pipe(Effect.forkScoped)
    const socket = yield* network.host("10.0.0.9").udp({ address: "10.0.0.9", port: 47_808 })
    yield* serveSimulatedDevice(
      socket,
      makeSimulatedDevice({
        instance: 2001,
        name: "AHU",
        objects: [
          { objectType: "analog-input", instance: 1, name: "Supply", presentValue: { type: "real", value: 18 } }
        ]
      })
    )
    return control
  })

/** The config written to a folder of its own, for the run's scope. */
const writeConfig = (json: object) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const folder = yield* fs.makeTempDirectoryScoped()
    const path = join(folder, "ot-gateway.json")
    yield* fs.writeFileString(path, JSON.stringify(json))
    return path
  })

/** The commands a finding names, as `ot-gateway <name> [rest]`. */
const command = (name: string, rest = "") => ["ot-gateway", name, rest].filter((part) => part !== "").join(" ")

const byLabel = (findings: ReadonlyArray<Finding>) =>
  Object.fromEntries(findings.map((finding) => [finding.subject ?? finding.check, finding]))

const ipv4 = (address: string, netmask: string) => ({
  family: "IPv4" as const,
  address,
  netmask,
  internal: false,
  mac: "00:00:00:00:00:00",
  cidr: null
})

/** A field gateway: an uplink, a BACnet VLAN and a VPN; and a laptop's direct cable, link-local. */
const fieldInterfaces = {
  lo: [{ ...ipv4("127.0.0.1", "255.0.0.0"), internal: true }],
  eth0: [ipv4("10.0.0.1", "255.255.255.0")],
  "eth0.20": [ipv4("192.168.20.14", "255.255.255.0")],
  en7: [ipv4("169.254.12.7", "255.255.0.0")],
  tailscale0: [ipv4("100.64.0.2", "255.255.255.255")]
}
const vlanAndCable: ReadonlyArray<LanInterface> = lanInterfaces(fieldInterfaces)

describe("doctor on a network", () => {
  it.live("finds everything working, asks each device once and writes nothing", () =>
    Effect.gen(function* () {
      const network = makeMemoryNetwork()
      const control = yield* building(network)
      const path = yield* writeConfig(configJson())
      const doctor = yield* runDoctor(path, {
        env: {},
        network: network.host("10.0.0.1"),
        platform: "linux",
        lans: vlanAndCable
      })
      expect(doctor.findings.filter((finding) => finding.status === "fail")).toEqual([])
      expect(doctor.ok).toBe(true)
      expect(doctor.findings.map((finding) => [finding.check, finding.subject ?? null, finding.status])).toEqual([
        ["config", null, "ok"],
        ["broker", null, "ok"],
        // No status block: nothing to ask, so the devices are asked directly.
        ["gateway", null, "skip"],
        // The BACnet device has its address: the default broadcast is fine on two networks.
        ["network", null, "ok"],
        ["device", "meter", "ok"],
        ["device", "ahu", "ok"],
        ["device", "pv", "ok"],
        ["bacnet-port", null, "ok"],
        ["disk", expect.any(String), expect.stringMatching(/ok|skip/)],
        ["clock", null, "ok"],
        ["telemetry", null, "ok"]
      ])
      expect(byLabel(doctor.findings)["gateway"]?.code).toBe("no-status-page")
      expect(byLabel(doctor.findings)["ahu"]?.message).toBe("bacnet-ip device 2001: answered from 10.0.0.9:47808")
      expect(control.writes).toEqual([])
      expect(control.requests).toBe(1)
      expect(doctorProblems(doctor)).toBeUndefined()
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.live("names each problem with its code, hint and next command, and the first failure's command", () =>
    Effect.gen(function* () {
      const network = makeMemoryNetwork()
      yield* building(network)
      // Another program holds the BACnet/IP port on the gateway's machine.
      yield* Effect.flatMap(
        network.host("10.0.0.1").udp({ address: "0.0.0.0", port: 47_808 }),
        (socket) => socket.reader
      )
      const path = yield* writeConfig({
        ...configJson({ modbusHost: "10.0.0.6", bacnetInstance: 2002 }),
        mqtt: { url: "mqtt://10.0.0.3:1883" },
        // Nothing answers on its status port: the gateway is not running, so the port is someone else's.
        status: { port: 1 }
      })
      const doctor = yield* runDoctor(path, {
        network: network.host("10.0.0.1"),
        cli: "npx ot-gateway",
        platform: "linux"
      })
      const found = byLabel(doctor.findings)
      expect(doctor.ok).toBe(false)
      expect(found["broker"]).toMatchObject({ status: "fail", code: "broker-unreachable" })
      expect(found["broker"]?.next).toBe(`npx ot-gateway broker ${path}`)
      expect(found["meter"]).toMatchObject({
        status: "fail",
        code: "device-connection",
        hint: expect.stringContaining("switched on"),
        next: "npx ot-gateway probe 10.0.0.6 100"
      })
      expect(found["meter"]?.message).not.toContain(";")
      expect(found["meter"]?.detail).toContain("check the host")
      expect(found["ahu"]).toMatchObject({
        status: "fail",
        code: "device-connection",
        message: "device 2002 not found at 10.0.0.9: no I-Am answered",
        hint: expect.stringContaining("device instance"),
        next: `npx ot-gateway discover ${path} --address 10.0.0.9`
      })
      expect(found["bacnet-port"]).toMatchObject({
        status: "fail",
        code: "bacnet-port-in-use",
        next: "ss -ulpn 'sport = :47808'"
      })
      expect(found["gateway"]).toMatchObject({
        status: "skip",
        code: "gateway-unreachable",
        next: `npx ot-gateway run ${path}`
      })
      expect(doctor.next).toBe(found["broker"]?.next)
      expect(doctorProblems(doctor)?.message).toBe("4 problems: broker, meter, ahu and bacnet-port")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.live("without a status block to ask, a taken BACnet/IP port may be the gateway's own: a warning", () =>
    Effect.gen(function* () {
      const network = makeMemoryNetwork()
      yield* building(network)
      yield* Effect.flatMap(
        network.host("10.0.0.1").udp({ address: "0.0.0.0", port: 47_808 }),
        (socket) => socket.reader
      )
      const doctor = yield* runDoctor(yield* writeConfig(configJson()), { network: network.host("10.0.0.1") })
      expect(byLabel(doctor.findings)["bacnet-port"]).toMatchObject({
        status: "warn",
        code: "bacnet-port-in-use",
        message: expect.stringContaining("perhaps by this config's gateway")
      })
      // From a free port, the device at its fixed address is still found.
      expect(byLabel(doctor.findings)["ahu"]?.status).toBe("ok")
      expect(doctor.ok).toBe(true)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.live(
    "names what holds the BACnet/IP port: a read at work or this config's gateway warn, the demo or another program fail",
    () =>
      Effect.gen(function* () {
        const network = makeMemoryNetwork()
        yield* building(network)
        yield* Effect.flatMap(
          network.host("10.0.0.1").udp({ address: "0.0.0.0", port: 47_808 }),
          (socket) => socket.reader
        )
        const asked: Array<number> = []
        const holder = (line: string) => (port: number) =>
          Effect.sync(() => {
            asked.push(port)
            return [{ pid: 4711, command: line }]
          })
        const path = yield* writeConfig(configJson())
        const reading = yield* runDoctor(path, {
          network: network.host("10.0.0.1"),
          portHolders: holder("node /usr/local/lib/node_modules/ot-gateway/apps/gateway/src/main.mjs read --json")
        })
        expect(asked).toEqual([47_808])
        expect(byLabel(reading.findings)["bacnet-port"]).toMatchObject({
          status: "warn",
          code: "bacnet-port-in-use",
          message: "UDP 0.0.0.0:47808 is held by ot-gateway read (pid 4711) while it is at work",
          hint: expect.stringContaining("run doctor again")
        })
        expect(byLabel(reading.findings)["ahu"]?.status).toBe("ok")
        // This config's gateway: its status is the next command.
        const running = yield* runDoctor(path, {
          network: network.host("10.0.0.1"),
          cli: "otg",
          portHolders: holder(`node /x/apps/gateway/src/main.ts run ${path} --verbose`)
        })
        expect(byLabel(running.findings)["bacnet-port"]).toMatchObject({
          status: "warn",
          message: expect.stringContaining("held by a gateway on this machine (pid 4711)"),
          next: expect.stringMatching(/^otg status/)
        })
        // The demo holds it until stopped: a problem, named.
        const demo = yield* runDoctor(path, {
          network: network.host("10.0.0.1"),
          portHolders: holder("/usr/local/bin/ot-gateway demo")
        })
        expect(byLabel(demo.findings)["bacnet-port"]).toMatchObject({
          status: "fail",
          message: "UDP 0.0.0.0:47808 cannot be opened: held by ot-gateway demo (pid 4711)"
        })
        // A foreign program too, by its program only: its arguments can hold a password.
        const foreign = yield* runDoctor(path, {
          network: network.host("10.0.0.1"),
          portHolders: holder("/usr/bin/bridge --mqtt mqtt://admin:secret@10.0.0.5")
        })
        const port = byLabel(foreign.findings)["bacnet-port"]
        expect(port).toMatchObject({
          status: "fail",
          code: "bacnet-port-in-use",
          message: "UDP 0.0.0.0:47808 cannot be opened: held by bridge (pid 4711)"
        })
        expect(JSON.stringify(port)).not.toContain("secret")
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it("knows an ot-gateway command line and what it runs, and the pids lsof and ss print", () => {
    expect(otGatewayCommand("node /opt/homebrew/lib/node_modules/ot-gateway/apps/gateway/src/main.mjs read")).toEqual({
      command: "read"
    })
    expect(otGatewayCommand("node --no-warnings /home/me/ot-gateway/apps/gateway/src/main.ts discover")).toEqual({
      command: "discover"
    })
    expect(otGatewayCommand("/usr/local/bin/ot-gateway --log-level debug read")).toEqual({ command: "read" })
    // The image's entrypoint names only the config: a gateway that runs.
    expect(
      otGatewayCommand(
        "node --enable-source-maps /opt/ot-gateway/apps/gateway/src/main.mjs /etc/ot-gateway/gateway.json"
      )
    ).toEqual({ command: "run" })
    expect(otGatewayCommand("/usr/bin/bacnet-tool --workdir /opt/ot-gateway --listen")).toBeUndefined()
    expect(otGatewayCommand("vim /home/me/ot-gateway.json")).toBeUndefined()
    expect(pidsIn("123\n456\n")).toEqual([123, 456])
    expect(pidsIn('UNCONN 0 0 0.0.0.0:47808 0.0.0.0:* users:(("node",pid=812,fd=21))')).toEqual([812])
    expect(pidsIn("")).toEqual([])
  })

  it.live("without a config says how to get one, and still checks the disk and the clock", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const folder = yield* fs.makeTempDirectoryScoped()
      const doctor = yield* runDoctor(join(folder, "ot-gateway.json"))
      expect(doctor.findings.map((finding) => `${finding.check} ${finding.status}`)).toEqual([
        "config fail",
        "broker skip",
        "gateway skip",
        expect.stringMatching(/^disk (ok|skip|warn|fail)$/),
        "clock ok"
      ])
      // init writes the config where doctor looked for it.
      expect(doctor.findings[0]).toMatchObject({ code: "no-config", next: `ot-gateway init ${folder}` })
      expect(doctor.next).toBe(`ot-gateway init ${folder}`)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.live("points at every mistake of an invalid config with check", () =>
    Effect.gen(function* () {
      const path = yield* writeConfig({ ...configJson(), site: "Not A Slug" })
      const doctor = yield* runDoctor(path)
      expect(doctor.findings[0]).toMatchObject({
        check: "config",
        status: "fail",
        code: "invalid-config",
        message: expect.stringContaining("site"),
        next: `ot-gateway check ${path}`
      })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )
})

describe("doctor's findings", () => {
  it("fails a clock behind the config's last change, beyond a copy's slack", () => {
    const changed = Date.UTC(2026, 10, 26, 12)
    expect(clockFinding(changed + 1_000, changed, "ot-gateway.json", "linux").status).toBe("ok")
    expect(clockFinding(changed - CLOCK_SLACK_MS + 1_000, changed, "ot-gateway.json", "linux").status).toBe("ok")
    expect(clockFinding(Date.UTC(1970, 0, 1), changed, "ot-gateway.json", "linux")).toMatchObject({
      status: "fail",
      code: "clock-behind",
      message: expect.stringContaining("1970-01-01"),
      next: "timedatectl status"
    })
    expect(clockFinding(0, undefined, "ot-gateway.json", "linux").status).toBe("ok")
  })

  it("warns under 256 MiB free and fails where the gateway does", () => {
    expect(diskFinding("buffer", "/data", DISK_WARN_BYTES, "linux").status).toBe("ok")
    expect(diskFinding("buffer", "/data", DISK_WARN_BYTES - 1, "linux")).toMatchObject({
      status: "warn",
      code: "disk-low",
      next: "df -h /data"
    })
    expect(diskFinding("buffer", "/data", LOW_DISK_BYTES - 1, "linux").status).toBe("fail")
    expect(diskFinding("buffer", "/data", undefined, "linux").status).toBe("skip")
  })

  it.effect(
    "takes the devices from a running gateway, with the status page's first check, and what it has not loaded",
    () =>
      Effect.gen(function* () {
        const config = yield* parseConfig(JSON.stringify(configJson()))
        const now = Date.UTC(2026, 10, 26, 12)
        const status: GatewayStatus = {
          site: "s",
          building: "b",
          id: "main",
          since: now - 60_000,
          now,
          configSince: now - 60_000,
          broker: {
            url: "mqtt://10.0.0.2:1883",
            connected: true,
            connects: 1,
            failedConnects: 0,
            published: 1,
            publishFailures: 0
          },
          devices: [
            {
              id: "meter",
              protocol: "modbus-tcp",
              status: "failing",
              pollIntervalMs: 5000,
              reason: "timeout",
              lastError: "no answer within 3 s",
              lastSuccess: now - 30_000,
              pointCount: 1,
              points: []
            },
            {
              id: "pv",
              protocol: "simulator",
              status: "ok",
              pollIntervalMs: 1000,
              lastSuccess: now - 60_000,
              pointCount: 1,
              points: []
            },
            {
              id: "old-meter",
              protocol: "modbus-tcp",
              status: "ok",
              pollIntervalMs: 5000,
              lastSuccess: now - 1_000,
              pointCount: 1,
              points: []
            }
          ],
          commands: []
        }
        const findings = devicesFromStatus(status, config, command, "ot-gateway")
        expect(findings.map((finding) => `${finding.subject} ${finding.status} ${finding.code ?? ""}`)).toEqual([
          "meter fail device-timeout",
          // Not read for a minute at a 1 s interval: status fails on it, and so does doctor.
          "pv fail device-late",
          "old-meter warn device-not-in-config",
          // Added to the config after the gateway started.
          "ahu warn device-not-loaded"
        ])
        expect(findings[0]).toMatchObject({
          // It answered earlier in this run: what changed leads, as on the status page.
          hint: expect.stringContaining("answered earlier"),
          next: "ot-gateway probe 10.0.0.5 100"
        })
      })
  )

  it.effect("puts an IPv6 host in brackets when the probe it suggests names a port", () =>
    Effect.gen(function* () {
      const nextAt = Effect.fnUntraced(function* (host: string, port: number) {
        const [base] = configJson().devices
        const config = yield* parseConfig(JSON.stringify({ ...configJson(), devices: [{ ...base, host, port }] }))
        const [device] = config.devices
        return device === undefined ? undefined : deviceNext(device, command, "ot-gateway")
      })
      expect(yield* nextAt("fd00::5", 5020)).toBe("ot-gateway probe '[fd00::5]:5020' 100")
      expect(yield* nextAt("fd00::5", 502)).toBe("ot-gateway probe '[fd00::5]:502' 100")
      expect(yield* nextAt("10.0.0.5", 5020)).toBe("ot-gateway probe 10.0.0.5:5020 100")
    })
  )

  it("prints one line per finding in a terminal, and the hint and next of each problem otherwise", () => {
    const doctor = report("ot-gateway.json", [
      { check: "config", status: "ok", message: "s/b gateway main, 1 device" },
      {
        check: "broker",
        status: "fail",
        message: "could not connect",
        code: "broker-unreachable",
        hint: "is it running?",
        next: "ot-gateway broker"
      },
      {
        check: "device",
        status: "warn",
        subject: "meter",
        message: "late",
        code: "device-late",
        next: "ot-gateway logs"
      }
    ])
    expect(doctor).toMatchObject({ ok: false, next: "ot-gateway broker", counts: { ok: 1, warn: 1, fail: 1, skip: 0 } })
    expect(formatDoctor(doctor, { brief: true }).split("\n")).toEqual([
      "✓ config   s/b gateway main, 1 device",
      "✗ broker   could not connect",
      "! devices  1 device, 1 with a warning",
      "! meter    late",
      "",
      "1 problem, 1 warning. Next: ot-gateway broker"
    ])
    expect(formatDoctor(doctor, { brief: false }).split("\n")).toEqual([
      "✓ config  s/b gateway main, 1 device",
      "✗ broker  could not connect",
      "    is it running?",
      "    next: ot-gateway broker",
      "! meter   late",
      "    next: ot-gateway logs",
      "",
      "1 problem, 1 warning. Next: ot-gateway broker"
    ])
    expect(formatDoctor(report("x.json", [{ check: "clock", status: "ok", message: "fine" }]), { brief: true })).toBe(
      "✓ clock  fine\n\nNo problems."
    )
  })
})

/** A BACnet device on `network` at `ip`, until the scope closes. */
const bacnetAt = (network: MemoryNetwork, ip: string, instance: number) =>
  Effect.flatMap(network.host(ip).udp({ address: ip, port: 47_808 }), (socket) =>
    serveSimulatedDevice(socket, makeSimulatedDevice({ instance, name: `device ${instance}`, objects: [] }))
  )

const bacnetConfig = (bacnet: object, devices: ReadonlyArray<object>) => ({
  site: "s",
  building: "b",
  mqtt: { url: "mqtt://10.0.0.2:1883" },
  bacnet: { requestTimeoutMs: 200, retries: 0, ...bacnet },
  devices: devices.map((device, index) => ({
    protocol: "bacnet-ip",
    id: `room-${index + 1}`,
    points: [{ id: "temp", name: "Temp", objectType: "analog-input", instance: 1 }],
    ...device
  }))
})

describe("doctor network", () => {
  const listen = "300 millis"

  it.live("lists each network, says a link-local one is a direct cable, and counts the BACnet devices on each", () =>
    Effect.gen(function* () {
      const network = makeMemoryNetwork()
      yield* bacnetAt(network, "192.168.20.31", 2001)
      yield* bacnetAt(network, "192.168.20.32", 2002)
      yield* bacnetAt(network, "169.254.3.3", 3001)
      const fs = yield* FileSystem.FileSystem
      const folder = yield* fs.makeTempDirectoryScoped()
      const doctor = yield* runNetworkDoctor(join(folder, "ot-gateway.json"), false, {
        network: network.host("10.0.0.1"),
        interfaces: fieldInterfaces,
        listen,
        platform: "linux"
      })
      expect(doctor.config).toBeNull()
      expect(doctor.ok).toBe(true)
      expect(doctor.next).toBeNull()
      expect(doctor.counts).toEqual({ ok: 4, warn: 0, fail: 0, skip: 1 })
      expect(doctor.findings.map((finding) => [finding.check, finding.subject ?? null, finding.status])).toEqual([
        ["config", null, "skip"],
        ["network", "eth0", "ok"],
        ["network", "eth0.20", "ok"],
        ["network", "en7", "ok"],
        ["network", "tailscale0", "ok"]
      ])
      const by = byLabel(doctor.findings)
      expect(by["eth0"]?.message).toBe("10.0.0.1/24, broadcast 10.0.0.255; no BACnet device answered")
      expect(by["eth0.20"]?.message).toBe("192.168.20.14/24, broadcast 192.168.20.255; 2 BACnet devices answered")
      expect(by["en7"]?.message).toBe(
        "169.254.12.7/16, link-local: no DHCP server answered here, which is normal for a cable straight to one device; 1 BACnet device answered"
      )
      expect(by["tailscale0"]?.message).toContain(
        "carries no broadcast: devices there are found with discover --address"
      )
      const text = formatDoctor(printableNetworkReport(doctor), { brief: true })
      expect(text).toContain("✓ eth0.20     192.168.20.14/24")
      expect(text.endsWith("No problems.")).toBe(true)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.live("fails with no network besides loopback, and sends nothing", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const folder = yield* fs.makeTempDirectoryScoped()
      const doctor = yield* runNetworkDoctor(join(folder, "ot-gateway.json"), false, {
        network: makeMemoryNetwork().host("10.0.0.1"),
        interfaces: { lo: fieldInterfaces.lo },
        listen,
        platform: "linux"
      })
      expect(doctor.ok).toBe(false)
      expect(byLabel(doctor.findings)["network"]).toMatchObject({
        status: "fail",
        code: "no-network",
        next: "ip -4 address"
      })
      expect(doctorProblems(printableNetworkReport(doctor))?.message).toBe("1 problem: network")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.live("skips the Who-Is while a running gateway holds the BACnet/IP port, and points at status", () =>
    Effect.gen(function* () {
      const network = makeMemoryNetwork()
      yield* Effect.flatMap(
        network.host("10.0.0.1").udp({ address: "0.0.0.0", port: 47_808 }),
        (socket) => socket.reader
      )
      const path = yield* writeConfig(bacnetConfig({}, [{ deviceInstance: 2001, address: "192.168.20.31" }]))
      const doctor = yield* runNetworkDoctor(path, true, {
        network: network.host("10.0.0.1"),
        interfaces: fieldInterfaces,
        listen,
        cli: "otg",
        portHolders: () => Effect.succeed([{ pid: 812, command: `node /x/apps/gateway/src/main.ts run ${path}` }])
      })
      expect(byLabel(doctor.findings)["bacnet"]).toMatchObject({
        status: "skip",
        code: "bacnet-port-in-use",
        message:
          "no Who-Is sent: UDP 0.0.0.0:47808 is held by a running gateway (pid 812), which reads the BACnet devices",
        next: expect.stringMatching(/^otg status /)
      })
      // No answer counted where nothing was asked.
      expect(byLabel(doctor.findings)["eth0.20"]?.message).toBe("192.168.20.14/24, broadcast 192.168.20.255")
      expect(doctor.ok).toBe(true)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.live("with a config: devices without an address that nobody answers and a broadcast off every network warn", () =>
    Effect.gen(function* () {
      const network = makeMemoryNetwork()
      const path = yield* writeConfig(
        bacnetConfig({ broadcastAddress: "192.168.1.255" }, [
          { deviceInstance: 2001, address: "192.168.20.31" },
          { deviceInstance: 2002 }
        ])
      )
      const doctor = yield* runNetworkDoctor(path, true, {
        network: network.host("10.0.0.1"),
        interfaces: fieldInterfaces,
        listen,
        cli: "otg"
      })
      expect(doctor.config).toBe(path)
      const by = byLabel(doctor.findings)
      expect(by["config"]?.status).toBe("ok")
      expect(by["bacnet"]).toMatchObject({
        status: "warn",
        code: "bacnet-no-answer",
        message: expect.stringContaining("1 BACnet device without an address"),
        next: `otg discover ${path} --address <ip>`
      })
      expect(by["bacnet.broadcastAddress"]).toMatchObject({
        status: "warn",
        code: "bacnet-broadcast-off-network",
        hint: expect.stringContaining("eth0 10.0.0.255, eth0.20 192.168.20.255, en7 169.254.255.255"),
        next: `otg doctor network ${path}`
      })
      expect(doctor.ok).toBe(true)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.live("with a config whose devices all have their address: no answer to a broadcast is expected", () =>
    Effect.gen(function* () {
      const path = yield* writeConfig(
        bacnetConfig({ broadcastAddress: "192.168.1.255" }, [{ deviceInstance: 2001, address: "10.40.0.9" }])
      )
      const doctor = yield* runNetworkDoctor(path, true, {
        network: makeMemoryNetwork().host("10.0.0.1"),
        interfaces: fieldInterfaces,
        listen,
        cli: "otg"
      })
      const by = byLabel(doctor.findings)
      expect(by["bacnet"]).toBeUndefined()
      expect(doctor.counts.warn).toBe(0)
      expect(doctor.findings.at(-1)).toMatchObject({
        status: "ok",
        message: "bacnet.broadcastAddress 192.168.1.255: every BACnet device has its address"
      })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.live("counts a device that answers from an address in none of these subnets apart (a factory address)", () =>
    Effect.gen(function* () {
      const network = makeMemoryNetwork()
      yield* bacnetAt(network, "192.168.0.10", 4001)
      const fs = yield* FileSystem.FileSystem
      const folder = yield* fs.makeTempDirectoryScoped()
      const doctor = yield* runNetworkDoctor(join(folder, "ot-gateway.json"), false, {
        network: network.host("10.0.0.1"),
        interfaces: { eth0: fieldInterfaces.eth0 },
        listen
      })
      expect(byLabel(doctor.findings)["eth0"]?.message).toContain("no BACnet device answered")
      expect(byLabel(doctor.findings)["bacnet"]?.message).toContain(
        "1 BACnet device answered from an address in none of these subnets"
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.live("a named config that is not there fails at once, without asking the networks", () =>
    Effect.gen(function* () {
      const doctor = yield* runNetworkDoctor("no/such/ot-gateway.json", true, {
        interfaces: fieldInterfaces,
        network: makeMemoryNetwork().host("10.0.0.1")
      })
      expect(doctor.findings).toEqual([
        expect.objectContaining({
          check: "config",
          status: "fail",
          code: "no-config",
          next: "ot-gateway doctor network"
        })
      ])
    }).pipe(Effect.provide(NodeServices.layer))
  )
})

const parsed = (bacnet: object, devices: ReadonlyArray<object>) =>
  parseConfig(JSON.stringify(bacnetConfig(bacnet, devices)))

describe("the network check of a config", () => {
  const options = { cli: "otg", path: defaultConfigPath }

  it.effect(
    "warns about devices without an address on a machine with several networks, and names the address heard",
    () =>
      Effect.gen(function* () {
        const config = yield* parsed({}, [{ deviceInstance: 2001 }, { deviceInstance: 2002, address: "10.0.0.9" }])
        const [warning] = networkConfigFindings(config, vlanAndCable, options)
        expect(warning).toMatchObject({
          check: "network",
          status: "warn",
          code: "bacnet-several-networks",
          message: expect.stringContaining(
            "1 BACnet device without an address (room-1), and this machine is on 3 networks"
          ),
          next: "otg discover"
        })
        const [heard] = networkConfigFindings(config, vlanAndCable, {
          ...options,
          addressOf: (instance) => (instance === 2001 ? "192.168.20.31" : undefined)
        })
        expect(heard?.next).toBe("otg config set devices.room-1.address 192.168.20.31")
        // One network: the default broadcast goes there.
        const [one] = networkConfigFindings(config, vlanAndCable.slice(0, 1), options)
        expect(one).toMatchObject({
          status: "ok",
          message: "bacnet.broadcastAddress 255.255.255.255: this machine's only network is eth0"
        })
      })
  )

  it.effect("is ok with a broadcast of one of this machine's networks, and warns when one off them is relied on", () =>
    Effect.gen(function* () {
      const on = yield* parsed({ broadcastAddress: "192.168.20.255" }, [{ deviceInstance: 2001 }])
      expect(networkConfigFindings(on, vlanAndCable, options)).toEqual([
        { check: "network", status: "ok", message: "bacnet.broadcastAddress 192.168.20.255: the broadcast of eth0.20" }
      ])
      const off = yield* parsed({ broadcastAddress: "10.9.9.255" }, [{ deviceInstance: 2001 }])
      const [warning] = networkConfigFindings(off, vlanAndCable.slice(1, 2), options)
      expect(warning).toMatchObject({
        status: "warn",
        code: "bacnet-broadcast-off-network",
        hint: expect.stringContaining("eth0.20 192.168.20.255"),
        next: "otg doctor network"
      })
      // Not relied on: every device has its address, or a BBMD forwards the broadcast.
      const located = yield* parsed({ broadcastAddress: "10.9.9.255" }, [{ deviceInstance: 2001, address: "10.9.9.4" }])
      expect(networkConfigFindings(located, vlanAndCable, options)[0]?.status).toBe("ok")
      const bbmd = yield* parsed({ broadcastAddress: "10.9.9.255", bbmdAddress: "10.9.9.1" }, [
        { deviceInstance: 2001 }
      ])
      expect(networkConfigFindings(bbmd, vlanAndCable, options)[0]).toMatchObject({
        status: "ok",
        message: "bacnet.broadcastAddress 10.9.9.255: with a BBMD"
      })
    })
  )

  it.effect("does not fail a machine on a VPN only: devices with an address are reached, ones without warn", () =>
    Effect.gen(function* () {
      const links = [{ name: "tailscale0", address: "100.64.0.2" }]
      const located = yield* parsed({}, [{ deviceInstance: 2001, address: "10.9.9.4" }])
      expect(networkConfigFindings(located, [], { ...options, links })).toEqual([
        {
          check: "network",
          status: "ok",
          message: "no LAN here, only point-to-point links (tailscale0): every BACnet device has its address"
        }
      ])
      const unlocated = yield* parsed({}, [{ deviceInstance: 2001 }])
      expect(networkConfigFindings(unlocated, [], { ...options, links })[0]).toMatchObject({
        status: "warn",
        code: "no-lan"
      })
      // A foreign device has no broadcast to send: the BBMD sends its Who-Is on.
      const foreign = yield* parsed({ bbmdAddress: "10.9.9.1", foreignDevice: true }, [{ deviceInstance: 2001 }])
      expect(networkConfigFindings(foreign, [], { ...options, links })[0]).toMatchObject({
        status: "ok",
        message: expect.stringContaining("through the BBMD")
      })
      expect(networkConfigFindings(located, [], options)[0]).toMatchObject({ status: "fail", code: "no-network" })
    })
  )
})

/** `ot-gateway <name> [rest]`, as doctor builds a next command for this folder's config. */
const nextCommand = (name: string, rest = "") => `ot-gateway ${name}${rest === "" ? "" : ` ${rest}`}`

describe("telemetryFinding", () => {
  const grafana = "ot-gateway telemetry grafana --endpoint URL --instance ID"

  it("offers telemetry test only when logs are sent, since it sends a log line", () => {
    const metricsOnly = telemetryFinding(
      { OTEL_EXPORTER_OTLP_ENDPOINT: "https://otlp.example/otlp", OTEL_METRICS_EXPORTER: "otlp" },
      nextCommand,
      grafana
    )
    expect(metricsOnly).toEqual({ check: "telemetry", status: "ok", message: "metrics to otlp.example" })
  })

  it("is ok when telemetry is off or goes somewhere, and names where", () => {
    expect(telemetryFinding({}, nextCommand, grafana)).toMatchObject({
      status: "ok",
      message: expect.stringContaining("off")
    })
    expect(
      telemetryFinding(
        {
          OTEL_EXPORTER_OTLP_ENDPOINT: "https://otlp.example/otlp",
          OTEL_METRICS_EXPORTER: "otlp",
          OTEL_LOGS_EXPORTER: "otlp"
        },
        nextCommand,
        grafana
      )
    ).toEqual({
      check: "telemetry",
      status: "ok",
      message: "metrics, logs to otlp.example",
      next: "ot-gateway telemetry test"
    })
  })

  it("warns when it is half set, so nothing is sent although someone meant it to be", () => {
    expect(
      telemetryFinding({ OTEL_EXPORTER_OTLP_ENDPOINT: "https://otlp.example/otlp" }, nextCommand, grafana)
    ).toMatchObject({
      status: "warn",
      code: "telemetry-off",
      next: grafana
    })
    expect(telemetryFinding({ OTEL_TRACES_EXPORTER: "otlp" }, nextCommand, grafana)).toMatchObject({
      status: "warn",
      message: "half set, not sent: traces: exporter otlp, but no endpoint"
    })
    // An endpoint for one signal and the exporter for another: neither is sent.
    expect(
      telemetryFinding(
        { OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "https://t.example", OTEL_LOGS_EXPORTER: "otlp" },
        nextCommand,
        grafana
      )
    ).toMatchObject({
      status: "warn",
      message:
        "half set, not sent: traces: an endpoint, but OTEL_TRACES_EXPORTER is not otlp; logs: exporter otlp, but no endpoint"
    })
    expect(
      telemetryFinding({ OTEL_TRACES_EXPORTER: "otlp", OTEL_SDK_DISABLED: "true" }, nextCommand, grafana)
    ).toMatchObject({ status: "ok" })
  })
})
