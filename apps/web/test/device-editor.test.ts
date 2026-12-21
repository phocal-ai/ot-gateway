/**
 * Editing a device on the Settings tab, without a browser: a device of the file as the form holds it, written back
 * without touching what the form does not know, the file with a device added, replaced or removed, and the
 * gateway's issues put under their field.
 */
import { describe, expect, it } from "@effect/vitest"
import {
  deviceDraft,
  deviceIndex,
  deviceIssues,
  deviceJson,
  isDeviceChanged,
  newDevice,
  newPoint,
  pointJson,
  slugify,
  unitShown,
  unitValue,
  withDevice,
  canWrite,
  discoveredDevice,
  fieldLeft,
  forTest,
  isBoolean,
  isChosenField,
  registerHint,
  takesUnit,
  touchingAll,
  pickedByDefault,
  takesLimits,
  touching,
  visibleIssues,
  withoutDevice,
  POINT_PAGE,
  shownPoints
} from "../src/lib/device-editor.ts"

const meter = {
  protocol: "modbus-tcp",
  id: "meter",
  host: "10.0.0.3",
  unitId: 1,
  pollIntervalMs: 5000,
  requestGapMs: 50,
  points: [
    {
      id: "power",
      name: "Active power",
      unit: "unit:KiloW",
      table: "holding",
      address: 100,
      dataType: "float32",
      scaling: { factor: 0.1 },
      publish: { mode: "change", deadband: 0.5, maxSilenceMs: 60000 }
    },
    { id: "breaker", name: "Breaker", table: "discrete", address: 0, dataType: "bool" }
  ]
}

const file = `${JSON.stringify(
  {
    site: "s",
    building: "b",
    mqtt: { url: "mqtt://localhost:1883" },
    devices: [meter, { protocol: "simulator", id: "sim", points: [] }]
  },
  null,
  2
)}\n`

const draftOf = (device: unknown) => {
  const draft = deviceDraft(device)
  if (draft === undefined) throw new Error("not an editable device")
  return draft
}

describe("deviceDraft", () => {
  it("holds a Modbus device's fields as typed, seconds for milliseconds", () => {
    const draft = draftOf(meter)
    expect(draft).toMatchObject({ protocol: "modbus-tcp", id: "meter", host: "10.0.0.3", port: "", unitId: "1" })
    expect(draft.intervalSeconds).toBe("5")
    expect(draft.points[0]).toMatchObject({
      name: "Active power",
      register: "100",
      scale: "0.1",
      publish: "change",
      deadband: "0.5",
      byteOrder: "ABCD"
    })
  })

  it("leaves a simulated device to the file", () => {
    expect(deviceDraft({ protocol: "simulator", id: "sim", points: [] })).toBeUndefined()
    expect(deviceDraft("meter")).toBeUndefined()
  })

  it("reads a point's short deadband as on change", () => {
    const draft = draftOf({ ...meter, points: [{ id: "t", name: "T", table: "input", address: 1, deadband: 2 }] })
    expect(draft.points[0]).toMatchObject({ publish: "change", deadband: "2" })
  })
})

