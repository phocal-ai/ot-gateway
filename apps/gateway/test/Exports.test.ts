/**
 * `devices export`, `topics export` and `gateways export`: one row per device, per MQTT topic and per gateway, with
 * no live values, as CSV or JSON like `points export`.
 */
import { describe, expect, it } from "@effect/vitest"
import { contractMessageOf, parseConfig } from "@ot-gateway/core"
import { Effect } from "effect"
import { exportDevices, exportGateways, exportTopics } from "../src/Exports.ts"
import type { FleetGateway } from "../src/Fleet.ts"
import { exportCsv } from "../src/PointsExport.ts"

const config = Effect.runSync(
  parseConfig(
    JSON.stringify({
      site: "plant",
      building: "hall",
      id: "edge",
      mqtt: { url: "mqtt://broker" },
      devices: [
        {
          protocol: "modbus-tcp",
          id: "meter",
          host: "10.0.1.20",
          unitId: 3,
          pollIntervalMs: 10_000,
          points: [
            { id: "power", name: "Power", unit: "unit:KiloW", table: "holding", address: 0, dataType: "float32" },
            { id: "relay", name: "Relay", table: "coil", address: 1, dataType: "bool", writable: true }
          ]
        },
        {
          protocol: "bacnet-ip",
          id: "ahu",
          deviceInstance: 2001,
          address: "10.0.1.30",
          publish: { mode: "aggregate", intervalMs: 900_000 },
          points: [
            { id: "fan", name: "Fan", objectType: "binary-output", instance: 1 },
            {
              id: "fan-oos",
              name: "Fan out of service",
              objectType: "binary-output",
              instance: 1,
              property: "out-of-service"
            },
            {
              id: "setpoint",
              name: "Setpoint",
              unit: "unit:DEG_C",
              objectType: "analog-value",
              instance: 2,
              writable: true,
              limits: { min: 15, max: 25 },
              deadband: 0.5
            }
          ]
        },
        {
          protocol: "simulator",
          id: "sim",
          points: [{ id: "wave", name: "Wave", waveform: "sine", min: 0, max: 1 }]
        }
      ]
    })
  )
)

describe("devices export", () => {
  it("lists each device with where it is, its points and how many take commands", () => {
    const list = exportDevices(config)
    expect(list.rows).toEqual([
      {
        device: "meter",
        protocol: "modbus-tcp",
        host: "10.0.1.20",
        port: 502,
        unit_id: 3,
        interval_s: 10,
        publish: "sample",
        points: 2,
        writable: 1,
        topics: "v1/plant/hall/meter/+"
      },
      {
        device: "ahu",
        protocol: "bacnet-ip",
        device_instance: 2001,
        address: "10.0.1.30",
        cov: "yes",
        interval_s: 5,
        // The setpoint's deadband sends it on change; the others go out as the device's aggregate.
        publish: "aggregate/change",
        points: 3,
        writable: 1,
        topics: "v1/plant/hall/ahu/+"
      },
      {
        device: "sim",
        protocol: "simulator",
        interval_s: 5,
        publish: "sample",
        points: 1,
        writable: 0,
        topics: "v1/plant/hall/sim/+"
      }
    ])
    expect(exportCsv(list).split("\n")[0]).toBe(
      "device,protocol,host,port,unit_id,device_instance,address,cov,interval_s,publish,points,writable,topics"
    )
  })

  it("keeps the device and protocol columns of a config without devices", () => {
    expect(exportDevices({ ...config, devices: [] })).toEqual({ columns: ["device", "protocol"], rows: [] })
  })
})

