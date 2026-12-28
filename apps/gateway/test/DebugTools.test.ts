import * as NodeServices from "@effect/platform-node/NodeServices"
import { describe, expect, it } from "@effect/vitest"
import {
  ConfirmedService,
  decodeFrame,
  decodeReadPropertyAck,
  encodeForwardedNpdu,
  encodeFrame,
  encodeIAm,
  encodeReadProperty,
  encodeReadPropertyAck,
  encodeWhoIs,
  UnconfirmedService
} from "@ot-gateway/bacnet"
import { type DatagramRecord, GatewayConfig } from "@ot-gateway/core"
import { Effect, Result, Schema } from "effect"
import * as NetAddress from "effect/net/NetAddress"
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { analyze, analyzeFolder, parseLines } from "../src/DebugAnalyze.ts"
import {
  addNote,
  exportRecording,
  formatExport,
  kindsOf,
  makeAddressMap,
  makeNameReplacer,
  namesOf,
  pickRecording,
  shareHomePaths,
  sharePayload,
  siteNamesOf
} from "../src/DebugExport.ts"
import { apduLayout, frameLayout, toHex } from "../src/DebugFrames.ts"
import { frameLine, pcapHeader, pcapRecord } from "../src/DebugRecording.ts"
import { identifiersOf } from "../src/Report.ts"
import { makeReplayer, replayIndex, requestKey } from "../src/SimulateReplay.ts"

const gateway = NetAddress.inetAddressFromIpStringUnsafe("192.168.1.10", 47_808)
const device = NetAddress.inetAddressFromIpStringUnsafe("192.168.1.20", 47_808)
const object = { objectType: 0, instance: 1 }

const request = (invokeId: number) =>
  encodeFrame({
    _tag: "ConfirmedRequest",
    invokeId,
    service: ConfirmedService.ReadProperty,
    maxApdu: 1476,
    segmentedResponseAccepted: false,
    body: encodeReadProperty({ object, property: 77 })
  })

const answer = (invokeId: number, name: string) =>
  encodeFrame({
    _tag: "ComplexAck",
    invokeId,
    service: ConfirmedService.ReadProperty,
    body: encodeReadPropertyAck({ object, property: 77, values: [{ type: "character-string", value: name }] })
  })

const iAm = encodeFrame(
  {
    _tag: "UnconfirmedRequest",
    service: UnconfirmedService.IAm,
    body: encodeIAm({ device: { objectType: 8, instance: 1001 }, maxApdu: 1476, segmentation: 3, vendorId: 7 })
  },
  { broadcast: true }
)

const record = (direction: "in" | "out", payload: Uint8Array): DatagramRecord => ({
  direction,
  payload,
  peer: device,
  local: gateway
})

const ackName = (payload: Uint8Array) => {
  const frame = decodeFrame(payload)
  if (Result.isFailure(frame) || frame.success?.apdu._tag !== "ComplexAck") return undefined
  const ack = decodeReadPropertyAck(frame.success.apdu.body)
  if (Result.isFailure(ack)) return undefined
  const [value] = ack.success.values
  return value?.type === "character-string" ? value.value : undefined
}

const span = (outcome: string, ms: number, extra: Record<string, unknown> = {}) => ({
  name: "BACnet.request",
  ms,
  outcome: outcome === "ok" ? "ok" : "failed",
  attributes: {
    "bacnet.peer": "192.168.1.20:47808",
    "bacnet.service": "ReadProperty",
    "bacnet.outcome": outcome,
    ...extra
  }
})

const line = (direction: "in" | "out", payload: Uint8Array) => ({
  direction,
  peer: "192.168.1.20:47808",
  hex: toHex(payload)
})

const snapshot = (rss: number, heap: number, p99: number, max: number) => ({
  metrics: [
    { id: "ot_gateway_process_memory_bytes", attributes: { kind: "rss" }, state: { value: rss } },
    { id: "ot_gateway_process_memory_bytes", attributes: { kind: "heap" }, state: { value: heap } },
    { id: "ot_gateway_event_loop_lag_seconds", attributes: { quantile: "p99" }, state: { value: p99 } },
    { id: "ot_gateway_event_loop_lag_seconds", attributes: { quantile: "max" }, state: { value: max } }
  ]
})