describe("deviceJson", () => {
  it("writes an unchanged device back as the file had it, keys the form does not know included", () => {
    const draft = draftOf(meter)
    expect(deviceJson(draft)).toEqual(meter)
    expect(isDeviceChanged(draft)).toBe(false)
  })

  it("writes a changed point's fields and keeps its device's other settings", () => {
    const draft = draftOf(meter)
    const [power, breaker] = draft.points
    if (power === undefined || breaker === undefined) throw new Error("two points")
    const changed = { ...draft, intervalSeconds: "10", points: [{ ...power, register: "102", scale: "" }, breaker] }
    const json = deviceJson(changed)
    expect(json["pollIntervalMs"]).toBe(10000)
    expect(json["requestGapMs"]).toBe(50)
    expect(json["points"]).toEqual([
      {
        id: "power",
        name: "Active power",
        unit: "unit:KiloW",
        table: "holding",
        address: 102,
        dataType: "float32",
        publish: { mode: "change", deadband: 0.5, maxSilenceMs: 60000 }
      },
      meter.points[1]
    ])
    expect(isDeviceChanged(changed)).toBe(true)
  })

  it("writes a new Modbus device with numbers as numbers, kW as its QUDT name, and no defaults", () => {
    const draft = newDevice("modbus-tcp")
    const [point] = draft.points
    if (point === undefined) throw new Error("one point")
    const json = deviceJson({
      ...draft,
      id: "meter-1",
      host: " 127.0.0.1 ",
      port: "5020",
      points: [
        { ...point, name: "Active power", id: slugify("Active power"), register: "100", unit: "kW" },
        { ...newPoint("modbus-tcp"), name: "Breaker", id: "breaker", table: "discrete", register: "0", scale: "2" }
      ]
    })
    expect(json).toEqual({
      protocol: "modbus-tcp",
      id: "meter-1",
      host: "127.0.0.1",
      port: 5020,
      points: [
        {
          id: "active-power",
          name: "Active power",
          unit: "unit:KiloW",
          table: "holding",
          address: 100,
          dataType: "float32"
        },
        { id: "breaker", name: "Breaker", table: "discrete", address: 0, dataType: "bool" }
      ]
    })
  })

  it("writes what is not a number as typed, so the gateway's check names the field", () => {
    const draft = newDevice("bacnet-ip")
    const json = deviceJson({ ...draft, id: "ahu", deviceInstance: "twenty" })
    expect(json["deviceInstance"]).toBe("twenty")
  })

  it("writes a BACnet point and an aggregate in milliseconds", () => {
    const point = {
      ...newPoint("bacnet-ip"),
      id: "t1",
      name: "T1",
      instance: "1",
      publish: "aggregate" as const,
      publishSeconds: "300"
    }
    expect(pointJson("bacnet-ip", point)).toEqual({
      id: "t1",
      name: "T1",
      objectType: "analog-input",
      instance: 1,
      publish: { mode: "aggregate", intervalMs: 300000 }
    })
  })
})

describe("a BACnet device behind a router", () => {
  const vav = {
    protocol: "bacnet-ip",
    id: "vav-3-12",
    deviceInstance: 3012,
    address: "192.168.1.60",
    network: 2001,
    mac: "12",
    points: [{ id: "temp", name: "Temp", objectType: "analog-input", instance: 1 }]
  }

  it("reads the network and the MAC address, and writes them back as the file has them", () => {
    const draft = draftOf(vav)
    expect([draft.address, draft.network, draft.mac]).toEqual(["192.168.1.60", "2001", "12"])
    expect(deviceJson(draft)).toEqual(vav)
  })

  it("writes what is typed, the network as a number, and takes both out when they are emptied", () => {
    const { network: _network, mac: _mac, ...direct } = vav
    const typed = deviceJson({ ...draftOf(direct), network: " 2002 ", mac: " 00:1a:2b:3c:4d:5e " })
    expect([typed["network"], typed["mac"]]).toEqual([2002, "00:1a:2b:3c:4d:5e"])
    expect(deviceJson({ ...draftOf(vav), network: "", mac: "" })).toEqual(direct)
  })

  it("puts the check's issues under the two fields", () => {
    const issues = [{ path: ["devices", 0, "mac"], message: "a device behind a BACnet router needs both" }]
    expect(deviceIssues(issues, 0, draftOf(vav)).device["mac"]).toEqual(["a device behind a BACnet router needs both"])
  })
})