describe("topics export", () => {
  const list = exportTopics(config)
  const of = (topic: string) => list.rows.find((row) => row["topic"] === topic)

  it("maps the health topic and each point's value and $meta, and $set and $set/result only of a writable point", () => {
    expect(list.rows.map((row) => `${row["message"]} ${row["topic"]}`)).toEqual([
      "health v1/plant/hall/$gateway/edge/health",
      "value v1/plant/hall/meter/power",
      "meta v1/plant/hall/meter/power/$meta",
      "value v1/plant/hall/meter/relay",
      "meta v1/plant/hall/meter/relay/$meta",
      "command v1/plant/hall/meter/relay/$set",
      "command-result v1/plant/hall/meter/relay/$set/result",
      "value v1/plant/hall/ahu/fan",
      "meta v1/plant/hall/ahu/fan/$meta",
      "value v1/plant/hall/ahu/fan-oos",
      "meta v1/plant/hall/ahu/fan-oos/$meta",
      "value v1/plant/hall/ahu/setpoint",
      "meta v1/plant/hall/ahu/setpoint/$meta",
      "command v1/plant/hall/ahu/setpoint/$set",
      "command-result v1/plant/hall/ahu/setpoint/$set/result",
      "value v1/plant/hall/sim/wave",
      "meta v1/plant/hall/sim/wave/$meta"
    ])
  })

  it("names the contract message each topic carries, as the contract reads the topic", () => {
    for (const row of list.rows) expect(contractMessageOf(String(row["topic"]))).toBe(row["message"])
  })

  it("says for a point's topics its unit, whether the value is a number or a boolean, and how it publishes", () => {
    expect(of("v1/plant/hall/meter/relay/$set")).toEqual({
      topic: "v1/plant/hall/meter/relay/$set",
      message: "command",
      direction: "subscribe",
      retained: "no",
      qos: 1,
      device: "meter",
      point: "relay",
      name: "Relay",
      value: "boolean",
      writable: "yes",
      publish: "sample"
    })
    expect(of("v1/plant/hall/ahu/fan")).toMatchObject({ value: "boolean", writable: "no", publish: "aggregate" })
    // The device types another property's value: the map does not guess.
    expect(of("v1/plant/hall/ahu/fan-oos")?.["value"]).toBeUndefined()
    expect(of("v1/plant/hall/ahu/setpoint/$meta")).toMatchObject({
      retained: "yes",
      unit: "unit:DEG_C",
      value: "number",
      publish: "change"
    })
    expect(of("v1/plant/hall/meter/power")).toMatchObject({ value: "number", unit: "unit:KiloW", retained: "no" })
  })
})

describe("gateways export", () => {
  const online: FleetGateway = {
    prefix: "v1/plant/hall",
    id: "edge",
    name: "v1/plant/hall/edge",
    status: "online",
    contract: "2.0",
    since: Date.UTC(2026, 10, 28, 7, 0),
    ts: Date.UTC(2026, 10, 28, 8, 0),
    devices: [
      { id: "ahu", status: "ok" },
      { id: "meter", status: "failing", reason: "timeout", failingSince: Date.UTC(2026, 10, 28, 7, 30) }
    ]
  }
  const offline: FleetGateway = {
    prefix: "v1/plant/office",
    id: "main",
    name: "v1/plant/office/main",
    status: "offline",
    reason: "connection-lost",
    devices: []
  }

  it("lists each gateway with its status, times in UTC and its devices by status", () => {
    const list = exportGateways([online, offline])
    expect(list.rows).toEqual([
      {
        gateway: "v1/plant/hall/edge",
        prefix: "v1/plant/hall",
        id: "edge",
        status: "online",
        contract: "2.0",
        since: "2026-11-28T07:00:00.000Z",
        heartbeat: "2026-11-28T08:00:00.000Z",
        devices: 2,
        ok: 1,
        failing: 1,
        starting: 0,
        health_topic: "v1/plant/hall/$gateway/edge/health"
      },
      {
        gateway: "v1/plant/office/main",
        prefix: "v1/plant/office",
        id: "main",
        status: "offline",
        reason: "connection-lost",
        health_topic: "v1/plant/office/$gateway/main/health"
      }
    ])
    expect(exportCsv(list).split("\n")[2]).toBe(
      "v1/plant/office/main,v1/plant/office,main,offline,connection-lost,,,,,,,,v1/plant/office/$gateway/main/health"
    )
  })
})

describe("gateways export from an untrusted broker", () => {
  const base: FleetGateway = {
    prefix: "=HYPERLINK(1)/b",
    id: "g",
    name: "=HYPERLINK(1)/b/g",
    status: "online",
    contract: "2.0",
    since: 9_000_000_000_000_000,
    ts: 0,
    devices: []
  }

  it("leaves a time out that no Date holds instead of failing the whole list", () => {
    const [row] = exportGateways([base]).rows
    expect(row?.["since"]).toBeUndefined()
    expect(row?.["heartbeat"]).toBe("1970-01-01T00:00:00.000Z")
  })

  it("puts a ' before a field a spreadsheet would read as a formula in the CSV, and keeps numbers", () => {
    const line = exportCsv(exportGateways([base])).split("\n")[1] ?? ""
    expect(line.startsWith("'=HYPERLINK(1)/b/g,")).toBe(true)
    expect(line).toContain(",'=HYPERLINK(1)/b,")
    // The JSON keeps the text as it came.
    expect(exportGateways([base]).rows[0]?.["gateway"]).toBe("=HYPERLINK(1)/b/g")
  })
})
