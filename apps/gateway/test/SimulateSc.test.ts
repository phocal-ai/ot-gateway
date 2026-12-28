/**
 * `ot-gateway simulate sc`: the hub over real TLS 1.3 on loopback with the demo certificates, the room on it, and a
 * gateway that joins with the files `--certs` writes and finds the room by `discover sc`; what `--certs` refuses to
 * overwrite; and where its paths point from.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { describe, expect, it } from "@effect/vitest"
import { parseConfig } from "@ot-gateway/core"
import { Deferred, Effect, FileSystem } from "effect"
import { TestConsole } from "effect/testing"
import { X509Certificate } from "node:crypto"
import { discoverScFound } from "../src/DiscoverSc.ts"
import { DEMO_CA, DEMO_GATEWAY_CERT, DEMO_HUB_CERT, DEMO_ROOM_CERT } from "../src/ScDemoCertificates.ts"
import {
  configRelative,
  DEMO_FILES,
  ROOM_VMAC,
  SC_INSTANCE,
  scBlock,
  scStartBanner,
  simulateSc,
  writeDemoCertificates
} from "../src/SimulateSc.ts"

/** No networks to list: a test's banner says nothing of the machine it runs on. */
const nowhere = () => ({ lans: [], containerNetwork: false })

describe("the demo certificates", () => {
  it("chain to the demo CA, for both client and server use, for decades", () => {
    const ca = new X509Certificate(DEMO_CA)
    for (const pem of [DEMO_HUB_CERT, DEMO_ROOM_CERT, DEMO_GATEWAY_CERT]) {
      const certificate = new X509Certificate(pem)
      expect(certificate.checkIssued(ca)).toBe(true)
      expect(certificate.verify(ca.publicKey)).toBe(true)
      expect(certificate.keyUsage).toEqual(expect.arrayContaining(["1.3.6.1.5.5.7.3.1", "1.3.6.1.5.5.7.3.2"]))
      // Not a wall-clock comparison: the expiry is a fixed date the script wrote, decades out.
      expect(new Date(certificate.validTo).getUTCFullYear()).toBeGreaterThan(2100)
    }
  })
})

describe("simulate sc", () => {
  it.live("puts the room on its hub, where a gateway with the --certs files finds and reads it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const folder = yield* fs.makeTempDirectoryScoped()
      const listening = yield* Deferred.make<number>()
      yield* simulateSc({ instance: SC_INSTANCE, listen: "127.0.0.1", port: 0 }, nowhere, undefined, (port) =>
        Deferred.succeed(listening, port).pipe(Effect.asVoid)
      ).pipe(Effect.forkScoped)
      const port = yield* Deferred.await(listening).pipe(Effect.timeout("30 seconds"))

      const written = yield* writeDemoCertificates(`${folder}/sc`, false)
      expect(written.map((file) => file.slice(folder.length + 1))).toEqual([
        `sc/${DEMO_FILES.caFile}`,
        `sc/${DEMO_FILES.certFile}`,
        `sc/${DEMO_FILES.keyFile}`
      ])
      // Readable by the gateway's own user under Compose, who did not write it: the demo key protects nothing.
      expect((yield* fs.stat(`${folder}/sc/${DEMO_FILES.keyFile}`)).mode & 0o044).toBe(0o044)
      const config = yield* parseConfig(
        JSON.stringify({
          site: "s",
          building: "b",
          mqtt: { url: "mqtt://localhost:1883" },
          bacnet: { sc: scBlock("127.0.0.1", port, `${folder}/sc`) },
          devices: []
        })
      )
      const { found, drafts } = yield* discoverScFound(config, { wait: 1 })
      expect(found).toEqual([
        {
          id: "demo-room-sc",
          deviceInstance: SC_INSTANCE,
          name: "Demo room SC",
          vmac: ROOM_VMAC,
          points: 5,
          inConfig: false
        }
      ])
      expect(drafts[0]?.points.map((point) => point.id)).toEqual([
        "room-temperature",
        "temperature-setpoint",
        "heating",
        "heating-power",
        "heating-energy"
      ])
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, TestConsole.layer]))
  )

  it.live("listens on IPv6 loopback, and the room joins it there", () =>
    Effect.gen(function* () {
      const listening = yield* Deferred.make<number>()
      yield* simulateSc({ instance: SC_INSTANCE, listen: "::1", port: 0 }, nowhere, undefined, (port) =>
        Deferred.succeed(listening, port).pipe(Effect.asVoid)
      ).pipe(Effect.forkScoped)
      expect(yield* Deferred.await(listening).pipe(Effect.timeout("30 seconds"))).toBeGreaterThan(0)
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, TestConsole.layer]))
  )

  it.live("says the hub's port is taken, and what to do", () =>
    Effect.gen(function* () {
      const listening = yield* Deferred.make<number>()
      yield* simulateSc({ instance: SC_INSTANCE, listen: "127.0.0.1", port: 0 }, nowhere, undefined, (port) =>
        Deferred.succeed(listening, port).pipe(Effect.asVoid)
      ).pipe(Effect.forkScoped)
      const port = yield* Deferred.await(listening).pipe(Effect.timeout("30 seconds"))
      const error = yield* Effect.flip(simulateSc({ instance: SC_INSTANCE, listen: "127.0.0.1", port }, nowhere))
      expect(error.message).toContain(`TCP port ${port} is in use`)
      expect(error.message).toContain(`--port ${port + 1}`)
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, TestConsole.layer]))
  )
})

