/**
 * The Settings tab's editor, without a browser: values read from the config file's text, written back without
 * touching anything else, issues put under their field, and the headers every write carries.
 */
import { describe, expect, it } from "@effect/vitest"
import {
  isChanged,
  isOff,
  issuesByField,
  passwordProblem,
  passwordTravelsInClear,
  savedMessage,
  splitPasswordIssues,
  undoneMessage,
  valuesFrom,
  withoutBlock,
  withoutPasswordVariable,
  withPasswordVariable,
  withValues
} from "../src/lib/editor.ts"
import { writeHeaders } from "../src/lib/editor-api.ts"

const file = `${JSON.stringify(
  {
    site: "s",
    building: "b",
    mqtt: { url: "mqtt://localhost:1883", clientId: "gw", passwordEnv: "MQTT_PASSWORD" },
    devices: [{ protocol: "simulator", id: "meter", points: [] }]
  },
  null,
  2
)}\n`

describe("valuesFrom", () => {
  it("reads a card's fields from the file, empty for what it leaves out", () => {
    expect(valuesFrom(file, "gateway")).toEqual({
      site: "s",
      building: "b",
      topicPrefix: "",
      id: "",
      healthIntervalMs: ""
    })
    expect(valuesFrom(file, "mqtt")).toEqual({
      url: "mqtt://localhost:1883",
      username: "",
      clientId: "gw",
      version: ""
    })
    expect(valuesFrom("{ broken", "gateway")).toBeUndefined()
    expect(valuesFrom("[]", "gateway")).toBeUndefined()
  })
})

describe("withValues", () => {
  it("writes the fields in, keeps everything else and its order, and drops an emptied optional one", () => {
    const next = withValues(file, "mqtt", {
      url: " mqtts://broker:8883 ",
      username: "gw-user",
      clientId: "",
      version: "5"
    })
    expect(next).toBe(
      `${JSON.stringify(
        {
          site: "s",
          building: "b",
          mqtt: { url: "mqtts://broker:8883", passwordEnv: "MQTT_PASSWORD", username: "gw-user", version: "5" },
          devices: [{ protocol: "simulator", id: "meter", points: [] }]
        },
        null,
        2
      )}\n`
    )
  })

  it("writes a number field as a number, and leaves text that is not one for the check to name", () => {
    // The health interval is typed in seconds, as a device's interval is; the file keeps milliseconds.
    const values = { site: "t", building: "b", id: "second", healthIntervalMs: "30" }
    expect(JSON.parse(withValues(file, "gateway", values) ?? "")).toMatchObject({
      site: "t",
      id: "second",
      healthIntervalMs: 30_000
    })
    expect(valuesFrom(withValues(file, "gateway", values) ?? "", "gateway")?.["healthIntervalMs"]).toBe("30")
    expect(JSON.parse(withValues(file, "gateway", { ...values, healthIntervalMs: "soon" }) ?? "")).toMatchObject({
      healthIntervalMs: "soon"
    })
    // A required field emptied stays in the file, empty, so the check says it is required.
    expect(JSON.parse(withValues(file, "gateway", { ...values, site: "" }) ?? "")).toMatchObject({ site: "" })
  })

  it("knows when the form differs from the file", () => {
    expect(
      isChanged(file, "gateway", { site: "s", building: "b", topicPrefix: "", id: "", healthIntervalMs: "" })
    ).toBe(false)
    expect(isChanged(file, "gateway", { site: "s ", building: "b", id: "", healthIntervalMs: "" })).toBe(false)
    expect(isChanged(file, "gateway", { site: "t", building: "b", id: "", healthIntervalMs: "" })).toBe(true)
  })
})

/** The BACnet/IP card's values: every field empty (its default) but those given. */
const bacnet = (values: Record<string, string>) => ({
  port: "",
  broadcastAddress: "",
  bbmdAddress: "",
  foreignDevice: "",
  foreignDeviceTtlSeconds: "",
  bindAddress: "",
  requestTimeoutMs: "",
  retries: "",
  covLifetimeSeconds: "",
  ...values
})

