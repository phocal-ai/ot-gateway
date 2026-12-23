/**
 * Who may change the gateway through its status page: only the page itself (same Origin as Host, the custom
 * header), and on a page bound to the LAN only with the edit token.
 */
import { describe, expect, it } from "@effect/vitest"
import { Option, Redacted, Schema } from "effect"
import { describeConfigChange } from "../src/ConfigChange.ts"
import { editAccess, isReadOnlyMethod, isSameOrigin, writeRefusal } from "../src/EditGuard.ts"
import { makeEditThrottle, pageAccess } from "../src/PageLogin.ts"
import { GatewayConfig } from "@ot-gateway/core"

const parseConfigSync = Schema.decodeUnknownSync(GatewayConfig)
const simulated = (id: string, max = 1) => ({
  protocol: "simulator",
  id,
  points: [{ id: "p", name: "P", waveform: "sine", min: 0, max, periodSeconds: 60 }]
})
const noToken = Option.none<Redacted.Redacted>()
const token = Option.some(Redacted.make("s3cret-token-long-enough"))
const fromPage = { host: "127.0.0.1:8080", origin: "http://127.0.0.1:8080", "x-ot-gateway": "1" }

describe("editAccess", () => {
  it("allows editing on loopback without a token, and on the LAN only with one", () => {
    expect(editAccess("127.0.0.1", noToken)).toEqual({ allowed: true, auth: "none" })
    expect(editAccess("::1", noToken)).toEqual({ allowed: true, auth: "none" })
    expect(editAccess("localhost", noToken)).toEqual({ allowed: true, auth: "none" })
    expect(editAccess("0.0.0.0", noToken)).toMatchObject({
      allowed: false,
      reason: expect.stringContaining("0.0.0.0"),
      fix: expect.stringContaining("OT_GATEWAY_EDIT_TOKEN")
    })
    expect(editAccess("0.0.0.0", token)).toEqual({ allowed: true, auth: "token" })
    expect(editAccess("127.0.0.1", token)).toEqual({ allowed: true, auth: "token" })
  })

  it("keeps editing off with a token shorter than 16 characters, on loopback too", () => {
    const short = Option.some(Redacted.make("s3cret-token"))
    for (const bind of ["0.0.0.0", "127.0.0.1"])
      expect(editAccess(bind, short)).toMatchObject({
        allowed: false,
        reason: expect.stringContaining("shorter than 16"),
        fix: expect.stringContaining("--generate")
      })
  })
})

describe("writeRefusal", () => {
  const loopback = editAccess("127.0.0.1", noToken)

  it("lets the page's own write through", () => {
    expect(writeRefusal(fromPage, loopback, noToken, true)).toBeUndefined()
    expect(isSameOrigin("https://gw.local:8443", "gw.local:8443")).toBe(true)
    expect(isSameOrigin("http://localhost:8080", "localhost")).toBe(false)
  })

  it("refuses a write without Origin, from another origin, or without the custom header", () => {
    expect(writeRefusal({ ...fromPage, origin: undefined }, loopback, noToken, true)).toContain("no Origin header")
    expect(writeRefusal({ ...fromPage, origin: "http://evil.example" }, loopback, noToken, true)).toContain(
      "another site"
    )
    expect(writeRefusal({ ...fromPage, origin: "http://127.0.0.1:9999" }, loopback, noToken, true)).toContain(
      "another site"
    )
    expect(writeRefusal({ ...fromPage, origin: "null" }, loopback, noToken, true)).toContain("another site")
    expect(writeRefusal({ ...fromPage, "x-ot-gateway": undefined }, loopback, noToken, true)).toContain(
      "X-OT-Gateway".toLowerCase()
    )
  })

  it("refuses every write on a LAN page without a token, and asks for the token when one is set", () => {
    const lanPage = { host: "192.168.1.20:8080", origin: "http://192.168.1.20:8080", "x-ot-gateway": "1" }
    expect(writeRefusal(lanPage, editAccess("0.0.0.0", noToken), noToken, false)).toContain("OT_GATEWAY_EDIT_TOKEN")
    const withToken = editAccess("0.0.0.0", token)
    expect(writeRefusal(lanPage, withToken, token, false)).toContain("Authorization: Bearer")
    expect(writeRefusal({ ...lanPage, authorization: "Bearer wrong" }, withToken, token, false)).toContain(
      "Authorization: Bearer"
    )
    expect(writeRefusal({ ...lanPage, authorization: "s3cret-token" }, withToken, token, false)).toContain(
      "Authorization: Bearer"
    )
    expect(
      writeRefusal({ ...lanPage, authorization: "Bearer s3cret-token-long-enough" }, withToken, token, false)
    ).toBeUndefined()
    // A token never makes a foreign origin acceptable.
    expect(
      writeRefusal(
        { ...lanPage, origin: "http://evil.example", authorization: "Bearer s3cret-token-long-enough" },
        withToken,
        token,
        false
      )
    ).toContain("another site")
  })

  it("takes a write through a proxy to a loopback page only with a token", () => {
    expect(writeRefusal(fromPage, loopback, noToken, false)).toContain("needs OT_GATEWAY_EDIT_TOKEN")
    const withToken = editAccess("127.0.0.1", token)
    expect(writeRefusal(fromPage, withToken, token, false)).toContain("Authorization: Bearer")
    const authorized = { ...fromPage, authorization: "Bearer s3cret-token-long-enough" }
    expect(writeRefusal(authorized, withToken, token, false)).toBeUndefined()
  })

  it("only GET and HEAD skip the rules", () => {
    expect(["GET", "HEAD"].every(isReadOnlyMethod)).toBe(true)
    expect(["POST", "PUT", "DELETE", "PATCH", "OPTIONS"].some(isReadOnlyMethod)).toBe(false)
  })
})