describe("the file", () => {
  it("adds a device at the end and replaces one in place, everything else as it was", () => {
    const added = withDevice(file, undefined, { ...newDevice("bacnet-ip"), id: "ahu", deviceInstance: "2001" })
    expect(added).toBeDefined()
    expect(JSON.parse(added ?? "")["devices"].map((device: { id: string }) => device.id)).toEqual([
      "meter",
      "sim",
      "ahu"
    ])
    const draft = draftOf(meter)
    expect(withDevice(file, 0, draft)).toBe(file)
    expect(withDevice("{ broken", 0, draft)).toBeUndefined()
  })

  it("removes a device and finds one by id", () => {
    expect(deviceIndex(file, "sim")).toBe(1)
    expect(deviceIndex(file, "nope")).toBeUndefined()
    const removed = withoutDevice(file, 0)
    expect(JSON.parse(removed ?? "")["devices"]).toEqual([{ protocol: "simulator", id: "sim", points: [] }])
  })
})

describe("deviceIssues", () => {
  it("puts the gateway's issues under the device's and each point's field", () => {
    const draft = draftOf(meter)
    const [power] = draft.points
    if (power === undefined) throw new Error("a point")
    const issues = deviceIssues(
      [
        { path: ["devices", 0, "host"], message: "must not be empty" },
        { path: ["devices", 0, "pollIntervalMs"], message: "too short" },
        { path: ["devices", 0, "points", 0, "address"], message: "at most 65534" },
        { path: ["devices", 0, "points", 0, "scaling", "factor"], message: "not 0" },
        { path: ["devices", 0, "requestGapMs"], message: "too long" },
        { path: ["devices", 1, "id"], message: "duplicate" },
        { path: [], message: "broken" }
      ],
      0,
      draft
    )
    expect(issues.device).toEqual({ host: ["must not be empty"], intervalSeconds: ["too short"] })
    expect(issues.points[power.key]).toEqual({ register: ["at most 65534"], scale: ["not 0"] })
    expect(issues.other).toEqual(["requestGapMs: too long"])
    expect(issues.elsewhere).toEqual(["devices.1.id: duplicate", "broken"])
  })
})

describe("unitValue", () => {
  it("writes the common spellings as QUDT names and anything else as typed", () => {
    expect(unitValue("kW")).toBe("unit:KiloW")
    expect(unitValue("°c")).toBe("unit:DEG_C")
    expect(unitValue("unit:HZ")).toBe("unit:HZ")
    expect(unitValue(" ")).toBe("")
  })
})

describe("unitShown", () => {
  it("shows a known QUDT name as its symbol, which unitValue writes back", () => {
    expect(unitShown("unit:KiloW")).toBe("kW")
    expect(unitValue(unitShown("unit:KiloW"))).toBe("unit:KiloW")
    expect(unitShown("unit:HZ")).toBe("unit:HZ")
    expect(draftOf(meter).points[0]?.unit).toBe("kW")
  })
})

/** A check's issues about a new device's id and host and its first point's id and address. */
const issuesOf = (draft: ReturnType<typeof newDevice>) =>
  deviceIssues(
    [
      { path: ["devices", 0, "id"], message: "Expected a slug" },
      { path: ["devices", 0, "host"], message: "a host, without a port" },
      { path: ["devices", 0, "points", 0, "id"], message: "Expected a slug" },
      { path: ["devices", 0, "points", 0, "address"], message: "Expected number" }
    ],
    0,
    draft
  )

describe("visibleIssues", () => {
  it("shows a new device's issues only under the fields typed in, and says that some wait", () => {
    const draft = { ...newDevice("modbus-tcp"), host: "10.0.0.3:502" }
    const [point] = draft.points
    if (point === undefined) throw new Error("one point")
    const shown = visibleIssues(issuesOf(draft), draft, touching(new Set(), "device", "host", false), false)
    expect(shown.device).toEqual({ host: ["a host, without a port"] })
    expect(shown.points[point.key]).toEqual({})
    expect(shown.quiet).toBe(true)
  })

  it("counts a typed name as touching the id that follows it, and shows everything once asked", () => {
    const draft = newDevice("modbus-tcp")
    const [point] = draft.points
    if (point === undefined) throw new Error("one point")
    const touched = touching(new Set(), point.key, "name", true)
    expect(visibleIssues(issuesOf(draft), draft, touched, false).points[point.key]).toEqual({
      id: ["Expected a slug"]
    })
    const all = visibleIssues(issuesOf(draft), draft, new Set(), true)
    expect(all.quiet).toBe(false)
    expect(all.points[point.key]).toEqual({ id: ["Expected a slug"], register: ["Expected number"] })
  })

  it("shows every issue of a device and point the file has already", () => {
    const draft = draftOf(meter)
    const shown = visibleIssues(issuesOf(draft), draft, new Set(), false)
    expect(shown.device["host"]).toEqual(["a host, without a port"])
    expect(shown.quiet).toBe(false)
  })
})