const behind = (mac: number) => ({ network: 2001, address: Uint8Array.of(mac) })

const routedAsk = (mac: number) =>
  encodeFrame(
    {
      _tag: "ConfirmedRequest",
      invokeId: 7,
      service: ConfirmedService.ReadProperty,
      maxApdu: 1476,
      segmentedResponseAccepted: false,
      body: encodeReadProperty({ object, property: 77 })
    },
    { destination: behind(mac) }
  )

const routedReply = (mac: number, name: string) =>
  encodeFrame(
    {
      _tag: "ComplexAck",
      invokeId: 7,
      service: ConfirmedService.ReadProperty,
      body: encodeReadPropertyAck({ object, property: 77, values: [{ type: "character-string", value: name }] })
    },
    { source: behind(mac) }
  )

describe("frame layout", () => {
  it("finds the APDU and the invoke ID of a request, and the tags of an answer", () => {
    const bytes = request(7)
    const layout = frameLayout(bytes)
    expect(layout?.npdu).toBe(4)
    const apdu = layout?.apdu === undefined ? undefined : apduLayout(bytes, layout.apdu)
    expect(apdu?.kind).toBe("ConfirmedRequest")
    expect(apdu?.invokeId === undefined ? undefined : bytes[apdu.invokeId]).toBe(7)
  })

  it("finds the origin's address in a Forwarded-NPDU", () => {
    const forwarded = encodeForwardedNpdu({ ip: Uint8Array.of(192, 168, 7, 9), port: 47_808 }, request(1).subarray(4))
    expect(frameLayout(forwarded)?.addresses).toEqual([4])
    expect(frameLayout(forwarded)?.npdu).toBe(10)
  })
})

