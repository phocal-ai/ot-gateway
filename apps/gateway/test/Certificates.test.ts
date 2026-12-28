/**
 * The certificate files the config names: read from the test certificates, which of a file's counts, the warning as
 * the days pass (under virtual time), and what `status` and `doctor` say about them.
 */
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem"
import { describe, expect, it } from "@effect/vitest"
import { type CertificateStatus, certificateSentence, certificateState, certificatesToCheck } from "@ot-gateway/api"
import { parseConfig } from "@ot-gateway/core"
import { Effect, Fiber, Logger } from "effect"
import { TestClock } from "effect/testing"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { certificatesAt, countingAt, readCertificates, watchCertificates } from "../src/Certificates.ts"
import { certificateFileFindings } from "../src/Doctor.ts"
import { certificateLines } from "../src/StatusReport.ts"

const mqtt = fileURLToPath(new URL("../../../packages/mqtt/test/certs/", import.meta.url))
const bacnet = fileURLToPath(new URL("../../../packages/bacnet/test/certs/", import.meta.url))
const DAY = 86_400_000
const at = (date: string) => Date.parse(date)

const dates = (validFrom: string, validTo: string) => ({ validFrom: at(validFrom), validTo: at(validTo) })
const step = (name: string, each: { readonly validFrom: number; readonly validTo: number }) => [
  { ...each, subject: name, issuer: "CN=root" }
]
const pem = (name: string) => readFileSync(join(bacnet, name), "utf8")

const configWith = (caFile: string) =>
  parseConfig(
    JSON.stringify({
      site: "site",
      building: "b",
      mqtt: {
        url: "mqtts://broker.test",
        tls: { caFile, certFile: join(mqtt, "client.pem"), keyFile: join(mqtt, "client.key") }
      },
      bacnet: {
        sc: {
          primaryHubUri: "wss://hub.test:47443",
          caFile: join(bacnet, "ca.pem"),
          certFile: join(bacnet, "node.pem"),
          keyFile: join(bacnet, "node.key")
        }
      },
      status: { tls: { certFile: "/nowhere.pem", keyFile: "/nowhere.key" } },
      devices: []
    })
  )

const temporary = Effect.acquireRelease(
  Effect.sync(() => mkdtempSync(join(tmpdir(), "certificates-"))),
  (folder) => Effect.sync(() => rmSync(folder, { recursive: true }))
)

const certificate: CertificateStatus = {
  use: "broker-client",
  setting: "mqtt.tls.certFile",
  file: "client.pem",
  subject: "CN=gateway",
  issuer: "CN=ca",
  validFrom: at("2027-01-01"),
  validTo: at("2028-01-01")
}

describe("a certificate's state", () => {
  it("warns within 30 days, and says expired and not valid yet", () => {
    expect(certificateState(certificate, certificate.validTo - 30 * DAY)).toBe("ok")
    expect(certificateState(certificate, certificate.validTo - 30 * DAY + 1)).toBe("expiring")
    expect(certificateState(certificate, certificate.validTo)).toBe("expired")
    expect(certificateState(certificate, certificate.validFrom - 1)).toBe("not-yet-valid")
    expect(certificateSentence(certificate, certificate.validTo - DAY)).toBe("runs out on 2028-01-01, in 1 day")
    expect(certificateSentence(certificate, certificate.validTo - 1)).toBe("runs out on 2028-01-01, in less than a day")
    expect(certificatesToCheck([certificate], at("2027-06-01"))).toEqual([])
    expect(certificatesToCheck(undefined, 0)).toEqual([])
  })
})

describe("readCertificates", () => {
  it.effect("reads each file the config names once, and leaves out one that cannot be read", () =>
    Effect.gen(function* () {
      const folder = yield* temporary
      // An old CA kept in front of its successor stops nothing: the successor counts.
      const both = join(folder, "cas.pem")
      writeFileSync(
        both,
        `${readFileSync(join(bacnet, "old-ca.pem"), "utf8")}\n${readFileSync(join(mqtt, "ca.pem"), "utf8")}`
      )
      const found = certificatesAt(yield* readCertificates(yield* configWith(both)), at("2027-06-01"))
      expect(found.map(({ use, setting, subject }) => [use, setting, subject])).toEqual([
        ["broker-client", "mqtt.tls.certFile", "CN=test-gateway"],
        ["broker-ca", "mqtt.tls.caFile", "CN=OT Gateway test CA"],
        ["bacnet-sc", "bacnet.sc.certFile", expect.stringContaining("CN=")],
        ["bacnet-sc-ca", "bacnet.sc.caFile", "CN=OT Gateway test site CA"]
      ])
      expect(found[0]).toMatchObject({ issuer: "CN=OT Gateway test CA", validTo: at("2126-11-19T16:31:15Z") })
    }).pipe(Effect.provide(NodeFileSystem.layer))
  )
})

