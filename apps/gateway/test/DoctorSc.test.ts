/**
 * `doctor` on BACnet/SC: the certificate's validity and issuer from the test certificates, and the hub and the
 * devices through a simulated hub on the in-memory network under virtual time.
 */
import { describe, expect, it } from "@effect/vitest"
import { type BacnetScDevice, makeMemoryNetwork, parseConfig } from "@ot-gateway/core"
import { Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { askBacnetSc, certificateFindings, hubHint, validityOf } from "../src/DoctorSc.ts"
import { DEVICE_VMAC, room, sc, startSite } from "./support/ScSite.ts"

const certs = fileURLToPath(new URL("../../../packages/bacnet/test/certs/", import.meta.url))
const files = (cert: string, key: string) => ({
  ...sc,
  caFile: join(certs, "ca.pem"),
  certFile: join(certs, cert),
  keyFile: join(certs, key),
  heartbeatTimeoutSeconds: 60
})

const DAY = 86_400_000
const certificate = { validFrom: "Jan  1 00:00:00 2026 GMT", validTo: "Jan  1 00:00:00 2027 GMT" }
const at = (date: string) => Date.parse(date)

describe("validityOf", () => {
  it("is ok well before the end, a warning within 30 days, and a failure before the start or after the end", () => {
    expect(validityOf(certificate, at("2026-06-01"))).toEqual({ status: "ok", text: "valid until 2027-01-01" })
    expect(validityOf(certificate, at("2027-01-01") - 10 * DAY)).toEqual({
      status: "warn",
      code: "sc-certificate-expiring",
      text: "runs out on 2027-01-01, in 10 days"
    })
    expect(validityOf(certificate, at("2027-01-02"))).toMatchObject({
      status: "fail",
      code: "sc-certificate-expired"
    })
    expect(validityOf(certificate, at("2025-12-31"))).toMatchObject({
      status: "fail",
      code: "sc-certificate-not-yet-valid",
      text: "valid only from 2026-01-01"
    })
  })
})

describe("certificateFindings", () => {
  it.effect("says until when the site's certificate is valid", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(at("2027-06-01"))
      const findings = yield* certificateFindings(files("node.pem", "node.key"))
      expect(findings).toEqual([
        {
          check: "bacnet-sc",
          status: "ok",
          subject: "certificate",
          message: expect.stringMatching(/^the gateway's certificate valid until \d{4}-\d{2}-\d{2}$/)
        }
      ])
    })
  )

  it.effect("fails a certificate from another CA, and unusable files with the key and the file", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(at("2027-06-01"))
      const stranger = yield* certificateFindings(files("stranger.pem", "stranger.key"))
      expect(stranger[0]).toMatchObject({ status: "fail", code: "sc-certificate-untrusted" })
      const missing = yield* certificateFindings({ ...files("node.pem", "node.key"), keyFile: "/nowhere.key" })
      expect(missing).toEqual([
        expect.objectContaining({
          status: "fail",
          code: "sc-certificate-files",
          message: expect.stringContaining("bacnet.sc.keyFile: /nowhere.key does not exist")
        })
      ])
    })
  )

  it.effect("fails a full chain from another CA, and passes a CA bundle that keeps an expired old CA", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(at("2027-06-01"))
      const folder = mkdtempSync(join(tmpdir(), "sc-chain-"))
      const fullChain = join(folder, "stranger-chain.pem")
      writeFileSync(
        fullChain,
        readFileSync(join(certs, "stranger.pem"), "utf8") + readFileSync(join(certs, "other-ca.pem"), "utf8")
      )
      const chained = yield* certificateFindings({ ...files("node.pem", "stranger.key"), certFile: fullChain })
      expect(chained[0]).toMatchObject({ status: "fail", code: "sc-certificate-untrusted" })
      const bundle = join(folder, "bundle.pem")
      writeFileSync(
        bundle,
        readFileSync(join(certs, "old-ca.pem"), "utf8") + readFileSync(join(certs, "ca.pem"), "utf8")
      )
      const rolled = yield* certificateFindings({ ...files("node.pem", "node.key"), caFile: bundle })
      expect(rolled.map((finding) => finding.status)).toEqual(["ok"])
    })
  )

  it.effect("warns weeks before the certificate runs out", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(at("2027-06-01"))
      const [ok] = yield* certificateFindings(files("node.pem", "node.key"))
      const until = /valid until (\S+)/.exec(ok?.message ?? "")?.[1] ?? ""
      yield* TestClock.setTime(Date.parse(until) - 5 * DAY)
      const [soon] = yield* certificateFindings(files("node.pem", "node.key"))
      expect(soon).toMatchObject({ status: "warn", code: "sc-certificate-expiring" })
      expect(soon?.message).toContain("in 5 days")
    })
  )
})

