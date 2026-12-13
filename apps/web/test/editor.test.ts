/**
 * The Settings tab's editor, without a browser: values read from the config file's text, written back without
 * touching anything else, issues put under their field, and the headers every write carries.
 */
import { describe, expect, it } from "@effect/vitest"
import {
  isChanged,
  issuesByField,
  passwordProblem,
  passwordTravelsInClear,
  savedMessage,
  splitPasswordIssues,
  valuesFrom,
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
    expect(valuesFrom(file, "gateway")).toEqual({ site: "s", building: "b", id: "", healthIntervalMs: "" })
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
    expect(isChanged(file, "gateway", { site: "s", building: "b", id: "", healthIntervalMs: "" })).toBe(false)
    expect(isChanged(file, "gateway", { site: "s ", building: "b", id: "", healthIntervalMs: "" })).toBe(false)
    expect(isChanged(file, "gateway", { site: "t", building: "b", id: "", healthIntervalMs: "" })).toBe(true)
  })
})

/** The BACnet/IP card's values: every field empty (its default) but those given. */
const bacnet = (values: Record<string, string>) => ({
  port: "",
  broadcastAddress: "",
  bbmdAddress: "",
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