describe("describeConfigChange", () => {
  const base = {
    site: "s",
    building: "b",
    mqtt: { url: "mqtt://localhost:1883", clientId: "a" },
    devices: [simulated("d1"), simulated("d2")]
  }

  it("names the gateway and broker settings, and the devices, that changed", () => {
    const after = {
      ...base,
      site: "t",
      mqtt: { url: "mqtt://localhost:1883", clientId: "b" },
      devices: [simulated("d1", 2), simulated("d3")]
    }
    const change = describeConfigChange(parseConfigSync(base), parseConfigSync(after))
    expect(change.changes).toEqual([
      "gateway: site",
      "broker: clientId",
      "device d3 added",
      "device d2 removed",
      "device d1 changed"
    ])
    expect(change.restartNeeded).toEqual([])
    expect(change.summary).toBe(
      "gateway: site; broker: clientId; device d3 added; device d2 removed; device d1 changed"
    )
  })

  /** A meter with a setpoint and a relay, each with `points`' extra fields. */
  const meter = (points: ReadonlyArray<Record<string, unknown>>) => ({
    ...base,
    devices: [
      {
        protocol: "modbus-tcp",
        id: "meter",
        host: "10.0.0.3",
        points: [
          { id: "setpoint", name: "Setpoint", table: "holding", address: 1, dataType: "float32", ...points[0] },
          { id: "relay", name: "Relay", table: "coil", address: 2, dataType: "bool", ...points[1] }
        ]
      }
    ]
  })

  it("names every point that takes commands now, with its limits, and every one that no longer does", () => {
    const before = parseConfigSync(meter([{}, { writable: true }]))
    const after = parseConfigSync(meter([{ writable: true, limits: { min: 10, max: 30 } }, {}]))
    expect(describeConfigChange(before, after).changes).toEqual([
      "device meter changed",
      "writes allowed: meter/setpoint (10 to 30)",
      "writes turned off: meter/relay"
    ])
    const narrower = parseConfigSync(meter([{ writable: true, limits: { min: 15, max: 25 } }, {}]))
    expect(describeConfigChange(after, narrower).changes).toContain("write limits changed: meter/setpoint (15 to 25)")
  })

  it("names the BACnet/IP settings that changed, applied without a restart", () => {
    const change = describeConfigChange(
      parseConfigSync(base),
      parseConfigSync({ ...base, bacnet: { port: 47820, broadcastAddress: "192.168.1.255" } })
    )
    expect(change.changes).toEqual(["BACnet: port, broadcastAddress"])
    expect(change.restartNeeded).toEqual([])
  })

  it("says what waits for a restart, and when nothing changed", () => {
    const same = parseConfigSync(base)
    expect(describeConfigChange(same, same)).toEqual({ summary: "nothing to apply", changes: [], restartNeeded: [] })
    const change = describeConfigChange(same, parseConfigSync({ ...base, status: { port: 9090 } }))
    expect(change.restartNeeded).toEqual(["status page"])
    expect(change.summary).toBe("status page added (status page: after a restart)")
  })
})

describe("makeEditThrottle", () => {
  const a = { address: "10.0.0.7", session: "a" }
  const b = { address: "10.0.0.7", session: "b" }

  it("lets five wrong tokens through, then waits 1 s doubling, and starts over after a right one", () => {
    const throttle = makeEditThrottle()
    for (let i = 0; i < 4; i++) throttle.judged(a, false, 0)
    expect(throttle.waitMs(a, 0)).toBe(0)
    throttle.judged(a, false, 0)
    expect(throttle.waitMs(a, 0)).toBe(1000)
    expect(throttle.waitMs(a, 1000)).toBe(0)
    throttle.judged(a, false, 1000)
    expect(throttle.waitMs(a, 1000)).toBe(2000)
    throttle.judged(a, true, 3000)
    expect(throttle.waitMs(a, 3000)).toBe(0)
    throttle.judged(a, false, 3000)
    expect(throttle.waitMs(a, 3000)).toBe(0)
  })

  it("makes only the sender of the wrong tokens wait", () => {
    const throttle = makeEditThrottle()
    for (let i = 0; i < 20; i++) throttle.judged(a, false, 0)
    expect(throttle.waitMs(a, 0)).toBe(60_000)
    expect(throttle.waitMs(b, 0)).toBe(0)
  })

  it("counts an address over all its sessions, ten to one", () => {
    const throttle = makeEditThrottle()
    for (let i = 0; i < 49; i++) throttle.judged({ address: "10.0.0.7", session: `s-${i}` }, false, 0)
    expect(throttle.waitMs(b, 0)).toBe(0)
    throttle.judged(a, false, 0)
    expect(throttle.waitMs(b, 0)).toBe(1000)
    expect(throttle.waitMs({ address: "10.0.0.8", session: "c" }, 0)).toBe(0)
  })
})

describe("pageAccess with a short edit token", () => {
  it("does not sign in with it: the page stays closed without a password", () => {
    expect(pageAccess("0.0.0.0", noToken, Option.some(Redacted.make("short")))).toMatchObject({ _tag: "closed" })
    expect(pageAccess("0.0.0.0", noToken, token)).toMatchObject({ _tag: "login" })
  })
})