describe("hubHint", () => {
  it("names the handshake, a refused port, a taken VMAC, or the hub and its URI", () => {
    expect(hubHint("TLS alert: certificate unknown")).toContain("TLS handshake failed")
    expect(hubHint("connection refused by 10.0.0.2:4443")).toContain("nothing accepts connections")
    expect(hubHint("the hub has a duplicate VMAC")).toContain("another node holds")
    expect(hubHint("no answer")).toContain("bacnet.sc.primaryHubUri")
  })
})

const configWith = (devices: ReadonlyArray<unknown>) =>
  parseConfig(
    JSON.stringify({ site: "home", building: "pi", mqtt: { url: "mqtt://127.0.0.1" }, bacnet: { sc }, devices })
  )

const scDevices = (devices: ReadonlyArray<unknown>) =>
  Effect.map(configWith(devices), (config) => ({
    config,
    devices: config.devices.filter((device): device is BacnetScDevice => device.protocol === "bacnet-sc")
  }))

describe("askBacnetSc", () => {
  it.effect("is on the hub, and finds each device through it, by Who-Is or at its VMAC", () =>
    Effect.gen(function* () {
      const memory = makeMemoryNetwork()
      yield* startSite(memory)
      const { config, devices } = yield* scDevices([
        room(),
        { ...room({ vmac: DEVICE_VMAC }), id: "fixed" },
        { ...room(), id: "gone", deviceInstance: 9 }
      ])
      const asking = yield* askBacnetSc(config, devices, () => "next", memory.host("10.0.0.1")).pipe(Effect.forkChild)
      for (let i = 0; i < 300; i++) yield* TestClock.adjust("100 millis")
      const found = yield* Fiber.join(asking)
      expect(found.hub).toEqual([
        { check: "bacnet-sc", status: "ok", subject: "hub", message: `on the hub at ${sc.primaryHubUri}` }
      ])
      expect(found.devices.map((finding) => [finding.subject, finding.status, finding.message])).toEqual([
        ["room", "ok", `bacnet-sc device 2001: answered from VMAC ${DEVICE_VMAC}`],
        ["fixed", "ok", `bacnet-sc device 2001: answered from VMAC ${DEVICE_VMAC}`],
        ["gone", "fail", "device 9 not found through the hub: no I-Am answered"]
      ])
    }).pipe(Effect.scoped)
  )

  it.effect("waits past a primary that drops packets for the failover, and says why the primary did not take it", () =>
    Effect.gen(function* () {
      const memory = makeMemoryNetwork()
      yield* startSite(memory)
      memory.partition("10.0.0.9", true)
      const config = yield* parseConfig(
        JSON.stringify({
          site: "home",
          building: "pi",
          mqtt: { url: "mqtt://127.0.0.1" },
          bacnet: { sc: { ...sc, primaryHubUri: "wss://10.0.0.9:4443", failoverHubUri: sc.primaryHubUri } },
          devices: [room()]
        })
      )
      const devices = config.devices.filter((device): device is BacnetScDevice => device.protocol === "bacnet-sc")
      const asking = yield* askBacnetSc(config, devices, () => "next", memory.host("10.0.0.1")).pipe(Effect.forkChild)
      for (let i = 0; i < 800; i++) yield* TestClock.adjust("100 millis")
      const found = yield* Fiber.join(asking)
      expect(found.hub).toEqual([expect.objectContaining({ status: "warn", code: "sc-hub-failover", subject: "hub" })])
      expect(found.hub[0]?.message).toContain(`on the failover hub at ${sc.primaryHubUri}`)
      expect(found.devices).toEqual([expect.objectContaining({ subject: "room", status: "ok" })])
    }).pipe(Effect.scoped)
  )

  it.effect("fails the hub when none answers, with what to check, and skips the devices", () =>
    Effect.gen(function* () {
      const memory = makeMemoryNetwork()
      const { config, devices } = yield* scDevices([room()])
      const asking = yield* askBacnetSc(config, devices, () => "next", memory.host("10.0.0.1")).pipe(Effect.forkChild)
      for (let i = 0; i < 300; i++) yield* TestClock.adjust("100 millis")
      const found = yield* Fiber.join(asking)
      expect(found.hub).toEqual([
        expect.objectContaining({ status: "fail", code: "sc-hub-unreachable", subject: "hub" })
      ])
      expect(found.devices).toEqual([
        expect.objectContaining({ subject: "room", status: "skip", message: expect.stringContaining("not on the") })
      ])
    }).pipe(Effect.scoped)
  )
})