describe("simulate sc --certs", () => {
  it.effect("leaves a file that is not the demo's alone, unless --force", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const folder = yield* fs.makeTempDirectoryScoped()
      yield* fs.writeFileString(`${folder}/${DEMO_FILES.caFile}`, "a site's own CA")
      const error = yield* Effect.flip(writeDemoCertificates(folder, false))
      expect(error.message).toContain("is not the demo's")
      expect(yield* fs.readFileString(`${folder}/${DEMO_FILES.caFile}`)).toBe("a site's own CA")
      // The demo's own files again are no conflict.
      yield* writeDemoCertificates(folder, true)
      yield* writeDemoCertificates(folder, false)
      expect(yield* fs.readFileString(`${folder}/${DEMO_FILES.caFile}`)).toBe(DEMO_CA)
      // A link at a file's name is replaced, not written through; a folder that is a link is refused.
      yield* fs.writeFileString(`${folder}/mine.txt`, "mine")
      yield* fs.remove(`${folder}/${DEMO_FILES.caFile}`)
      yield* fs.symlink(`${folder}/mine.txt`, `${folder}/${DEMO_FILES.caFile}`)
      yield* writeDemoCertificates(folder, true)
      expect(yield* fs.readFileString(`${folder}/mine.txt`)).toBe("mine")
      yield* fs.symlink(folder, `${folder}/alias`)
      expect((yield* Effect.flip(writeDemoCertificates(`${folder}/alias`, true))).message).toContain("is a link")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it("names the files from the config's folder", () => {
    expect(configRelative("config/sc", "/site", "config")).toBe("sc")
    expect(configRelative("/site/config/sc", "/site", "config")).toBe("sc")
    expect(configRelative("config", "/site", "config")).toBe(".")
    expect(scBlock("10.0.0.5", 47_443, ".").caFile).toBe("ca.pem")
    // A config at the top of the folder: from there.
    expect(configRelative("config/sc", "/site", ".")).toBe("config/sc")
    expect(configRelative("certs", "/site", "config")).toBe("/site/certs")
    expect(configRelative("/elsewhere/sc", "/site", "config")).toBe("/elsewhere/sc")
    expect(scBlock("fe80::1", 47_443, "sc").primaryHubUri).toBe("wss://[fe80::1]:47443")
  })
})

describe("the banner", () => {
  it("says where the hub is and how a gateway joins it", () => {
    const lines = scStartBanner(
      { instance: SC_INSTANCE, listen: "0.0.0.0", port: 47_443 },
      { lans: [{ name: "eth0", address: "192.168.1.20" }], containerNetwork: false }
    )
    expect(lines[0]).toBe("Simulated BACnet/SC hub on wss://0.0.0.0:47443 (TLS 1.3, the demo CA's certificates only)")
    expect(lines).toContain(`Simulated device ${SC_INSTANCE} "Demo room SC" on it at VMAC ${ROOM_VMAC}, 5 objects:`)
    expect(lines.join("\n")).toContain('"primaryHubUri": "wss://192.168.1.20:47443"')
    expect(lines).toContain("  npx ot-gateway discover sc")
  })

  it("in a container with a network of its own, names no container address", () => {
    const lines = scStartBanner(
      { instance: SC_INSTANCE, listen: "0.0.0.0", port: 47_443 },
      { lans: [{ name: "eth0", address: "172.17.0.2" }], containerNetwork: true }
    ).join("\n")
    expect(lines).not.toContain("172.17.0.2")
    expect(lines).toContain("docker run -p 47443:47443")
    expect(lines).toContain('"primaryHubUri": "wss://<this machine\'s address>:47443"')
  })
})
