import { describe, expect, it } from "@effect/vitest"
import { panelFromLink, panelTitle } from "../src/lib/device-panel.ts"

describe("panelFromLink", () => {
  it("reads the form a link asks for", () => {
    expect(panelFromLink("?add=bacnet-ip")).toEqual({ _tag: "device", id: undefined, protocol: "bacnet-ip" })
    expect(panelFromLink("?edit=meter")).toEqual({ _tag: "device", id: "meter", protocol: "modbus-tcp" })
    expect(panelFromLink("?find=1")).toEqual({ _tag: "discover" })
    expect(panelFromLink("?find=modbus")).toEqual({ _tag: "scan" })
    expect(panelFromLink("?upload=1")).toEqual({ _tag: "upload" })
  })

  it("opens nothing for an unknown protocol, an empty id or no parameter", () => {
    expect(panelFromLink("?add=simulated")).toBeUndefined()
    expect(panelFromLink("?edit=")).toBeUndefined()
    expect(panelFromLink("")).toBeUndefined()
  })
})

describe("panelTitle", () => {
  it("names what the form adds, edits or finds", () => {
    expect(panelTitle({ _tag: "device", id: undefined, protocol: "modbus-tcp" })).toBe("Add Modbus device")
    expect(panelTitle({ _tag: "device", id: undefined, protocol: "bacnet-ip" })).toBe("Add BACnet device")
    expect(panelTitle({ _tag: "device", id: "meter", protocol: "modbus-tcp" })).toBe("Edit meter")
    expect(panelTitle({ _tag: "discover" })).toBe("Find BACnet devices")
    expect(panelTitle({ _tag: "scan" })).toBe("Find Modbus devices")
    expect(panelTitle({ _tag: "upload" })).toBe("Upload a points list")
  })
})