describe("the shared copy", () => {
  it("blanks a character string in an answer, keeping its length, so the codec still reads it", () => {
    const shared = sharePayload(answer(7, "Boiler room 3"), makeAddressMap())
    expect(shared.strings).toBe(1)
    expect(ackName(shared.payload)).toBe("*************")
    expect(new TextDecoder().decode(shared.payload)).not.toContain("Boiler")
  })

  it("moves each /24 to its own 198.18.x and keeps the last byte, broadcast, masks and loopback", () => {
    const addresses = makeAddressMap()
    expect(addresses.text("192.168.1.20 and 192.168.1.255, 192.168.2.5")).toBe(
      "198.18.0.20 and 198.18.0.255, 198.18.1.5"
    )
    expect(addresses.text("mask 255.255.255.0 on 0.0.0.0 and 127.0.0.1")).toBe(
      "mask 255.255.255.0 on 0.0.0.0 and 127.0.0.1"
    )
    expect(addresses.text("version 1.2.3")).toBe("version 1.2.3")
    const forwarded = encodeForwardedNpdu({ ip: Uint8Array.of(192, 168, 1, 30), port: 47_808 }, iAm.subarray(4))
    expect(Array.from(sharePayload(forwarded, addresses).payload.subarray(4, 8))).toEqual([198, 18, 0, 30])
  })

  it("never maps a /24 onto one of the site's own", () => {
    const addresses = makeAddressMap()
    expect(addresses.text("198.18.0.7 then 10.1.1.1")).toBe("198.18.0.7 then 198.18.1.1")
  })

  it("blanks text under a context tag (Who-Has' object name) and the whole of a segment", () => {
    const whoHas = encodeFrame({
      _tag: "UnconfirmedRequest",
      service: 7,
      body: Uint8Array.of(0x3d, 0x07, 0x00, ...new TextEncoder().encode("Boiler"))
    })
    const shared = sharePayload(whoHas, makeAddressMap())
    expect(shared.strings).toBe(1)
    expect(new TextDecoder().decode(shared.payload)).toContain("******")
    const segment = encodeFrame({
      _tag: "ComplexAck",
      invokeId: 3,
      service: ConfirmedService.ReadProperty,
      segment: { sequenceNumber: 1, moreFollows: false, windowSize: 1 },
      body: new TextEncoder().encode("ler room 3")
    })
    expect(new TextDecoder().decode(sharePayload(segment, makeAddressMap()).payload)).not.toContain("room")
  })

  it("replaces the config's names as whole words only, never inside the gateway's own words", () => {
    const names = namesOf({
      site: "acme-tower",
      devices: [{ id: "ahu-3", name: "Air handler 3", points: [{ id: "device", name: "Supply air temp" }] }]
    })
    expect([...names.values()]).toEqual(["site-1", "device-1", "name-1", "point-1", "name-2"])
    const replace = makeNameReplacer(names)
    expect(replace("v1/acme-tower/b/ahu-3/device: Supply air temp from ahu-3")).toBe(
      "v1/site-1/b/device-1/point-1: name-2 from device-1"
    )
    expect(replace("ot_gateway.device ahu-30 not-ahu-3")).toBe("ot_gateway.device ahu-30 not-ahu-3")
  })

  it("blanks what it cannot read as BACnet, whole, and says so", () => {
    const secret = new TextEncoder().encode("Boiler room 3")
    const blanked = (head: ReadonlyArray<number>) => {
      const shared = sharePayload(Uint8Array.from([...head, ...secret]), makeAddressMap())
      expect(new TextDecoder().decode(shared.payload)).not.toContain("oiler")
      expect(shared.unread).toBe(true)
      expect(shared.payload).toHaveLength(head.length + secret.length)
      expect(Array.from(shared.payload.subarray(0, 2))).toEqual(head.length === 0 ? [0x2a, 0x2a] : head.slice(0, 2))
    }
    blanked([])
    // A secured message (function 0x0c), a vendor's network layer message, a reserved PDU type, a long SimpleAck.
    blanked([0x81, 0x0c, 0, 17])
    blanked([0x81, 0x0a, 0, 20, 0x01, 0x80, 0x90])
    blanked([0x81, 0x0a, 0, 20, 0x01, 0x00, 0xf0])
    blanked([0x81, 0x0a, 0, 22, 0x01, 0x00, 0x20, 7, 15])
    const whole = Uint8Array.from([0x81, 0x0a, 0, 9, 0x01, 0x00, 0x20, 7, 15])
    expect(sharePayload(whole, makeAddressMap())).toEqual({ payload: whole, strings: 0, unread: false })
  })

  it("collects every name a public report replaces, and those of the configs applied later", () => {
    const config = {
      site: "acme-tower",
      building: "north-wing",
      id: "roof-pi",
      topicPrefix: "acme-corp/{site}-{building}/ot",
      mqtt: {
        url: "mqtts://[fd00:12::7]:8883",
        username: "acme-login",
        clientId: "acme-client",
        tls: { serverName: "mqtt.acme.example" }
      },
      status: { hostNames: ["page.acme.lan"] },
      devices: [
        {
          protocol: "modbus-tcp",
          id: "meter",
          host: "plc7.acme.lan",
          equipment: [{ id: "tenant-huber", name: "Tenant Huber" }],
          points: [
            {
              id: "energy",
              name: "Shop energy",
              description: "Meter of shop 12",
              equip: "tenant-huber",
              table: "input",
              address: 1,
              dataType: "int16"
            }
          ]
        }
      ]
    }
    const names = siteNamesOf(config, kindsOf({ site: "later-site", devices: [] })).names
    for (const { value } of identifiersOf(Schema.decodeUnknownSync(GatewayConfig)(config))) {
      expect([...names.keys()]).toContain(value)
    }
    for (const value of ["fd00:12::7", "acme-tower-north-wing", "later-site"]) expect(names.has(value)).toBe(true)
  })

  it("replaces names too short for a sentence in topics and as whole values only", () => {
    const { names, short } = siteNamesOf({
      site: "hq",
      building: "north",
      devices: [{ id: "7", points: [{ id: "t1" }] }]
    })
    expect([...short.keys()]).toEqual(["hq", "7", "t1"])
    const replace = makeNameReplacer(names, short)
    expect(replace("published v1/hq/north/7/t1")).toBe("published v1/site-1/building-1/device-1/point-1")
    expect(replace("7 of 7 points read on 192.168.0.0/7")).toBe("7 of 7 points read on 192.168.0.0/7")
    expect(replace("read 7/t1; retry 7/7, 2/7")).toBe("read device-1/point-1; retry 7/7, 2/7")
    expect(replace("/etc/7/x")).toBe("/etc/7/x")
    expect(replace("7", "device")).toBe("device-1")
    expect(replace("7", "deviceInstance")).toBe("7")
  })

  it.effect("writes a copy with no name, address or BACnet text of the site, and the key beside the recording", () =>
    Effect.gen(function* () {
      const folder = join(mkdtempSync(join(tmpdir(), "debug-export-")), "2026-12-15-062059")
      mkdirSync(folder)
      const config = {
        site: "acme-tower",
        building: "north-wing",
        devices: [{ id: "ahu-3", protocol: "bacnet-ip", address: "192.168.1.20", points: [{ id: "supply-temp" }] }]
      }
      writeFileSync(
        join(folder, "manifest.json"),
        JSON.stringify({
          version: "0.9.0",
          host: { hostname: "field-laptop" },
          configPath: "/Users/someone/site/ot-gateway.json",
          networks: [{ name: "en7", address: "192.168.1.10", netmask: "255.255.255.0" }],
          config
        })
      )
      const at = Date.parse("2026-12-15T06:21:00Z")
      writeFileSync(
        join(folder, "frames.ndjson"),
        [
          record("out", request(7)),
          record("in", answer(7, "Boiler room 3")),
          record(
            "in",
            encodeFrame(
              { _tag: "SimpleAck", invokeId: 9, service: ConfirmedService.WriteProperty },
              { source: { network: 5, address: Uint8Array.of(192, 168, 1, 40, 0, 0) } }
            )
          )
        ]
          .map((each) => `${JSON.stringify(frameLine(each, at))}\n`)
          .join("")
      )
      writeFileSync(
        join(folder, "log.ndjson"),
        `${JSON.stringify({
          t: "2026-12-15T07:21:00.000+01:00",
          level: "WARN",
          message: "device ahu-3 at 192.168.1.20 did not answer; AHU-3 is the air handler",
          annotations: { device: "ahu-3", folder: "/Users/someone/Clients/Big Bank/debug/2026-12-15-062059" }
        })}\n`
      )
      const packets = [pcapHeader(), pcapRecord(record("in", answer(7, "Boiler room 3")), at) ?? new Uint8Array(0)]
      writeFileSync(join(folder, "bacnet.pcap"), Buffer.concat(packets))

      const report = yield* exportRecording(folder)
      expect(report.leftovers).toEqual([])
      expect(report.files.toSorted()).toEqual(["bacnet.pcap", "frames.ndjson", "log.ndjson", "manifest.json"])
      const shared = readdirSync(report.shared).map((file) =>
        readFileSync(join(report.shared, file)).toString("latin1")
      )
      for (const text of shared) {
        for (const original of [
          "acme-tower",
          "north-wing",
          "ahu-3",
          "192.168.1",
          "field-laptop",
          "someone",
          "Clients",
          "Big Bank",
          "Boiler",
          "c0a80128",
          "AHU-3"
        ]) {
          expect(text).not.toContain(original)
        }
      }
      const pcap = readFileSync(join(report.shared, "bacnet.pcap"))
      expect(Array.from(pcap.subarray(24 + 16 + 12, 24 + 16 + 20))).toEqual([198, 18, 0, 20, 198, 18, 0, 10])
      const frames = parseLines(readFileSync(join(report.shared, "frames.ndjson"), "utf8"))
      expect(frames[0]?.["peer"]).toBe("198.18.0.20:47808")
      expect(frames[2]?.["sourceAddress"]).toBe("c61200280000")
      const log = parseLines(readFileSync(join(report.shared, "log.ndjson"), "utf8"))
      expect(log[0]?.["annotations"]).toMatchObject({ folder: "/Users/user/…/debug/2026-12-15-062059" })
      const key = JSON.parse(readFileSync(join(folder, "export-map.json"), "utf8")) as unknown
      expect(key).toMatchObject({ names: { "device-1": "ahu-3", "site-1": "acme-tower" } })
      expect(key).toMatchObject({ addresses: { "198.18.0.20": "192.168.1.20" } })

      const again = yield* exportRecording(folder).pipe(Effect.flip)
      expect(again).toMatchObject({ code: "debug-export-exists" })
    }).pipe(Effect.provide(NodeServices.layer))
  )
})

