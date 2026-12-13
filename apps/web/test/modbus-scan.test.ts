import { describe, expect, it } from "vitest"
import { deviceJson, scannedDevice } from "../src/lib/device-editor"
import { unitFacts, unitWhere } from "../src/lib/modbus-scan"

const device = {
  protocol: "modbus-tcp",
  id: "demo-room-modbus",
  host: "192.168.1.20",
  port: 1502,
  unitId: 1,
  pollIntervalMs: 10_000,
  points: [
    {
      id: "temperature",
      name: "Temperature",
      table: "input",
      address: 0,
      dataType: "int16",
      unit: "DEG_C",
      scaling: { factor: 0.1 },
      publish: { mode: "aggregate", intervalMs: 60_000 }
    }
  ]
}

describe("a unit the Modbus scan found", () => {
  it("opens in the form as a new device that saves as the gateway drafted it", () => {
    const draft = scannedDevice(device, true)
    expect(draft?.original).toBeUndefined()
    expect(draft?.id).toBe("demo-room-modbus")
    expect(draft?.host).toBe("192.168.1.20")
    expect(draft?.points.map((point) => [point.id, point.table, point.register, point.scale])).toEqual([
      ["temperature", "input", "0", "0.1"]
    ])
    expect(draft === undefined ? undefined : deviceJson(draft)).toEqual(device)
  })

  it("is not a device for another protocol's draft or for no draft", () => {
    expect(scannedDevice(undefined, true)).toBeUndefined()
    expect(scannedDevice({ ...device, protocol: "bacnet-ip" }, true)).toBeUndefined()
  })

  it("lets a placeholder point's id follow the name it is given", () => {
    expect(scannedDevice(device, true)?.points.map((point) => point.autoId)).toEqual([false])
    expect(scannedDevice(device, false)?.points.map((point) => point.autoId)).toEqual([true])
  })

  it("says where it is and what it says it is", () => {
    expect(unitWhere({ host: "192.168.1.20", port: 502, unitId: 1 })).toBe("192.168.1.20, unit 1")
    expect(unitWhere({ host: "192.168.1.20", port: 1502, unitId: 7 })).toBe("192.168.1.20:1502, unit 7")
    expect(
      unitFacts({
        host: "192.168.1.20",
        port: 502,
        unitId: 1,
        name: "Room",
        identity: "Example Room 1.0",
        known: true,
        configured: "room"
      })
    ).toBe("192.168.1.20, unit 1 · Example Room 1.0 · on this gateway as room")
  })
})