describe("which certificate of a file counts", () => {
  const old = dates("2020-01-01", "2028-01-01")
  const successor = dates("2027-07-01", "2037-01-01")

  it("is the one valid longest of those valid now, so a successor can be there early and the old one stay", () => {
    expect(countingAt([old, successor], at("2027-06-01"))).toBe(old)
    expect(countingAt([old, successor], at("2027-07-01"))).toBe(successor)
    expect(countingAt([old, successor], at("2029-01-01"))).toBe(successor)
    // A clock not set yet, and a file of expired ones.
    expect(countingAt([successor, old], 0)).toBe(old)
    expect(countingAt([old, dates("2020-01-01", "2027-01-01")], at("2030-01-01"))).toBe(old)
    expect(countingAt([], 0)).toBeUndefined()
  })

  it("is, of several steps to the CA, the one that fails first", () => {
    const read = {
      use: "bacnet-sc-ca",
      setting: "bacnet.sc.caFile",
      file: "ca.pem",
      steps: [step("CN=intermediate", old), step("CN=root", dates("2020-01-01", "2040-01-01"))]
    }
    expect(certificatesAt([read], at("2027-06-01")).map(({ subject }) => subject)).toEqual(["CN=intermediate"])
  })

  it.effect("is, for BACnet/SC, the CA that issued the gateway's certificate, whatever else the file holds", () =>
    Effect.gen(function* () {
      const folder = yield* temporary
      const caFile = join(folder, "cas.pem")
      writeFileSync(caFile, `${pem("other-ca.pem")}\n${pem("old-ca.pem")}\n${pem("ca.pem")}`)
      const config = yield* configWith(join(mqtt, "ca.pem"))
      const { sc } = config.bacnet
      if (sc === undefined) throw new Error("the config has bacnet.sc")
      const read = yield* readCertificates({ ...config, bacnet: { ...config.bacnet, sc: { ...sc, caFile } } })
      expect(read.find(({ use }) => use === "bacnet-sc-ca")?.steps.flat()).toEqual([
        expect.objectContaining({ subject: "CN=OT Gateway test site CA" })
      ])
    }).pipe(Effect.provide(NodeFileSystem.layer))
  )
})

describe("watchCertificates", () => {
  it.effect("says once when one starts to run out and once when it has expired", () =>
    Effect.gen(function* () {
      const lines: Array<string> = []
      const logger = Logger.make(({ logLevel, message }) => {
        lines.push(`${logLevel} ${String(message)}`)
      })
      yield* TestClock.setTime(certificate.validTo - 31 * DAY)
      const said = new Map()
      const read = [{ ...certificate, steps: [[certificate]] }]
      const fiber = yield* watchCertificates(read, said).pipe(Effect.provide(Logger.layer([logger])), Effect.forkChild)
      yield* TestClock.adjust("12 hours")
      expect(lines).toEqual([])
      yield* TestClock.adjust("3 days")
      expect(lines).toEqual(["Warn the gateway's certificate for the broker runs out on 2028-01-01, in 29 days"])
      yield* TestClock.adjust("40 days")
      expect(lines.slice(1)).toEqual(["Error the gateway's certificate for the broker expired on 2028-01-01"])
      yield* Fiber.interrupt(fiber)
      // Another config applied from the page: what was said is not said again.
      const again = yield* watchCertificates(read, said).pipe(Effect.provide(Logger.layer([logger])), Effect.forkChild)
      yield* TestClock.adjust("2 hours")
      expect(lines).toHaveLength(2)
      yield* Fiber.interrupt(again)
    })
  )
})

describe("what the commands say", () => {
  it("has a status line only for one that needs a look", () => {
    expect(certificateLines({ now: at("2027-06-01"), certificates: [certificate] })).toEqual([])
    expect(certificateLines({ now: certificate.validTo - 10 * DAY, certificates: [certificate] })).toEqual([
      "  certificate: the gateway's certificate for the broker runs out on 2028-01-01, in 10 days",
      "    check: put a new certificate in place of the file mqtt.tls.certFile names, with its key where it has one, and restart the gateway"
    ])
  })

  it.effect("doctor fails an expired one, and says when the running gateway still uses the one before", () =>
    Effect.gen(function* () {
      const folder = yield* temporary
      const path = join(folder, "ot-gateway.json")
      const config = yield* configWith(join(bacnet, "old-ca.pem"))
      yield* TestClock.setTime(at("2027-06-01"))
      const alone = yield* certificateFileFindings(config, path, undefined, "ot-gateway restart")
      // The BACnet/SC ones are the BACnet/SC check's.
      expect(alone.map(({ subject, status, code }) => [subject, status, code])).toEqual([
        ["broker-client", "ok", undefined],
        ["broker-ca", "fail", "certificate-expired"]
      ])
      const running = certificatesAt(yield* readCertificates(config), at("2027-06-01"))
      const same = yield* certificateFileFindings(config, path, { certificates: running }, "ot-gateway restart")
      expect(same).toEqual(alone)
      const before = running.map((each) => (each.use === "bacnet-sc" ? { ...each, validTo: at("2027-06-20") } : each))
      const replaced = yield* certificateFileFindings(config, path, { certificates: before }, "ot-gateway restart")
      expect(replaced.find(({ code }) => code === "certificate-not-in-use")).toMatchObject({
        status: "warn",
        subject: "bacnet-sc",
        message: expect.stringContaining("runs out on 2027-06-20, in 19 days"),
        next: "ot-gateway restart"
      })

      // Under Docker Compose these files outside the folder are not the container's: only what the gateway says counts.
      writeFileSync(join(folder, "compose.yaml"), "")
      expect(yield* certificateFileFindings(config, path, undefined, "ot-gateway restart")).toEqual([])
      const inContainer = { ...certificate, use: "broker-ca", validTo: at("2027-06-20") }
      const compose = yield* certificateFileFindings(
        config,
        path,
        { certificates: [inContainer] },
        "ot-gateway restart"
      )
      expect(compose.map(({ subject, status, code }) => [subject, status, code])).toEqual([
        ["broker-ca", "warn", "certificate-expiring"]
      ])
    }).pipe(Effect.provide(NodeFileSystem.layer))
  )
})