describe("the BACnet/IP card", () => {
  it("reads empty fields from a file without a bacnet block, and adds one with what is typed", () => {
    expect(valuesFrom(file, "bacnet")).toEqual(bacnet({}))
    const next = JSON.parse(withValues(file, "bacnet", bacnet({ port: "47820", broadcastAddress: "10.0.0.255" })) ?? "")
    expect(next).toMatchObject({ bacnet: { port: 47_820, broadcastAddress: "10.0.0.255" } })
    expect(next.devices).toHaveLength(1)
  })

  it("leaves no empty bacnet block behind when every field is back at its default", () => {
    const withBlock = withValues(file, "bacnet", bacnet({ retries: "3" })) ?? ""
    expect(valuesFrom(withBlock, "bacnet")).toEqual(bacnet({ retries: "3" }))
    expect(JSON.parse(withValues(withBlock, "bacnet", bacnet({})) ?? "")).not.toHaveProperty("bacnet")
    expect(isChanged(withBlock, "bacnet", bacnet({ retries: "3" }))).toBe(false)
  })

  it("turns the foreign device registration on as true, and off by taking the key out", () => {
    const on = withValues(file, "bacnet", bacnet({ bbmdAddress: "10.20.0.5", foreignDevice: "true" })) ?? ""
    expect(JSON.parse(on).bacnet).toEqual({ bbmdAddress: "10.20.0.5", foreignDevice: true })
    expect(valuesFrom(on, "bacnet")).toEqual(bacnet({ bbmdAddress: "10.20.0.5", foreignDevice: "true" }))
    expect(isChanged(on, "bacnet", bacnet({ bbmdAddress: "10.20.0.5", foreignDevice: "true" }))).toBe(false)
    const off = withValues(on, "bacnet", bacnet({ bbmdAddress: "10.20.0.5" })) ?? ""
    expect(JSON.parse(off).bacnet).toEqual({ bbmdAddress: "10.20.0.5" })
    // Written as false in the file by hand: off in the form.
    const byHand = withValues(file, "bacnet", bacnet({ retries: "3" }))?.replace(
      '"retries": 3',
      '"foreignDevice": false'
    )
    expect(valuesFrom(byHand ?? "", "bacnet")?.["foreignDevice"]).toBe("")
  })

  it("leaves a foreign device value that is no boolean in the file, so the check names it", () => {
    const wrong = withValues(file, "bacnet", bacnet({ retries: "3" }))?.replace(
      '"retries": 3',
      '"foreignDevice": "true"'
    )
    const saved = withValues(wrong ?? "", "bacnet", bacnet({ bbmdAddress: "10.20.0.5" })) ?? ""
    expect(JSON.parse(saved).bacnet).toEqual({ foreignDevice: "true", bbmdAddress: "10.20.0.5" })
    // Turning the switch on writes the boolean over it.
    const on = withValues(wrong ?? "", "bacnet", bacnet({ bbmdAddress: "10.20.0.5", foreignDevice: "true" })) ?? ""
    expect(JSON.parse(on).bacnet).toEqual({ foreignDevice: true, bbmdAddress: "10.20.0.5" })
  })

  it("puts the check's issues under the BACnet field", () => {
    const issues = [{ path: ["bacnet", "port"], message: "must be between 1 and 65535" }]
    expect(issuesByField(issues, "bacnet").byField).toEqual({ port: ["must be between 1 and 65535"] })
  })
})

describe("issuesByField", () => {
  it("puts each issue under its field, and the rest of the file's issues apart", () => {
    const issues = [
      { path: ["mqtt", "url"], message: "must start with mqtts:// or mqtt://" },
      { path: ["site"], message: "must be a slug" },
      { path: ["devices", 0, "points"], message: "must not be empty" },
      { path: [], message: "is not valid JSON" }
    ]
    expect(issuesByField(issues, "mqtt")).toEqual({
      byField: { url: ["must start with mqtts:// or mqtt://"] },
      elsewhere: ["site: must be a slug", "devices.0.points: must not be empty", "is not valid JSON"]
    })
    expect(issuesByField(issues, "gateway").byField).toEqual({ site: ["must be a slug"] })
  })
})

describe("writes", () => {
  it("carry the page's header, and the token when there is one", () => {
    expect(writeHeaders(undefined)).toEqual({ "x-ot-gateway": "1" })
    expect(writeHeaders("")).toEqual({ "x-ot-gateway": "1" })
    expect(writeHeaders("abc")).toEqual({ "x-ot-gateway": "1", authorization: "Bearer abc" })
  })

  it("say what a save applied", () => {
    expect(savedMessage({ summary: "gateway: site", changes: ["gateway: site"], restartNeeded: [] })).toBe(
      "Saved and applied: gateway: site."
    )
    expect(savedMessage({ summary: "nothing to apply", changes: [], restartNeeded: [] })).toBe(
      "Saved. Nothing changed, so nothing had to be applied."
    )
  })
})