describe("a copy that still holds a name", () => {
  it.effect("stays as <folder>-shared.not-ready, never under the shared name", () =>
    Effect.gen(function* () {
      const folder = join(mkdtempSync(join(tmpdir(), "debug-export-")), "2026-12-15-062059")
      mkdirSync(folder)
      writeFileSync(
        join(folder, "manifest.json"),
        JSON.stringify({ version: "0.9.0", config: { site: "acme-tower", devices: [{ id: "ahu-3", points: [] }] } })
      )
      // Joined to another word by a hyphen, a name is not replaced (not-ahu-3 may be a name of its own), but it is found.
      writeFileSync(
        join(folder, "log.ndjson"),
        `${JSON.stringify({ level: "WARN", message: "not-ahu-3 timed out" })}\n`
      )

      const report = yield* exportRecording(folder)
      expect(report.leftovers).toEqual(["ahu-3 (log.ndjson)"])
      expect(report.shareAs).toBe(`${folder}-shared`)
      expect(report.shared).toBe(`${folder}-shared.not-ready`)
      expect(readdirSync(dirname(folder)).toSorted()).toEqual([
        "2026-12-15-062059",
        "2026-12-15-062059-shared.not-ready"
      ])
      expect(formatExport(report)).toContain(`rename the folder to ${folder}-shared`)

      const again = yield* exportRecording(folder).pipe(Effect.flip)
      expect(again).toMatchObject({ code: "debug-export-exists" })
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("gets the shared name when nothing is left, and leaves no folder of its own behind", () =>
    Effect.gen(function* () {
      const folder = join(mkdtempSync(join(tmpdir(), "debug-export-")), "2026-12-15-062059")
      mkdirSync(folder)
      writeFileSync(
        join(folder, "manifest.json"),
        JSON.stringify({ version: "0.9.0", config: { site: "acme-tower", devices: [{ id: "ahu-3", points: [] }] } })
      )
      const report = yield* exportRecording(folder)
      expect(report.leftovers).toEqual([])
      expect(report.shared).toBe(`${folder}-shared`)
      expect(readdirSync(dirname(folder)).toSorted()).toEqual(["2026-12-15-062059", "2026-12-15-062059-shared"])

      const output = join(dirname(folder), "for-the-issue")
      const named = yield* exportRecording(folder, `${output}/`)
      expect(named.shared).toBe(output)
      expect(readdirSync(output)).toContain("manifest.json")
    }).pipe(Effect.provide(NodeServices.layer))
  )
})

describe("the shared copy of a gateway made by init on a Pi", () => {
  it.effect(
    "replaces the client id built from the site, and keeps the gateway's own paths under a generic host name",
    () =>
      Effect.gen(function* () {
        const folder = join(mkdtempSync(join(tmpdir(), "debug-export-")), "2026-12-20-112136")
        mkdirSync(folder)
        const config = {
          site: "acme-tower",
          building: "north-wing",
          mqtt: { url: "mqtt://127.0.0.1:1883", clientId: "ot-gateway-acme-tower-north-wing" },
          devices: [{ id: "ahu-3", protocol: "bacnet-ip", points: [{ id: "supply-temp" }] }]
        }
        writeFileSync(
          join(folder, "manifest.json"),
          JSON.stringify({
            version: "0.36.0",
            host: { hostname: "ot-gateway" },
            configPath: "/etc/ot-gateway/ot-gateway.json",
            config
          })
        )
        writeFileSync(
          join(folder, "log.ndjson"),
          `${JSON.stringify({
            t: "2026-12-20T11:21:36.000+01:00",
            level: "INFO",
            message: "connected to MQTT broker as ot-gateway-acme-tower-north-wing",
            annotations: { history: "/var/lib/ot-gateway/ot-gateway-history.sqlite" }
          })}\n`
        )
        const report = yield* exportRecording(folder)
        expect(report.leftovers).toEqual([])
        const log = readFileSync(join(report.shared, "log.ndjson"), "utf8")
        expect(log).not.toContain("acme-tower")
        expect(log).toContain("connected to MQTT broker as client-1")
        expect(log).toContain("/var/lib/ot-gateway/ot-gateway-history.sqlite")
      }).pipe(Effect.provide(NodeServices.layer))
  )
  it("leaves a generic client id alone, as a generic host name", () => {
    const names = namesOf({ site: "acme-tower", mqtt: { clientId: "ot-gateway" } })
    expect([...names.keys()]).toEqual(["acme-tower"])
    expect(makeNameReplacer(names)("/var/lib/ot-gateway: ot-gateway restart")).toBe(
      "/var/lib/ot-gateway: ot-gateway restart"
    )
  })
})

describe("shareHomePaths", () => {
  it("keeps of a path under a home folder its last two parts, and never the first folder", () => {
    expect(shareHomePaths("/home/pi/customers/acme/site/data/history.sqlite")).toBe("/home/user/…/data/history.sqlite")
    expect(shareHomePaths("/Users/anna/acme/ot-gateway.json")).toBe("/Users/user/…/ot-gateway.json")
    expect(shareHomePaths("/Users/anna/acme")).toBe("/Users/user/…")
    expect(shareHomePaths("/Users/anna")).toBe("/Users/user")
    expect(shareHomePaths("/root/acme/site/debug")).toBe("/root/…/site/debug")
    expect(shareHomePaths("~/clients/big-bank/debug/2026-12-15")).toBe("~/…/debug/2026-12-15")
    expect(shareHomePaths("C:\\Users\\anna\\Acme\\site\\data\\buffer.sqlite")).toBe(
      "C:\\Users\\user\\…\\data\\buffer.sqlite"
    )
    expect(shareHomePaths("/var/lib/ot-gateway/history.sqlite")).toBe("/var/lib/ot-gateway/history.sqlite")
    expect(shareHomePaths("about ~5 s, took ~/2 s, a~/b")).toBe("about ~5 s, took ~/2 s, a~/b")
    // A file in the home folder itself stays, and so does a stack frame's file: URL, shortened.
    expect(shareHomePaths("~/ot-gateway.json: no such file")).toBe("~/ot-gateway.json: no such file")
    expect(shareHomePaths("at file://~/code/acme/dist/main.mjs:1:2")).toBe("at file://~/…/dist/main.mjs:1:2")
    expect(shareHomePaths("at file:///home/anna/code/acme/dist/main.mjs:1:2")).toBe(
      "at file:///home/user/…/dist/main.mjs:1:2"
    )
    expect(shareHomePaths("see https://example.com/~/x/y/z")).toBe("see https://example.com/~/x/y/z")
  })

  it("takes the whole value under a key that names a path, spaces and all", () => {
    expect(shareHomePaths("/Users/anna/My Clients/Acme Tower/site/ot-gateway.json", "configPath")).toBe(
      "/Users/user/…/site/ot-gateway.json"
    )
    expect(shareHomePaths("~/Clients/Big Bank/debug/2026-12-15", "folder")).toBe("~/…/debug/2026-12-15")
    // Under any other key it is a sentence: what follows the path stays, and is not taken for its folders.
    expect(
      shareHomePaths(
        "/home/wim/gw/ot-gateway.json does not exist; run ot-gateway init or see docs/setup/start.md",
        "error"
      )
    ).toBe("/home/user/… does not exist; run ot-gateway init or see docs/setup/start.md")
  })

  it("takes a sentence's paths one by one, and what follows a path stays", () => {
    expect(shareHomePaths("/Users/anna/acme/config/ot-gateway.json: devices/0/points/3 has no register")).toBe(
      "/Users/user/…/config/ot-gateway.json: devices/0/points/3 has no register"
    )
    expect(shareHomePaths("no such file (/Users/anna/acme/site/x.json), /home/pi/acme: not found.")).toBe(
      "no such file (/Users/user/…/site/x.json), /home/user/…: not found."
    )
    // In quotes a path runs to the closing quote, spaces and all.
    expect(shareHomePaths("open '/Users/anna/My Clients/Acme Tower/site/ot-gateway.json' failed")).toBe(
      "open '/Users/user/…/site/ot-gateway.json' failed"
    )
    // A bare path cut by a space may go on after it: nothing below its home is kept.
    expect(shareHomePaths("opened /Users/anna/work/Acme Corp/site/x.json")).toBe(
      "opened /Users/user/… Corp/site/x.json"
    )
    expect(shareHomePaths("/home/wim/gw (deleted)")).toBe("/home/user/… (deleted)")
    // Twice is once.
    const once = shareHomePaths("read /home/pi/acme/site/data/x.sqlite, then ~/acme/y")
    expect(once).toBe("read /home/user/…/data/x.sqlite, then ~/…/y")
    expect(shareHomePaths(once)).toBe(once)
  })
})

describe("analyze", () => {
  it("names failing and slow requests, unreadable datagrams and resends, worst first", () => {
    const resend = { t: "2026-12-15T06:21:00.000Z", direction: "out", peer: "p", apdu: "ConfirmedRequest", invokeId: 1 }
    const analysis = analyze({
      folder: "f",
      manifest: { startedAt: "s", endedAt: "e" },
      frames: [
        { ...resend, hex: "aa" },
        { ...resend, t: "2026-12-15T06:21:03.000Z", hex: "aa" },
        { direction: "in", peer: "p", unreadable: "BVLC length 9 but 7 bytes", hex: "810a0009" }
      ],
      log: [],
      spans: [
        span("ok", 20),
        span("timeout", 3000),
        span("error", 30, { "bacnet.error_class": "object", "bacnet.error_code": "unknown-object" })
      ],
      metrics: [],
      notes: [{ t: "07:30", text: "unplugged the router" }]
    })
    expect(analysis.findings.map((finding) => finding.severity)).toEqual(["problem", "problem", "warning"])
    const titles = analysis.findings.map((finding) => finding.title)
    expect(titles).toContain("ReadProperty to 192.168.1.20:47808: 2 of 3 failed")
    // The kind and subject say what a finding is about whatever its wording: the field eval matches on them.
    expect(analysis.findings.map((finding) => [finding.kind, finding.subject])).toEqual(
      expect.arrayContaining([
        ["requests-failed", "192.168.1.20:47808 ReadProperty"],
        ["unreadable-datagrams", ""],
        ["requests-resent", ""]
      ])
    )
    expect(titles).toContain("1 datagrams the gateway could not read")
    expect(titles).toContain("1 requests sent again on the same invoke ID")
    expect(analysis.findings[0]?.severity).toBe("problem")
    // A timeout's 3 s wait is not the device being slow.
    expect(titles.some((title) => title.includes("is slow"))).toBe(false)
    expect(analysis.requests[0]).toMatchObject({ count: 3, slowestMs: 30 })
    expect(analysis.notes).toEqual([{ t: "07:30", text: "unplugged the router" }])
  })

  it("reads memory and lag from their own series, and the next poll on a wrapped invoke ID is not a resend", () => {
    const sent = { direction: "out", peer: "p", apdu: "ConfirmedRequest", invokeId: 1, hex: "aa" }
    const analysis = analyze({
      folder: "f",
      manifest: { endedAt: "e" },
      frames: [
        { ...sent, t: "2026-12-15T06:21:00.000Z" },
        { direction: "in", peer: "p", apdu: "ComplexAck", invokeId: 1, hex: "bb" },
        { ...sent, t: "2026-12-15T06:21:02.000Z" }
      ],
      log: [],
      spans: [],
      metrics: Array.from({ length: 40 }, () => snapshot(100 * 1024 * 1024, 90 * 1024 * 1024, 0.3, 0.3)),
      notes: []
    })
    expect(analysis.findings).toEqual([])
    expect(analysis.counts.resent).toBe(0)
  })

  it.effect("reads a folder, and notes go into the newest recording", () =>
    Effect.gen(function* () {
      const parent = mkdtempSync(join(tmpdir(), "debug-analyze-"))
      for (const name of ["2026-12-14-180000", "2026-12-15-062059", "2026-12-15-062059-2"]) {
        mkdirSync(join(parent, name))
        writeFileSync(join(parent, name, "manifest.json"), `{\n  "startedAt": "${name}"\n}\n`)
      }
      const newest = yield* pickRecording(parent, undefined)
      expect(newest).toBe(join(parent, "2026-12-15-062059-2"))
      const note = yield* addNote(parent, "AHU display shows 21.5")
      expect(note.folder).toBe(newest)
      const analysis = yield* analyzeFolder(newest)
      expect(analysis.startedAt).toBe("2026-12-15-062059-2")
      expect(analysis.notes.map((each) => each.text)).toEqual(["AHU display shows 21.5"])
      const empty = yield* pickRecording(join(parent, "none"), undefined).pipe(Effect.flip)
      expect(empty.code).toBe("debug-recording-missing")
    }).pipe(Effect.provide(NodeServices.layer))
  )
})

describe("replay", () => {
  const index = replayIndex([
    line("out", request(7)),
    line("in", answer(7, "first")),
    line("out", request(8)),
    line("in", answer(8, "second")),
    line("in", iAm)
  ])

  it("answers a request with its recorded answers in turn, on the request's invoke ID", () => {
    const replayer = makeReplayer(index)
    const [one] = replayer.answer(request(42))
    const [two] = replayer.answer(request(43))
    const [three] = replayer.answer(request(44))
    expect([one, two, three].map((reply) => (reply === undefined ? undefined : ackName(reply)))).toEqual([
      "first",
      "second",
      "first"
    ])
    const frame = one === undefined ? undefined : decodeFrame(one)
    expect(frame !== undefined && Result.isSuccess(frame) ? frame.success?.apdu : undefined).toMatchObject({
      _tag: "ComplexAck",
      invokeId: 42
    })
  })

  it("answers Who-Is with the recorded I-Am, and a request it never saw with nothing", () => {
    const replayer = makeReplayer(index)
    const whoIs = encodeFrame({ _tag: "UnconfirmedRequest", service: UnconfirmedService.WhoIs, body: encodeWhoIs({}) })
    expect(replayer.answer(whoIs).map((reply) => toHex(reply.subarray(4)))).toEqual([toHex(iAm.subarray(4))])
    const elsewhere = encodeFrame({
      _tag: "UnconfirmedRequest",
      service: UnconfirmedService.WhoIs,
      body: encodeWhoIs({ range: { low: 4_000_000, high: 4_000_001 } })
    })
    expect(replayer.answer(elsewhere)).toEqual([])
    const other = encodeFrame({
      _tag: "ConfirmedRequest",
      invokeId: 1,
      service: ConfirmedService.ReadProperty,
      maxApdu: 1476,
      segmentedResponseAccepted: false,
      body: encodeReadProperty({ object: { objectType: 0, instance: 2 }, property: 85 })
    })
    expect(replayer.answer(other)).toEqual([])
    expect(replayer.unanswered()).toBe(1)
  })

  it("tells two devices behind one router apart when they had the same invoke ID open", () => {
    const routed = makeReplayer(
      replayIndex([
        line("out", routedAsk(12)),
        line("out", routedAsk(13)),
        line("in", routedReply(13, "B")),
        line("in", routedReply(12, "A"))
      ])
    )
    expect(routed.answer(routedAsk(12)).map(ackName)).toEqual(["A"])
    expect(routed.answer(routedAsk(13)).map(ackName)).toEqual(["B"])
  })

  it("matches a request whatever its invoke ID", () => {
    expect(requestKey(request(1))).toBe(requestKey(request(200)))
  })
})
