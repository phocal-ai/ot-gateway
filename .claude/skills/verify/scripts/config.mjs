#!/usr/bin/env node
// Writes this run's gateway config: examples/gateway.json on ports and a data dir the run owns, with change of value
// on for every BACnet device (as scripts/soak.sh does), so a device outage shows COV resubscribing.
//
//   node config.mjs <source.json> <run-dir>
//
// Prints the ports as shell assignments (MQTT_PORT=… STATUS_PORT=…) for control.sh to keep in run.env.
import { createServer } from "node:net"
import { createSocket } from "node:dgram"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const [source, runDir] = process.argv.slice(2)
if (source === undefined || runDir === undefined) {
  process.stderr.write("usage: node config.mjs <source.json> <run-dir>\n")
  process.exit(2)
}

/** A TCP port no one holds right now, from the kernel. */
const freeTcpPort = () =>
  new Promise((resolve, reject) => {
    const server = createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      server.close(() => resolve(typeof address === "object" && address !== null ? address.port : 0))
    })
  })

/** A UDP port no one holds right now, from the kernel. */
const freeUdpPort = () =>
  new Promise((resolve, reject) => {
    const socket = createSocket("udp4")
    socket.once("error", reject)
    socket.bind(0, "127.0.0.1", () => {
      const { port } = socket.address()
      socket.close(() => resolve(port))
    })
  })

const ports = {
  MQTT_PORT: await freeTcpPort(),
  MODBUS_PORT: await freeTcpPort(),
  STATUS_PORT: await freeTcpPort(),
  BACNET_PORT: await freeUdpPort(),
  BACNET_DEVICE_PORT: await freeUdpPort()
}
const distinct = new Set(Object.values(ports))
if (distinct.size !== Object.keys(ports).length || distinct.has(0)) {
  process.stderr.write(`could not pick five distinct free ports: ${JSON.stringify(ports)}\n`)
  process.exit(1)
}

const dataDir = join(runDir, "data")
mkdirSync(dataDir, { recursive: true })
const config = JSON.parse(readFileSync(source, "utf8"))
config.mqtt = {
  ...config.mqtt,
  url: `mqtt://127.0.0.1:${ports.MQTT_PORT}`,
  clientId: `ot-gateway-verify-${process.pid}`
}
config.buffer = { ...config.buffer, path: join(dataDir, "buffer.sqlite") }
config.history = { ...config.history, path: join(dataDir, "history.sqlite") }
config.status = { ...config.status, bindAddress: "127.0.0.1", port: ports.STATUS_PORT }
config.bacnet = { ...config.bacnet, bindAddress: "127.0.0.1", port: ports.BACNET_PORT, broadcastAddress: "127.0.0.1" }
// The heat pump's setpoint takes commands (15 to 25 °C), so a run can drive a guarded command: `write` and the `$set`
// topic, a write the device takes and writes the guard refuses. The bench leaves a writable point alone, so a value
// written stays.
const setpoint = {
  id: "setpoint",
  name: "Heat pump flow setpoint",
  description: "Flow temperature the heat pump aims for",
  unit: "unit:DEG_C",
  publish: { mode: "change" },
  objectType: "analog-value",
  instance: 1,
  writable: true,
  limits: { min: 15, max: 25 }
}
// One simulated BACnet device per UDP port, as on a site: the heat pump on BACNET_DEVICE_PORT, every other one (the
// air handler controller) on a free port of its own.
const others = config.devices.filter((device) => device.protocol === "bacnet-ip" && device.id !== "heat-pump-1")
const otherPorts = await Promise.all(others.map(() => freeUdpPort()))
const all = [...Object.values(ports), ...otherPorts]
if (new Set(all).size !== all.length || all.includes(0)) {
  process.stderr.write(`could not pick distinct free ports: ${JSON.stringify(all)}\n`)
  process.exit(1)
}
const bacnetPorts = new Map(others.map((device, index) => [device.id, otherPorts[index]]))
config.devices = config.devices.map((device) => {
  if (device.protocol === "modbus-tcp") return { ...device, host: "127.0.0.1", port: ports.MODBUS_PORT }
  if (device.protocol === "bacnet-ip") {
    const points = device.id === "heat-pump-1" ? [...device.points, setpoint] : device.points
    const port = bacnetPorts.get(device.id) ?? ports.BACNET_DEVICE_PORT
    return { ...device, address: `127.0.0.1:${port}`, cov: true, points }
  }
  return device
})
writeFileSync(join(runDir, "gateway.json"), JSON.stringify(config, null, 2) + "\n")
for (const [name, port] of Object.entries(ports)) process.stdout.write(`${name}=${port}\n`)