describe("the broker password", () => {
  it("names the usual variable when the file names none, and keeps the file's own", () => {
    expect(withPasswordVariable(file)).toBe(file)
    const without = `${JSON.stringify({ site: "s", building: "b", mqtt: { url: "mqtt://h" }, devices: [] }, null, 2)}\n`
    const named = withPasswordVariable(without)
    expect(JSON.parse(named ?? "{}")).toEqual({
      site: "s",
      building: "b",
      mqtt: { url: "mqtt://h", passwordEnv: "MQTT_PASSWORD" },
      devices: []
    })
    expect(withPasswordVariable("{ broken")).toBeUndefined()
  })

  it("drops the variable with a login that is removed, and nothing else", () => {
    const without = withoutPasswordVariable(file)
    expect(JSON.parse(without ?? "{}").mqtt).toEqual({ url: "mqtt://localhost:1883", clientId: "gw" })
    expect(withoutPasswordVariable(without ?? "")).toBe(without)
  })

  it("refuses what the env file cannot hold before it is sent", () => {
    expect(passwordProblem('pa$$ word "x"')).toBeUndefined()
    expect(passwordProblem("it's")).toMatch(/single quote/)
    expect(passwordProblem("two\nlines")).toMatch(/line break/)
    expect(passwordProblem("x".repeat(1025))).toMatch(/Longer than 1024/)
  })

  it("puts the gateway's issues about the password under its field, the rest where they were", () => {
    const split = splitPasswordIssues([
      { path: ["mqtt", "password"], message: "the password is empty" },
      { path: ["mqtt", "url"], message: "not a URL" }
    ])
    expect(split.password).toEqual(["the password is empty"])
    expect(split.rest).toEqual([{ path: ["mqtt", "url"], message: "not a URL" }])
  })

  it("warns only when the page is open over the network without TLS", () => {
    expect(passwordTravelsInClear({ protocol: "http:", hostname: "192.168.1.20" })).toBe(true)
    expect(passwordTravelsInClear({ protocol: "http:", hostname: "gateway.local" })).toBe(true)
    expect(passwordTravelsInClear({ protocol: "http:", hostname: "localhost" })).toBe(false)
    expect(passwordTravelsInClear({ protocol: "http:", hostname: "127.0.0.1" })).toBe(false)
    expect(passwordTravelsInClear({ protocol: "https:", hostname: "192.168.1.20" })).toBe(false)
  })
})

describe("the buffer and history blocks", () => {
  const off = `${JSON.stringify({ site: "s", building: "b", mqtt: { url: "mqtt://h:1883" }, devices: [] }, null, 2)}\n`
  const on = withValues(off, "buffer", valuesFrom(off, "buffer") ?? {}) ?? ""

  it("a block the file leaves out is off, and its form starts with the file init gives it", () => {
    expect(isOff(off, "buffer")).toBe(true)
    expect(isOff(off, "mqtt")).toBe(false)
    expect(valuesFrom(off, "buffer")).toEqual({ path: "./ot-gateway-buffer.sqlite", maxRows: "" })
    expect(valuesFrom(off, "history")).toEqual({ path: "./ot-gateway-history.sqlite", retentionDays: "" })
  })

  it("saving the form as it opens turns the block on, with the defaults left to the gateway", () => {
    expect(isChanged(off, "buffer", valuesFrom(off, "buffer") ?? {})).toBe(true)
    expect(JSON.parse(on)).toMatchObject({ buffer: { path: "./ot-gateway-buffer.sqlite" } })
    expect(JSON.parse(on).buffer).not.toHaveProperty("maxRows")
    expect(isOff(on, "buffer")).toBe(false)
    expect(isChanged(on, "buffer", valuesFrom(on, "buffer") ?? {})).toBe(false)
  })

  it("writes a number as a number and keeps the rest of the file", () => {
    const text = withValues(on, "buffer", { path: "/var/lib/ot-gateway/buffer.sqlite", maxRows: "50000" }) ?? ""
    expect(JSON.parse(text)).toEqual({
      ...JSON.parse(off),
      buffer: { path: "/var/lib/ot-gateway/buffer.sqlite", maxRows: 50000 }
    })
    const history = withValues(text, "history", { path: "./h.sqlite", retentionDays: "14" }) ?? ""
    expect(JSON.parse(history).history).toEqual({ path: "./h.sqlite", retentionDays: 14 })
    expect(JSON.parse(history).buffer).toEqual(JSON.parse(text).buffer)
  })

  it("turning a block off takes only that block out", () => {
    expect(withoutBlock(on, "buffer")).toBe(off)
    expect(withoutBlock("not json", "buffer")).toBeUndefined()
  })

  it("puts the gateway's issues under the block's fields", () => {
    const { byField, elsewhere } = issuesByField(
      [
        { path: ["history", "retentionDays"], message: "Expected a value between 1 and 30, got 99" },
        { path: ["devices", 0, "id"], message: "bad id" }
      ],
      "history"
    )
    expect(byField).toEqual({ retentionDays: ["Expected a value between 1 and 30, got 99"] })
    expect(elsewhere).toEqual(["devices.0.id: bad id"])
  })
})

describe("undoneMessage", () => {
  it("says what going back changed, and that a second undo brings it back", () => {
    expect(
      undoneMessage({ summary: "device meter removed", changes: ["device meter removed"], restartNeeded: [] }, "13:27")
    ).toBe(
      "Went back to the config from before the last change at 13:27: device meter removed. Undo again brings the change back."
    )
    expect(undoneMessage({ summary: "nothing to apply", changes: [], restartNeeded: [] })).toContain(
      "Nothing had to be applied"
    )
  })
})