describe("fields left and asked for", () => {
  it("knows a field from its element id, the interval and both limits included", () => {
    expect(fieldLeft("device-host")).toEqual({ scope: "device", field: "host" })
    expect(fieldLeft("device-interval")).toEqual({ scope: "device", field: "intervalSeconds" })
    expect(fieldLeft("point-p3-register")).toEqual({ scope: "p3", field: "register" })
    expect(fieldLeft("point-p3-limitMax")).toEqual({ scope: "p3", field: "limits" })
    expect(fieldLeft("unit-choices")).toBeUndefined()
  })

  it("shows a choice's issue at once and a typed field's only once left", () => {
    expect(isChosenField("table")).toBe(true)
    expect(isChosenField("register")).toBe(false)
  })

  it("shows every issue of the points there at a test or save, and none of a point added after", () => {
    const draft = newDevice("modbus-tcp")
    const [point] = draft.points
    if (point === undefined) throw new Error("one point")
    const touched = touchingAll(new Set(), draft)
    const shown = visibleIssues(issuesOf(draft), draft, touched, false)
    expect(shown.points[point.key]).toEqual({ id: ["Expected a slug"], register: ["Expected number"] })
    const later = { ...draft, points: [...draft.points, newPoint("modbus-tcp")] }
    const added = later.points[1]
    if (added === undefined) throw new Error("two points")
    expect(visibleIssues(issuesOf(later), later, touched, false).points[added.key] ?? {}).toEqual({})
  })
})

describe("address hints and units", () => {
  it("names each table's first register-map number as address 0", () => {
    expect(registerHint("holding")).toContain("40001 in a register map is 0")
    expect(registerHint("holding")).toContain("40101 is 100")
    expect(registerHint("input")).toContain("30001 in a register map is 0")
    expect(registerHint("coil")).toContain("00001 in a register map is 0")
    expect(registerHint("discrete")).toContain("10001 in a register map is 0")
  })

  it("gives bits no unit: coils, discrete inputs and binary objects", () => {
    expect(takesUnit("modbus-tcp", { ...newPoint("modbus-tcp"), table: "coil" })).toBe(false)
    expect(takesUnit("modbus-tcp", { ...newPoint("modbus-tcp"), table: "holding" })).toBe(true)
    expect(takesUnit("bacnet-ip", { ...newPoint("bacnet-ip"), objectType: "binary-input" })).toBe(false)
    expect(takesUnit("bacnet-ip", { ...newPoint("bacnet-ip"), objectType: "analog-input" })).toBe(true)
  })
})

describe("forTest", () => {
  it("tests a device whose id is still being typed under a valid one", () => {
    expect(forTest({ ...newDevice("modbus-tcp"), id: "Heat Pump" }).id).toBe("heat-pump")
    expect(forTest({ ...newDevice("modbus-tcp"), id: "" }).id).toBe("new-device")
  })

  it("keeps a valid id as it is", () => {
    const draft = { ...newDevice("modbus-tcp"), id: "meter-1" }
    expect(forTest(draft)).toBe(draft)
  })
})

describe("alarms and writes", () => {
  it("writes alarmWhen for a boolean point only", () => {
    const breaker = { ...newPoint("modbus-tcp"), name: "Main breaker tripped", id: "breaker", table: "discrete" }
    expect(pointJson("modbus-tcp", { ...breaker, register: "0", alarmWhen: "on" })).toMatchObject({
      table: "discrete",
      dataType: "bool",
      alarmWhen: "on"
    })
    const power = { ...newPoint("modbus-tcp"), id: "power", register: "100", alarmWhen: "on" as const }
    expect(pointJson("modbus-tcp", power)).not.toHaveProperty("alarmWhen")
    expect(draftOf({ ...meter, points: [{ ...meter.points[1], alarmWhen: "off" }] }).points[0]?.alarmWhen).toBe("off")
  })

  it("writes a writable point with its limits, and none of it once it is read-only again", () => {
    const setpoint = { ...newPoint("modbus-tcp"), id: "setpoint", register: "10", writable: true }
    expect(pointJson("modbus-tcp", { ...setpoint, limitMin: "15", limitMax: "25,5" })).toMatchObject({
      writable: true,
      limits: { min: 15, max: 25.5 }
    })
    // Without limits the gateway's check names the field: the limits are written as typed.
    expect(pointJson("modbus-tcp", setpoint)).toMatchObject({ writable: true, limits: { min: "", max: "" } })
    const relay = { ...newPoint("modbus-tcp"), id: "relay", table: "coil", register: "1", writable: true }
    expect(pointJson("modbus-tcp", relay)).not.toHaveProperty("limits")
    const original = {
      id: "sp",
      name: "Sp",
      table: "holding",
      address: 1,
      dataType: "float32",
      writable: true,
      limits: { min: 1, max: 2 }
    }
    const draft = draftOf({ ...meter, points: [original] }).points[0]
    if (draft === undefined) throw new Error("one point")
    expect(draft).toMatchObject({ writable: true, limitMin: "1", limitMax: "2" })
    const readOnly = pointJson("modbus-tcp", { ...draft, writable: false })
    expect(readOnly).not.toHaveProperty("writable")
    expect(readOnly).not.toHaveProperty("limits")
  })

  it("knows which points can be written and which need limits", () => {
    const point = newPoint("modbus-tcp")
    expect(canWrite("modbus-tcp", { ...point, table: "input" })).toBe(false)
    expect(canWrite("modbus-tcp", { ...point, table: "coil" })).toBe(true)
    expect(takesLimits("modbus-tcp", { ...point, table: "coil" })).toBe(false)
    expect(takesLimits("modbus-tcp", point)).toBe(true)
    const object = newPoint("bacnet-ip")
    expect(canWrite("bacnet-ip", { ...object, objectType: "analog-input" })).toBe(false)
    expect(canWrite("bacnet-ip", { ...object, objectType: "analog-value" })).toBe(true)
    expect(isBoolean("bacnet-ip", { ...object, objectType: "binary-output" })).toBe(true)
    expect(takesLimits("bacnet-ip", { ...object, objectType: "binary-output" })).toBe(false)
  })
})

describe("discoveredDevice", () => {
  const found = {
    instance: 2001,
    address: "127.0.0.1:47809",
    name: "Heat pump",
    id: "heat-pump",
    listed: 4,
    durationMs: 120,
    pollIntervalMs: 10_000,
    objects: [
      {
        objectType: "analog-input",
        instance: 1,
        name: "Flow",
        id: "flow",
        description: "Heating water leaving the heat pump",
        unit: "unit:DEG_C",
        value: 41.5,
        publish: { mode: "aggregate" as const, intervalMs: 60_000 },
        configured: false
      },
      { objectType: "binary-value", instance: 2, name: "Fault", id: "fault", value: false, configured: false },
      {
        objectType: "analog-output",
        instance: 3,
        name: "Setpoint",
        id: "setpoint",
        value: 45,
        publish: { mode: "sample" as const, intervalMs: 60_000 },
        configured: false
      },
      { objectType: "analog-input", instance: 4, name: "Return", id: "return", configured: true }
    ]
  }

  it("ticks inputs and values to start with, not outputs or objects read already", () => {
    expect(found.objects.filter(pickedByDefault).map((object) => object.id)).toEqual(["flow", "fault"])
  })

  it("makes a new BACnet device of the objects picked, with their names, descriptions, units and publish modes, none writable", () => {
    const draft = discoveredDevice(found, new Set(["analog-input:1", "analog-output:3"]))
    expect(draft).toMatchObject({
      protocol: "bacnet-ip",
      id: "heat-pump",
      deviceInstance: "2001",
      address: "127.0.0.1:47809"
    })
    expect(draft.points.map((point) => [point.id, point.name, point.unit, point.objectType, point.instance])).toEqual([
      ["flow", "Flow", "°C", "analog-input", "1"],
      ["setpoint", "Setpoint", "", "analog-output", "3"]
    ])
    expect(deviceJson(draft)).toEqual({
      protocol: "bacnet-ip",
      id: "heat-pump",
      deviceInstance: 2001,
      address: "127.0.0.1:47809",
      pollIntervalMs: 10_000,
      points: [
        {
          id: "flow",
          name: "Flow",
          description: "Heating water leaving the heat pump",
          unit: "unit:DEG_C",
          objectType: "analog-input",
          instance: 1,
          publish: { mode: "aggregate", intervalMs: 60_000 }
        },
        {
          id: "setpoint",
          name: "Setpoint",
          objectType: "analog-output",
          instance: 3,
          publish: { mode: "sample", intervalMs: 60_000 }
        }
      ]
    })
  })
})

describe("shownPoints", () => {
  const points = Array.from({ length: 300 }, (_, index) => ({
    ...newPoint("modbus-tcp"),
    key: `k${index}`,
    name: `Register ${index}`,
    id: `r-${index}`,
    address: String(100 + index)
  }))

  it("draws a page of a device with hundreds of points, and says how many are not drawn", () => {
    const shown = shownPoints("modbus-tcp", points, {}, "", POINT_PAGE)
    expect(shown.positions).toEqual(Array.from({ length: POINT_PAGE }, (_, index) => index))
    expect(shown).toMatchObject({ matching: 300, hidden: 300 - POINT_PAGE })
    expect(shownPoints("modbus-tcp", points, {}, "", 1_000)).toMatchObject({ matching: 300, hidden: 0 })
  })

  it("draws every point with an issue shown, beyond the page and whatever the search", () => {
    const issues = { k250: { address: ["already read by Register 3"] }, k7: {} }
    const shown = shownPoints("modbus-tcp", points, issues, "", POINT_PAGE)
    expect(shown.positions.at(-1)).toBe(250)
    expect(shown.positions).toHaveLength(POINT_PAGE + 1)
    expect(shown.hidden).toBe(300 - POINT_PAGE - 1)
    const searched = shownPoints("modbus-tcp", points, issues, "r-12", POINT_PAGE)
    expect(searched.positions).toEqual([12, 120, 121, 122, 123, 124, 125, 126, 127, 128, 129, 250])
    expect(searched).toMatchObject({ matching: 11, hidden: 0 })
  })

  it("searches the name, the id and the source", () => {
    expect(shownPoints("modbus-tcp", points, {}, "r-42", POINT_PAGE).positions).toEqual([42])
    expect(shownPoints("modbus-tcp", points, {}, "nothing like it", POINT_PAGE)).toMatchObject({
      positions: [],
      matching: 0
    })
  })
})

describe("shownPoints and points added in the form", () => {
  it("draws an added point at the end without drawing the points before it", () => {
    const points = Array.from({ length: 100 }, (_, index) => ({ ...newPoint("modbus-tcp"), key: `k${index}` }))
    const shown = shownPoints("modbus-tcp", points, {}, "nothing like it", POINT_PAGE, new Set(["k99"]))
    expect(shown.positions).toEqual([99])
    expect(shownPoints("modbus-tcp", points, {}, "", POINT_PAGE, new Set(["k99"])).positions).toHaveLength(
      POINT_PAGE + 1
    )
  })
})
