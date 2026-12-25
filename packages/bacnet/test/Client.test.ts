/**
 * The BACnet/IP client over real UDP on loopback, against simulated devices
 * and against hand-written peers that drop, delay or misdirect answers;
 * discovery with several devices on one broadcast, on an in-memory network.
 */
import * as NodeDatagramSocket from "@effect/platform-node/NodeDatagramSocket"
import { describe, expect, it } from "@effect/vitest"
import {
  DebugMode,
  debugRequests,
  driverRequests,
  makeMemoryNetwork,
  type MemoryNetwork,
  monotonicMillis,
  withMetricAttributes
} from "@ot-gateway/core"
import { Effect, Exit, Fiber, Metric, Option, Queue, Result, Schedule, Tracer } from "effect"
import { TestClock } from "effect/testing"
import * as NetAddress from "effect/net/NetAddress"
import type * as DatagramSocket from "effect/socket/DatagramSocket"

import {
  type Apdu,
  type BacnetClientOptions,
  checkReadPropertyMultipleAck,
  type CovNotification,
  decodeFrame,
  type DeviceAddress,
  type DiscoveredDevice,
  encodeIAm,
  encodeFrame,
  ErrorCode,
  makeBacnetClient,
  makeDiscoveryCollector,
  makeSimulatedDevice,
  ConfirmedService,
  MAX_CONFLICTS,
  MAX_DEVICES,
  type NetworkAddress,
  ObjectType,
  PropertyId,
  requestOutcome,
  serveSimulatedDevice,
  serviceLabel,
  setPresentValue,
  UnconfirmedService,
  formatLinkAddress
} from "../src/index.ts"

const loopback = { address: "127.0.0.1", port: 0 }

const makeDevice = (instance = 1001, maxApdu?: number) =>
  makeSimulatedDevice({
    instance,
    name: `device-${instance}`,
    vendorId: 260,
    ...(maxApdu === undefined ? {} : { maxApdu }),
    objects: [
      { objectType: "analog-input", instance: 1, name: "supply-temp", presentValue: { type: "real", value: 18.5 } },
      { objectType: "binary-output", instance: 2, name: "fan", presentValue: { type: "enumerated", value: 1 } }
    ]
  })

const supplyTemp = { objectType: ObjectType["analog-input"], instance: 1 }
const fan = { objectType: ObjectType["binary-output"], instance: 2 }
const presentValue = PropertyId["present-value"]

/** A simulated device on a free loopback port. */
const startDevice = Effect.fnUntraced(function* (device = makeDevice()) {
  const socket = yield* NodeDatagramSocket.make({ bind: loopback })
  const address = yield* serveSimulatedDevice(socket, device)
  return { device, target: { address } }
})

/**
 * A client on a free loopback port; "broadcast" goes to `broadcastAddress`.
 * The 1 s timeout is for requests that get an answer; tests that expect a
 * timeout pass a short one.
 */
const startClient = Effect.fnUntraced(function* (
  broadcastAddress: NetAddress.InetAddress,
  options: Partial<BacnetClientOptions> = {}
) {
  const socket = yield* NodeDatagramSocket.make({ bind: loopback })
  return yield* makeBacnetClient(socket, { broadcastAddress, requestTimeout: "1 second", retries: 1, ...options })
})

const short = { requestTimeout: "150 millis" } as const

/** What a peer sends back for one request: an answer, maybe from another socket, maybe after some other datagrams. */
interface PeerResponse {
  readonly apdu: Apdu
  readonly via?: "other-socket"
  readonly before?: ReadonlyArray<Uint8Array>
}

/**
 * A peer that decodes each request and lets `respond` decide what to send
 * back, and from which socket. Returns its address, the invoke IDs of the
 * confirmed requests and every APDU it received.
 */
const startPeer = Effect.fnUntraced(function* (respond: (request: Apdu, count: number) => PeerResponse | undefined) {
  const socket = yield* NodeDatagramSocket.make({ bind: loopback })
  const reader = yield* socket.reader
  const writer = yield* socket.writer
  const other = yield* NodeDatagramSocket.make({ bind: loopback })
  yield* other.reader
  const otherWriter = yield* other.writer
  const invokeIds: Array<number> = []
  const seen: Array<Apdu> = []
  const handle = (datagram: DatagramSocket.Datagram) => {
    const frame = decodeFrame(datagram.payload)
    if (Result.isFailure(frame) || frame.success === undefined) return Effect.void
    seen.push(frame.success.apdu)
    if (frame.success.apdu._tag !== "ConfirmedRequest") return Effect.void
    invokeIds.push(frame.success.apdu.invokeId)
    const response = respond(frame.success.apdu, invokeIds.length)
    if (response === undefined) return Effect.void
    const payload = encodeFrame(response.apdu)
    return Effect.forEach(response.before ?? [], (junk) => writer.write({ payload: junk, address: datagram })).pipe(
      Effect.andThen(
        response.via === "other-socket"
          ? otherWriter.write({ payload, address: datagram.address })
          : writer.write({ payload, address: datagram })
      )
    )
  }
  yield* Effect.forever(Effect.flatMap(reader.pull, (datagrams) => Effect.forEach(datagrams, handle))).pipe(
    Effect.forkScoped
  )
  return { target: { address: reader.address }, invokeIds, seen }
})

const invokeIdOf = (request: Apdu) => (request._tag === "ConfirmedRequest" ? request.invokeId : 0)

/** A ReadProperty answer carrying `value` as present value. */
const presentValueAck = (request: Apdu, value: number): Apdu => ({
  _tag: "ComplexAck",
  invokeId: invokeIdOf(request),
  service: 12,
  // AI:1 present-value = real `value`
  body: Uint8Array.of(
    0x0c,
    0,
    0,
    0,
    1,
    0x19,
    0x55,
    0x3e,
    0x44,
    ...new Uint8Array(Float32Array.of(value).buffer).toReversed(),
    0x3f
  )
})

/** A ReadProperty answer carrying `value` as present value at array index `index`. */
const indexedAck = (request: Apdu, value: number, index: number): Apdu => ({
  _tag: "ComplexAck",
  invokeId: invokeIdOf(request),
  service: 12,
  // AI:1 present-value[index] = real `value`
  body: Uint8Array.of(
    0x0c,
    0,
    0,
    0,
    1,
    0x19,
    0x55,
    0x29,
    index,
    0x3e,
    0x44,
    ...new Uint8Array(Float32Array.of(value).buffer).toReversed(),
    0x3f
  )
})

/** Requests counted under `device`; each test uses its own, so the counts do not add up across tests. */
const countOf = (device: string, outcome: string) =>
  Metric.value(Metric.withAttributes(driverRequests, { device, outcome })).pipe(Effect.map((state) => state.count))

/** Wait up to 1 s for `condition`, for effects that happen after the call under test returned. */
const eventually = (condition: () => boolean) =>
  Effect.sync(condition).pipe(
    Effect.repeat({ until: (met) => met, schedule: Schedule.spaced("10 millis") }),
    Effect.timeout("1 second")
  )

/** An I-Am frame for instance 7 with `objectType` in place of the device type. */
const iAm = (objectType: number) =>
  encodeFrame({
    _tag: "UnconfirmedRequest",
    service: UnconfirmedService.IAm,
    body: encodeIAm({ device: { objectType, instance: 7 }, maxApdu: 480, segmentation: 3, vendorId: 1 })
  })

describe("BACnet/IP client", () => {
  it.live("reads properties from a simulated device", () =>
    Effect.gen(function* () {
      const { device, target } = yield* startDevice()
      const client = yield* startClient(target.address)
      expect(yield* client.readProperty(target, { object: supplyTemp, property: presentValue })).toEqual([
        { type: "real", value: 18.5 }
      ])
      setPresentValue(device, { objectType: "analog-input", instance: 1 }, { type: "real", value: 21 })
      const results = yield* client.readPropertyMultiple(target, [
        { object: supplyTemp, properties: [{ property: presentValue }] },
        { object: fan, properties: [{ property: presentValue }, { property: PropertyId["object-name"] }] }
      ])
      expect(results.flatMap((result) => result.results)).toEqual([
        { property: presentValue, _tag: "Value", values: [{ type: "real", value: 21 }] },
        { property: presentValue, _tag: "Value", values: [{ type: "enumerated", value: 1 }] },
        { property: PropertyId["object-name"], _tag: "Value", values: [{ type: "character-string", value: "fan" }] }
      ])
    })
  )

  it.live("keeps concurrent requests apart by invoke ID", () =>
    Effect.gen(function* () {
      const { target } = yield* startDevice()
      const client = yield* startClient(target.address)
      const reads = Array.from({ length: 40 }, (_, index) =>
        index % 2 === 0
          ? client.readProperty(target, { object: supplyTemp, property: presentValue })
          : client.readProperty(target, { object: fan, property: PropertyId["object-name"] })
      )
      const values = yield* Effect.all(reads, { concurrency: "unbounded" })
      values.forEach((value, index) =>
        expect(value).toEqual(
          index % 2 === 0 ? [{ type: "real", value: 18.5 }] : [{ type: "character-string", value: "fan" }]
        )
      )
    })
  )

  it.live("fails with the device's error class and code, and counts it", () =>
    Effect.gen(function* () {
      const { target } = yield* startDevice()
      const client = yield* startClient(target.address)
      const exit = yield* client
        .readProperty(target, { object: supplyTemp, property: PropertyId["cov-increment"] })
        .pipe(withMetricAttributes({ device: "bacnet-error" }), Effect.exit)
      expect(exit).toEqual(
        Exit.fail(
          expect.objectContaining({
            _tag: "BacnetDeviceError",
            kind: "error",
            code: ErrorCode["unknown-property"],
            message: "property: unknown-property"
          })
        )
      )
      expect(yield* countOf("bacnet-error", "exception")).toBe(1)
    })
  )

  it.live("reports an abort when the answer would need segmentation", () =>
    Effect.gen(function* () {
      const { target } = yield* startDevice(makeDevice(1001, 128))
      const client = yield* startClient(target.address)
      const error = yield* client
        .readPropertyMultiple(target, [
          { object: { objectType: ObjectType.device, instance: 1001 }, properties: [{ property: PropertyId.all }] }
        ])
        .pipe(Effect.flip)
      expect(error).toMatchObject({
        _tag: "BacnetDeviceError",
        kind: "abort",
        message: "aborted: SegmentationNotSupported"
      })
    })
  )

  it.live("discovers a device with Who-Is and locates one by instance", () =>
    Effect.gen(function* () {
      const { target } = yield* startDevice()
      const client = yield* startClient(target.address, short)
      const found = yield* client.discover()
      expect(found).toHaveLength(1)
      expect(found[0]).toMatchObject({ instance: 1001, maxApdu: 1476, segmentation: 3, vendorId: 260 })
      expect(found[0] === undefined ? "" : formatLinkAddress(found[0].address)).toBe(formatLinkAddress(target.address))
      expect(yield* client.discover({ range: { low: 2000, high: 3000 } })).toEqual([])
      expect(yield* client.locate(1001)).toMatchObject({ instance: 1001 })
      expect(yield* client.locate(1002).pipe(Effect.flip)).toMatchObject({
        _tag: "BacnetTimeout",
        message: "device 1002 did not answer Who-Is within 150 ms"
      })
    })
  )

  it.live("sends the same Who-Is to each broadcast address given instead of its own, one entry per device", () =>
    Effect.gen(function* () {
      const first = yield* startDevice(makeDevice(1001))
      const second = yield* startDevice(makeDevice(1002))
      // The client's own broadcast address: a peer that must not be asked when others are given.
      const own = yield* startPeer(() => undefined)
      const client = yield* startClient(own.target.address, short)
      const found = yield* client.discover({
        broadcastAddresses: [first.target.address, second.target.address, first.target.address]
      })
      expect(found.map((device) => device.instance).toSorted((a, b) => a - b)).toEqual([1001, 1002])
      expect(found.every((device) => device.conflicts.length === 0)).toBe(true)
      expect(own.seen).toEqual([])
    })
  )

  it.live("locates a device at a given address only by an I-Am from that address", () =>
    Effect.gen(function* () {
      const { target } = yield* startDevice()
      const silent = yield* startPeer(() => undefined)
      const client = yield* startClient(target.address, { ...short, retries: 0 })
      // While the client waits for 1001 at the silent address, the real 1001 answers a broadcast from elsewhere.
      const [located] = yield* Effect.all(
        [client.locate(1001, { target: silent.target }).pipe(Effect.flip), client.discover()],
        { concurrency: "unbounded" }
      )
      expect(located).toMatchObject({ _tag: "BacnetTimeout" })
    })
  )

  it.live("resends a request that got no answer, with the same invoke ID", () =>
    Effect.gen(function* () {
      const peer = yield* startPeer((request, count) =>
        count === 1 ? undefined : { apdu: presentValueAck(request, 19.5) }
      )
      const client = yield* startClient(peer.target.address, short)
      const values = yield* client
        .readProperty(peer.target, { object: supplyTemp, property: presentValue })
        .pipe(withMetricAttributes({ device: "bacnet-resend" }))
      expect(values).toEqual([{ type: "real", value: 19.5 }])
      expect(peer.invokeIds).toHaveLength(2)
      expect(new Set(peer.invokeIds).size).toBe(1)
      // A request counts once, by how it ended.
      expect(yield* countOf("bacnet-resend", "timeout")).toBe(0)
      expect(yield* countOf("bacnet-resend", "ok")).toBe(1)
    })
  )

  it.live("gives up after the retries", () =>
    Effect.gen(function* () {
      const peer = yield* startPeer(() => undefined)
      const client = yield* startClient(peer.target.address, { ...short, retries: 2 })
      const error = yield* client
        .readProperty(peer.target, { object: supplyTemp, property: presentValue })
        .pipe(withMetricAttributes({ device: "bacnet-give-up" }), Effect.flip)
      expect(error).toMatchObject({ _tag: "BacnetTimeout" })
      expect(peer.invokeIds).toHaveLength(3)
      expect(yield* countOf("bacnet-give-up", "timeout")).toBe(1)
    })
  )

  it.live("ignores an answer that comes from another address", () =>
    Effect.gen(function* () {
      const peer = yield* startPeer((request) => ({ apdu: presentValueAck(request, 1), via: "other-socket" }))
      const client = yield* startClient(peer.target.address, { ...short, retries: 0 })
      const error = yield* client
        .readProperty(peer.target, { object: supplyTemp, property: presentValue })
        .pipe(Effect.flip)
      expect(error).toMatchObject({ _tag: "BacnetTimeout" })
    })
  )

  it.live("treats a segmented answer as one that did not fit, since it asked for none", () =>
    Effect.gen(function* () {
      const peer = yield* startPeer((request) => ({
        apdu: {
          _tag: "ComplexAck",
          invokeId: invokeIdOf(request),
          service: 12,
          segment: { sequenceNumber: 0, moreFollows: true, windowSize: 1 },
          body: new Uint8Array(0)
        }
      }))
      const client = yield* startClient(peer.target.address)
      const error = yield* client
        .readProperty(peer.target, { object: supplyTemp, property: presentValue })
        .pipe(Effect.flip)
      expect(error).toMatchObject({ _tag: "BacnetDeviceError", kind: "abort", code: 4 })
      // The device waits for a SegmentAck; the client ends the transaction instead.
      yield* eventually(() => peer.seen.some((apdu) => apdu._tag === "Abort"))
      expect(peer.seen.find((apdu) => apdu._tag === "Abort")).toMatchObject({
        invokeId: peer.invokeIds[0],
        fromServer: false,
        reason: 4
      })
    })
  )

  it.live("drops datagrams it cannot use and still takes the answer after them", () =>
    Effect.gen(function* () {
      const peer = yield* startPeer((request) => ({
        apdu: presentValueAck(request, 3.5),
        before: [
          Uint8Array.of(0x81, 0x0a, 0x00, 0x05, 0xff),
          iAm(ObjectType["analog-input"]),
          iAm(ObjectType.device).subarray(0, 9),
          // An Abort from a client, and an answer from a device behind a router: neither is for this request.
          encodeFrame({ _tag: "Abort", invokeId: invokeIdOf(request), reason: 0, fromServer: false }),
          encodeFrame(presentValueAck(request, 99), { source: { network: 5, address: Uint8Array.of(9) } })
        ]
      }))
      const client = yield* startClient(peer.target.address, { retries: 0 })
      const read = client.readProperty(peer.target, { object: supplyTemp, property: presentValue })
      expect(yield* read).toEqual([{ type: "real", value: 3.5 }])
      expect(yield* read).toEqual([{ type: "real", value: 3.5 }])
    })
  )

  it.live("reaches a device behind a router by its network address, and only takes its answer", () =>
    Effect.gen(function* () {
      const { target } = yield* startDevice()
      const routed = { address: target.address, network: { network: 5, address: Uint8Array.of(7) } }
      const client = yield* startClient(target.address)
      expect(yield* client.readProperty(routed, { object: supplyTemp, property: presentValue })).toEqual([
        { type: "real", value: 18.5 }
      ])
      // This peer answers as the router itself, without the device's network address.
      const peer = yield* startPeer((request) => ({ apdu: presentValueAck(request, 1) }))
      const strict = yield* startClient(peer.target.address, { ...short, retries: 0 })
      const error = yield* strict
        .readProperty({ ...routed, address: peer.target.address }, { object: supplyTemp, property: presentValue })
        .pipe(Effect.flip)
      expect(error).toMatchObject({ _tag: "BacnetTimeout" })
    })
  )

  // A late or repeated answer to an earlier request on the same invoke ID is not taken for this one's.
  it.live("refuses at once an answer about another object than was asked", () =>
    Effect.gen(function* () {
      const peer = yield* startPeer((request) => ({ apdu: presentValueAck(request, 1) }))
      const client = yield* startClient(peer.target.address, short)
      const error = yield* client.readProperty(peer.target, { object: fan, property: presentValue }).pipe(Effect.flip)
      expect(error).toMatchObject({
        _tag: "BacnetCodecError",
        message: "answer is for another object or property than was asked"
      })
      expect(peer.invokeIds).toHaveLength(1)
    })
  )

  it.live("refuses at once an answer about the object and property asked with another array index", () =>
    Effect.gen(function* () {
      const peer = yield* startPeer((request) => ({ apdu: presentValueAck(request, 1) }))
      const client = yield* startClient(peer.target.address, short)
      const error = yield* client
        .readProperty(peer.target, { object: supplyTemp, property: presentValue, arrayIndex: 1 })
        .pipe(Effect.flip)
      expect(error).toMatchObject({
        _tag: "BacnetCodecError",
        message: "answer is for another object or property than was asked"
      })
      expect(peer.invokeIds).toHaveLength(1)
    })
  )

  it.live("refuses at once an answer for another service on the request's invoke ID", () =>
    Effect.gen(function* () {
      const peer = yield* startPeer((request) => ({
        apdu: { _tag: "SimpleAck", invokeId: invokeIdOf(request), service: 15 }
      }))
      const client = yield* startClient(peer.target.address, short)
      const error = yield* client
        .readProperty(peer.target, { object: supplyTemp, property: presentValue })
        .pipe(Effect.flip)
      expect(error).toMatchObject({ _tag: "BacnetCodecError", message: "answer is for service 15, not 12" })
      expect(peer.invokeIds).toHaveLength(1)
    })
  )

  it.live("rests the invoke ID of a request it gave up on before using it again", () =>
    Effect.gen(function* () {
      const peer = yield* startPeer((request, count) =>
        count === 1 ? undefined : { apdu: presentValueAck(request, 1) }
      )
      // 255 requests at once on a loaded CI runner need more than the usual short timeout;
      // the ID still rests for 10 s, far longer than the test.
      const client = yield* startClient(peer.target.address, { requestTimeout: "1 second", retries: 0 })
      const read = client.readProperty(peer.target, { object: supplyTemp, property: presentValue })
      expect(yield* read.pipe(Effect.flip)).toMatchObject({ _tag: "BacnetTimeout" })
      // Use up every other ID once, so the next request comes round to the first one again. Only the IDs the peer
      // sees matter here: one of these that times out on a loaded runner has still taken its ID, so its outcome is
      // ignored rather than failing the test.
      yield* Effect.all(
        Array.from({ length: 255 }, () => Effect.ignore(read)),
        { concurrency: "unbounded" }
      )
      yield* read
      expect(peer.invokeIds[0]).toBe(0)
      expect(peer.invokeIds.at(-1)).not.toBe(0)
    })
  )

  it.live("broadcasts Who-Is to every BACnet network", () =>
    Effect.gen(function* () {
      const listener = yield* NodeDatagramSocket.make({ bind: loopback })
      const reader = yield* listener.reader
      const client = yield* startClient(reader.address, { requestTimeout: "20 millis" })
      yield* client.discover()
      const [datagram] = yield* reader.pull
      const frame = decodeFrame(datagram?.payload ?? new Uint8Array(0))
      expect(frame).toMatchObject(
        Result.succeed({
          apdu: { _tag: "UnconfirmedRequest", service: UnconfirmedService.WhoIs },
          destination: { network: 0xffff, address: new Uint8Array(0) }
        })
      )
    })
  )
})

/** A property result with no values, for checking answers against requests. */
const emptyValue = (property: number) => ({ property, _tag: "Value" as const, values: [] })

describe("COV subscriptions", () => {
  it.live("gets a notification on subscribing and on every change, until cancelled", () =>
    Effect.gen(function* () {
      const { device, target } = yield* startDevice()
      const client = yield* startClient(target.address)
      const processId = yield* client.newProcessId
      const received = yield* Queue.unbounded<CovNotification>()
      yield* client.onCovNotification(processId, (notification) => {
        Queue.offerUnsafe(received, notification)
      })
      yield* client.subscribeCov(target, { processId, object: supplyTemp, confirmed: false, lifetime: 60 })
      const first = yield* Queue.take(received).pipe(Effect.timeout("1 second"))
      expect(first).toMatchObject({
        processId,
        initiatingDevice: { objectType: ObjectType.device, instance: 1001 },
        object: supplyTemp,
        values: [{ property: presentValue, values: [{ type: "real", value: 18.5 }] }, { property: 111 }]
      })
      expect(first.timeRemaining).toBeGreaterThan(55)
      setPresentValue(device, { objectType: "analog-input", instance: 1 }, { type: "real", value: 19 })
      expect(yield* Queue.take(received).pipe(Effect.timeout("1 second"))).toMatchObject({
        values: [{ property: presentValue, values: [{ type: "real", value: 19 }] }, { property: 111 }]
      })
      yield* client.subscribeCov(target, { processId, object: supplyTemp })
      setPresentValue(device, { objectType: "analog-input", instance: 1 }, { type: "real", value: 20 })
      expect(yield* Queue.take(received).pipe(Effect.timeout("200 millis"), Effect.option)).toEqual(
        expect.objectContaining({ _tag: "None" })
      )
    })
  )

  it.live("hands out distinct process identifiers and refuses objects without a present value", () =>
    Effect.gen(function* () {
      const { target } = yield* startDevice()
      const client = yield* startClient(target.address)
      const ids = yield* Effect.all([client.newProcessId, client.newProcessId])
      expect(new Set(ids).size).toBe(2)
      const error = yield* client
        .subscribeCov(target, {
          processId: 1,
          object: { objectType: ObjectType.device, instance: 1001 },
          confirmed: false,
          lifetime: 60
        })
        .pipe(Effect.flip)
      expect(error).toMatchObject({
        _tag: "BacnetDeviceError",
        kind: "error",
        message: "object: optional-functionality-not-supported"
      })
    })
  )
})

describe("ReadPropertyMultiple answers", () => {
  const asked = [{ object: supplyTemp, properties: [{ property: presentValue }] }]

  it("accepts the objects and properties that were asked for, expanded or by wildcard", () => {
    const answer = [{ object: supplyTemp, results: [emptyValue(presentValue)] }]
    expect(checkReadPropertyMultipleAck(asked, answer)).toEqual(Result.succeed(answer))
    const all = [{ object: supplyTemp, properties: [{ property: PropertyId.all }] }]
    const expanded = [
      { object: supplyTemp, results: [emptyValue(presentValue), emptyValue(PropertyId["object-name"])] }
    ]
    expect(Result.isSuccess(checkReadPropertyMultipleAck(all, expanded))).toBe(true)
    const wildcard = [
      { object: { objectType: ObjectType.device, instance: 4_194_303 }, properties: [{ property: 75 }] }
    ]
    const device = [{ object: { objectType: ObjectType.device, instance: 1001 }, results: [emptyValue(75)] }]
    expect(Result.isSuccess(checkReadPropertyMultipleAck(wildcard, device))).toBe(true)
  })

  it("refuses other objects, other properties or a different count", () => {
    const failures = [
      [],
      [{ object: fan, results: [emptyValue(presentValue)] }],
      [{ object: supplyTemp, results: [emptyValue(PropertyId["object-name"])] }],
      [{ object: supplyTemp, results: [emptyValue(presentValue), emptyValue(presentValue)] }]
    ].map((answer) => checkReadPropertyMultipleAck(asked, answer))
    expect(failures.every(Result.isFailure)).toBe(true)
  })
})

const at = (ip: string) => NetAddress.inetAddressFromIpStringUnsafe(ip, 47_808)

/** An I-Am for `instance`, from a device behind a router when `source` is given. */
const iAmFrame = (instance: number, source?: NetworkAddress) =>
  encodeFrame(
    {
      _tag: "UnconfirmedRequest",
      service: UnconfirmedService.IAm,
      body: encodeIAm({
        device: { objectType: ObjectType.device, instance },
        maxApdu: 480,
        segmentation: 3,
        vendorId: 1
      })
    },
    source === undefined ? {} : { source }
  )

const routed = (network: number, mac: number): NetworkAddress => ({ network, address: new Uint8Array([mac]) })

/** Sent after the test's frames: once the client has located it, it has read every frame before it. */
const SENTINEL = 4_000_000

/**
 * Discover from 10.0.0.1 on `network`, under the test clock, while a peer at
 * 10.0.2.9 (a device, or a router for the devices behind it) sends the
 * client `frames`. The window closes only after the client has read them.
 */
const discoverHearing = Effect.fnUntraced(function* (network: MemoryNetwork, frames: ReadonlyArray<Uint8Array>) {
  const peer = yield* network.host("10.0.2.9").udp({ address: "10.0.2.9", port: 47_808 })
  yield* peer.reader
  const peerWriter = yield* peer.writer
  const socket = yield* network.host("10.0.0.1").udp({ address: "10.0.0.1", port: 47_808 })
  const client = yield* makeBacnetClient(socket, {
    broadcastAddress: at("255.255.255.255"),
    requestTimeout: "1 second"
  })
  const discovering = yield* client.discover({ within: "1 second" }).pipe(Effect.forkChild)
  const located = yield* client.locate(SENTINEL, { target: { address: at("10.0.2.9") } }).pipe(Effect.forkChild)
  yield* TestClock.adjust("10 millis")
  yield* Effect.forEach([...frames, iAmFrame(SENTINEL)], (payload) =>
    peerWriter.write({ payload, address: at("10.0.0.1") })
  )
  yield* Fiber.join(located)
  yield* TestClock.adjust("1 second")
  const found = yield* Fiber.join(discovering)
  return found.filter((device) => device.instance !== SENTINEL)
})

const sourceOf = (source: DeviceAddress) => ({ at: formatLinkAddress(source.address), network: source.network })

describe("locate by broadcast", () => {
  const locating = Effect.fnUntraced(function* (hosts: ReadonlyArray<readonly [ip: string, atMs: number]>) {
    const network = makeMemoryNetwork()
    const socket = yield* network.host("10.0.0.1").udp({ address: "10.0.0.1", port: 47_808 })
    const client = yield* makeBacnetClient(socket, {
      broadcastAddress: at("255.255.255.255"),
      requestTimeout: "1 second"
    })
    const located = yield* client.locate(1001).pipe(Effect.forkChild)
    let now = 0
    for (const [ip, atMs] of hosts) {
      yield* TestClock.adjust(`${atMs - now} millis`)
      now = atMs
      const peer = yield* network.host(ip).udp({ address: ip, port: 47_808 })
      yield* peer.reader
      yield* (yield* peer.writer).write({ payload: iAmFrame(1001), address: at("10.0.0.1") })
    }
    // In steps, so the client reads what arrived before the window it opens is over.
    for (let i = 0; i < 9; i++) yield* TestClock.adjust("100 millis")
    const { address, conflicts } = yield* Fiber.join(located)
    return [address, ...conflicts.map((other) => other.address)].map(formatLinkAddress)
  })

  it.effect("names every host that answers for the instance, not only the first", () =>
    Effect.gen(function* () {
      expect(yield* locating([["10.0.2.9", 10]])).toEqual(["10.0.2.9:47808"])
      expect(
        yield* locating([
          ["10.0.2.9", 10],
          ["10.0.2.66", 200]
        ])
      ).toEqual(["10.0.2.9:47808", "10.0.2.66:47808"])
    }).pipe(Effect.scoped)
  )
})

describe("discover when a datagram is lost", () => {
  it.effect("asks a second time halfway, and lists a device that answers both once", () =>
    Effect.gen(function* () {
      const network = makeMemoryNetwork()
      const peer = yield* network.host("10.0.2.9").udp({ address: "10.0.2.9", port: 47_808 })
      const reader = yield* peer.reader
      const writer = yield* peer.writer
      const asked: Array<number> = []
      yield* reader.pull.pipe(
        Effect.flatMap((datagrams) =>
          Effect.forEach(datagrams, () =>
            Effect.gen(function* () {
              asked.push(yield* monotonicMillis)
              // 6000 hears both, 6001 the second only.
              for (const instance of asked.length === 1 ? [6000] : [6000, 6001]) {
                yield* writer.write({ payload: iAmFrame(instance), address: at("10.0.0.1") })
              }
            })
          )
        ),
        Effect.forever,
        Effect.forkScoped
      )
      const socket = yield* network.host("10.0.0.1").udp({ address: "10.0.0.1", port: 47_808 })
      const client = yield* makeBacnetClient(socket, { broadcastAddress: at("10.0.2.9") })
      const started = yield* monotonicMillis
      const discovering = yield* client.discover({ within: "3 seconds" }).pipe(Effect.forkChild)
      yield* TestClock.adjust("3 seconds")
      expect((yield* Fiber.join(discovering)).map((device) => device.instance)).toEqual([6000, 6001])
      expect(asked.map((when) => when - started)).toEqual([0, 1500])
    }).pipe(Effect.scoped)
  )
})

describe("discover when the second Who-Is cannot be sent", () => {
  it.effect("still lists the devices that answered the first", () =>
    Effect.gen(function* () {
      const network = makeMemoryNetwork()
      const peer = yield* network.host("10.0.2.9").udp({ address: "10.0.2.9", port: 47_808 })
      yield* peer.reader
      const opened = yield* network.host("10.0.0.1").udp({ address: "10.0.0.1", port: 47_808 })
      let writes = 0
      // The port is lost after the first Who-Is: a write waits for it and never completes.
      const socket: DatagramSocket.DatagramSocket = {
        ...opened,
        writer: Effect.map(opened.writer, (writer) => ({
          ...writer,
          write: (datagram) =>
            Effect.suspend(() => {
              writes++
              return writes === 1 ? writer.write(datagram) : Effect.never
            })
        }))
      }
      const client = yield* makeBacnetClient(socket, {
        broadcastAddress: at("10.0.2.9"),
        requestTimeout: "1 second"
      })
      const discovering = yield* client.discover({ within: "2 seconds" }).pipe(Effect.forkChild)
      yield* TestClock.adjust("500 millis")
      yield* (yield* peer.writer).write({ payload: iAmFrame(6000), address: at("10.0.0.1") })
      yield* TestClock.adjust("5 seconds")
      expect((yield* Fiber.join(discovering)).map((device) => device.instance)).toEqual([6000])
      expect(writes).toBe(2)
    }).pipe(Effect.scoped)
  )
})

describe("discover with a quiet period", () => {
  /** Discover under the test clock while a peer sends one I-Am at each of `at` (milliseconds after Who-Is). */
  const discoverWithLate = Effect.fnUntraced(function* (times: ReadonlyArray<number>) {
    const network = makeMemoryNetwork()
    const peer = yield* network.host("10.0.2.9").udp({ address: "10.0.2.9", port: 47_808 })
    yield* peer.reader
    const peerWriter = yield* peer.writer
    const socket = yield* network.host("10.0.0.1").udp({ address: "10.0.0.1", port: 47_808 })
    const client = yield* makeBacnetClient(socket, {
      broadcastAddress: at("255.255.255.255"),
      requestTimeout: "1 second"
    })
    const discovering = yield* client
      .discover({ within: "1 second", quiet: "500 millis", atMost: "3 seconds" })
      .pipe(Effect.forkChild)
    let now = 0
    for (const [index, when] of times.entries()) {
      yield* TestClock.adjust(`${when - now} millis`)
      now = when
      yield* peerWriter.write({ payload: iAmFrame(6000 + index), address: at("10.0.0.1") })
      yield* Effect.yieldNow
    }
    yield* TestClock.adjust("5 seconds")
    return (yield* Fiber.join(discovering)).map((device) => device.instance)
  })

  it.effect("keeps listening while new devices answer, and stops after a quiet period", () =>
    Effect.gen(function* () {
      // 1.3 s and 1.7 s are after `within` but each within 500 ms of the one before: both found.
      expect(yield* discoverWithLate([900, 1300, 1700])).toEqual([6000, 6001, 6002])
      // 2.5 s comes after 1.5 s without a new device: discovery had stopped.
      expect(yield* discoverWithLate([900, 2500])).toEqual([6000])
    }).pipe(Effect.scoped)
  )

  it.effect("stops at atMost however long answers keep coming", () =>
    Effect.gen(function* () {
      const found = yield* discoverWithLate([400, 800, 1200, 1600, 2000, 2400, 2800, 3200, 3600])
      expect(found).toEqual([6000, 6001, 6002, 6003, 6004, 6005, 6006])
    }).pipe(Effect.scoped)
  )
})

describe("invoke IDs under the test clock", () => {
  /**
   * A client at 10.0.0.1, a simulated device at 10.0.2.1 and a peer at 10.0.2.9 on an in-memory network. The peer
   * records each confirmed request's invoke ID and answers it with a present value of 1 after the milliseconds
   * `answerAfter(count)` gives, or never for undefined.
   */
  const setUp = Effect.fnUntraced(function* (
    answerAfter: (count: number) => number | undefined,
    retries: number,
    respond: (request: Apdu, count: number) => ReadonlyArray<Apdu> = (request) => [presentValueAck(request, 1)]
  ) {
    const network = makeMemoryNetwork()
    const peerSocket = yield* network.host("10.0.2.9").udp({ address: "10.0.2.9", port: 47_808 })
    const reader = yield* peerSocket.reader
    const writer = yield* peerSocket.writer
    const invokeIds: Array<number> = []
    const handle = (datagram: DatagramSocket.Datagram) => {
      const frame = decodeFrame(datagram.payload)
      if (Result.isFailure(frame) || frame.success?.apdu._tag !== "ConfirmedRequest") return Effect.void
      invokeIds.push(frame.success.apdu.invokeId)
      const after = answerAfter(invokeIds.length)
      if (after === undefined) return Effect.void
      const answers = respond(frame.success.apdu, invokeIds.length)
      return Effect.sleep(after).pipe(
        Effect.andThen(
          Effect.forEach(answers, (apdu) => writer.write({ payload: encodeFrame(apdu), address: datagram.address }), {
            discard: true
          })
        )
      )
    }
    yield* Effect.forever(Effect.flatMap(reader.pull, (datagrams) => Effect.forEach(datagrams, handle))).pipe(
      Effect.forkScoped
    )
    const deviceSocket = yield* network.host("10.0.2.1").udp({ address: "10.0.2.1", port: 47_808 })
    const device = { address: yield* serveSimulatedDevice(deviceSocket, makeDevice()) }
    const socket = yield* network.host("10.0.0.1").udp({ address: "10.0.0.1", port: 47_808 })
    const client = yield* makeBacnetClient(socket, {
      broadcastAddress: at("255.255.255.255"),
      requestTimeout: "1 second",
      retries
    })
    const readPeer = client.readProperty({ address: at("10.0.2.9") }, { object: supplyTemp, property: presentValue })
    const readDevice = client.readProperty(device, { object: supplyTemp, property: presentValue })
    /** `count` requests to the peer side by side, run while the clock moves on by `seconds`. */
    const readPeerMany = (count: number, seconds: number) =>
      Effect.gen(function* () {
        const fiber = yield* Effect.all(
          Array.from({ length: count }, () => Effect.ignore(readPeer)),
          { concurrency: "unbounded" }
        ).pipe(Effect.forkChild)
        yield* TestClock.adjust(`${seconds} seconds`)
        yield* Fiber.join(fiber)
      })
    return { client, invokeIds, readPeer, readDevice, readPeerMany }
  })

  // The answer to one attempt can still be on its way when the other attempt's answer ended the request.
  it.effect("rests the invoke ID of a request it sent twice, also when an answer came", () =>
    Effect.gen(function* () {
      const { invokeIds, readPeer, readPeerMany } = yield* setUp((count) => (count > 1 ? 0 : undefined), 1)
      const first = yield* Effect.forkChild(readPeer)
      yield* TestClock.adjust("1 second")
      expect(yield* Fiber.join(first)).toEqual([{ type: "real", value: 1 }])
      expect(invokeIds).toEqual([0, 0])
      // Every other ID once, so the next request comes round to the first one again.
      yield* readPeerMany(255, 0)
      yield* readPeer
      expect(invokeIds.at(-1)).not.toBe(0)
    }).pipe(Effect.scoped)
  )

  // An ID taken out of its rest early could get the late answer of the request it rests for.
  it.effect("waits for a resting invoke ID rather than taking one early, and times out when none comes", () =>
    Effect.gen(function* () {
      const { invokeIds, readPeer, readPeerMany } = yield* setUp(() => undefined, 0)
      // Every ID gets a request without an answer, so every ID rests for 10 s, longer than the next one's deadline.
      yield* readPeerMany(256, 1)
      expect(invokeIds).toHaveLength(256)
      const reading = yield* Effect.forkChild(Effect.flip(readPeer))
      yield* TestClock.adjust("1 second")
      const error = yield* Fiber.join(reading)
      expect(error).toMatchObject({ _tag: "BacnetTimeout" })
      expect(error.message).toMatch(/^too many BACnet requests in flight/)
      expect(invokeIds).toHaveLength(256)
    }).pipe(Effect.scoped)
  )

  it.effect("sends a request once an invoke ID comes out of its rest, within the request's deadline", () =>
    Effect.gen(function* () {
      // Ten retries of 1 s: a deadline of 11 s, longer than the 10 s rest. Only what comes after the first 256
      // requests' 11 attempts each is answered.
      const { invokeIds, readPeer, readPeerMany } = yield* setUp((count) => (count > 256 * 11 ? 0 : undefined), 10)
      yield* readPeerMany(256, 11)
      // Every ID now rests until 21 s.
      const reading = yield* Effect.forkChild(readPeer)
      yield* TestClock.adjust("9 seconds")
      expect(reading.pollUnsafe()).toBeUndefined()
      yield* TestClock.adjust("1 second")
      expect(yield* Fiber.join(reading)).toEqual([{ type: "real", value: 1 }])
      expect(invokeIds.at(-1)).toBe(0)
    }).pipe(Effect.scoped)
  )

  it.effect("wakes a request waiting for an invoke ID as soon as an answered request frees one", () =>
    Effect.gen(function* () {
      // The first 255 requests get no answer and rest; the 256th is answered after 0.5 s, which frees its ID at once
      // for the 257th request to the same device, answered at once.
      const { invokeIds, readPeer, readPeerMany } = yield* setUp(
        (count) => (count === 256 ? 500 : count > 256 ? 0 : undefined),
        0
      )
      yield* readPeerMany(255, 1)
      const last = yield* Effect.forkChild(readPeer)
      yield* Effect.yieldNow
      const reading = yield* Effect.forkChild(readPeer)
      yield* TestClock.adjust("400 millis")
      expect(reading.pollUnsafe()).toBeUndefined()
      yield* TestClock.adjust("100 millis")
      expect(yield* Fiber.join(last)).toEqual([{ type: "real", value: 1 }])
      expect(yield* Fiber.join(reading)).toEqual([{ type: "real", value: 1 }])
      expect(invokeIds.at(-1)).toBe(invokeIds[255])
    }).pipe(Effect.scoped)
  )

  // test/tla/invoke-id IdsReturned: an interrupted request gives its ID back like one that timed out.
  it.effect("leaves no invoke ID taken by a request that was interrupted", () =>
    Effect.gen(function* () {
      // A deadline of 11 s, longer than the 10 s rest. Only what comes after the first 256 requests is answered.
      const { invokeIds, readPeer } = yield* setUp((count) => (count > 256 ? 0 : undefined), 10)
      // Every ID of the device gets a request that is sent, not answered, and interrupted half a second in.
      const requests = yield* Effect.all(
        Array.from({ length: 256 }, () => Effect.ignore(readPeer)),
        { concurrency: "unbounded" }
      ).pipe(Effect.forkChild)
      yield* TestClock.adjust("500 millis")
      expect(invokeIds).toHaveLength(256)
      yield* Fiber.interrupt(requests)
      // Each ID rests, since its request was sent and not answered, and then serves the next request. An ID left
      // pending would never come back.
      const reading = yield* Effect.forkChild(readPeer)
      yield* TestClock.adjust("9 seconds")
      expect(reading.pollUnsafe()).toBeUndefined()
      yield* TestClock.adjust("1 second")
      // Asked before the join: with an ID left pending the request would still wait here, for its deadline.
      expect(reading.pollUnsafe()).toBeDefined()
      expect(yield* Fiber.join(reading)).toEqual([{ type: "real", value: 1 }])
      expect(invokeIds).toHaveLength(257)
    }).pipe(Effect.scoped)
  )

  // The ID's previous request was answered on its only attempt, so the ID did not rest; the network repeats that answer.
  it.effect("drops a repeated answer to the invoke ID's previous request, and takes its own after it", () =>
    Effect.gen(function* () {
      const { client, invokeIds, readPeerMany } = yield* setUp(
        () => 0,
        0,
        (request, count) =>
          count <= 256 ? [presentValueAck(request, 1)] : [presentValueAck(request, 1), indexedAck(request, 2, 1)]
      )
      yield* readPeerMany(256, 0)
      const read = yield* client.readProperty(
        { address: at("10.0.2.9") },
        { object: supplyTemp, property: presentValue, arrayIndex: 1 }
      )
      expect(invokeIds.at(-1)).toBe(0)
      expect(read).toEqual([{ type: "real", value: 2 }])
    }).pipe(Effect.scoped)
  )

  it.effect("goes round a device's invoke IDs, also after it forgot the device", () =>
    Effect.gen(function* () {
      const { invokeIds, readPeer } = yield* setUp(() => 0, 0)
      yield* readPeer
      yield* readPeer
      // Answered on their only attempt, so neither ID rests; the next one is taken all the same.
      expect(invokeIds).toEqual([0, 1])
      // A whole rest without requests: the device is forgotten, and starts again where the IDs had got to, not at 0.
      yield* TestClock.adjust("21 seconds")
      yield* readPeer
      yield* readPeer
      expect(invokeIds).toEqual([0, 1, 2, 3])
    }).pipe(Effect.scoped)
  )

  it.effect("gives each device its own invoke IDs and permits, so one device's busy IDs do not hold up another", () =>
    Effect.gen(function* () {
      const { invokeIds, readPeer, readDevice, readPeerMany } = yield* setUp(() => undefined, 0)
      yield* readPeerMany(256, 1)
      expect(invokeIds).toHaveLength(256)
      // Every ID of the peer rests for 10 s, and 300 more requests to it wait, each holding one of its permits.
      yield* Effect.forkChild(
        Effect.all(
          Array.from({ length: 300 }, () => Effect.ignore(readPeer)),
          { concurrency: "unbounded" }
        )
      )
      yield* Effect.yieldNow
      // The device gets an answer at once.
      expect(yield* readDevice).toEqual([{ type: "real", value: 18.5 }])
      expect(invokeIds).toHaveLength(256)
    }).pipe(Effect.scoped)
  )
})

describe("discover on an in-memory network", () => {
  it.effect("keeps every other address that answered for an instance, and an answer resent from one only once", () =>
    Effect.gen(function* () {
      const network = makeMemoryNetwork()
      const serve = (ip: string, instance: number) =>
        Effect.flatMap(network.host(ip).udp({ address: ip, port: 47_808 }), (socket) =>
          serveSimulatedDevice(socket, makeDevice(instance))
        )
      yield* serve("10.0.2.1", 2001)
      yield* serve("10.0.2.2", 2001)
      yield* serve("10.0.2.3", 3001)
      // 4001 says I-Am twice from one address, as a device does when it hears Who-Is twice.
      const found = yield* discoverHearing(network, [iAmFrame(4001), iAmFrame(4001)])

      const byInstance = new Map(found.map((device) => [device.instance, device]))
      expect([...byInstance.keys()].toSorted((left, right) => left - right)).toEqual([2001, 3001, 4001])
      const claimed = byInstance.get(2001)
      const sources = claimed === undefined ? [] : [claimed, ...claimed.conflicts]
      expect(sources.map((source) => formatLinkAddress(source.address)).toSorted()).toEqual([
        "10.0.2.1:47808",
        "10.0.2.2:47808"
      ])
      expect(byInstance.get(3001)?.conflicts).toEqual([])
      expect(byInstance.get(4001)?.conflicts).toEqual([])
    }).pipe(Effect.scoped)
  )

  it.effect("tells sources behind one router apart by network and address there", () =>
    Effect.gen(function* () {
      const found = yield* discoverHearing(makeMemoryNetwork(), [
        iAmFrame(5001, routed(5, 7)),
        iAmFrame(5001, routed(5, 7)),
        iAmFrame(5001, routed(5, 8)),
        iAmFrame(5001, routed(6, 7)),
        iAmFrame(5001)
      ])
      expect(found).toHaveLength(1)
      const [device] = found
      expect(device === undefined ? undefined : sourceOf(device)).toEqual({
        at: "10.0.2.9:47808",
        network: routed(5, 7)
      })
      expect(device?.conflicts.map(sourceOf)).toEqual([
        { at: "10.0.2.9:47808", network: routed(5, 8) },
        { at: "10.0.2.9:47808", network: routed(6, 7) },
        { at: "10.0.2.9:47808", network: undefined }
      ])
    }).pipe(Effect.scoped)
  )
})

/** An I-Am as the client hands it to the collector: from 10.0.2.9, or from behind it as a router. */
const answer = (instance: number, mac?: number): DiscoveredDevice => ({
  instance,
  address: at("10.0.2.9"),
  ...(mac === undefined ? {} : { network: routed(5, mac) }),
  maxApdu: 480,
  segmentation: 3,
  vendorId: 1
})

describe("makeDiscoveryCollector", () => {
  it("keeps the first instances up to its device limit, and other sources up to its conflict limit", () => {
    const collector = makeDiscoveryCollector({ maxDevices: 4, maxConflicts: 2 })
    for (const mac of [1, 2, 3, 4]) collector.add(answer(6001, mac))
    for (const instance of [7001, 7002, 7003, 7004, 7005]) collector.add(answer(instance))
    // An instance already kept still collects sources once the device limit is reached.
    collector.add(answer(7001, 9))
    const devices = collector.devices()
    expect(devices.map((device) => device.instance)).toEqual([6001, 7001, 7002, 7003])
    expect(devices[0]?.network).toEqual(routed(5, 1))
    expect(devices[0]?.conflicts.map((source) => source.network)).toEqual([routed(5, 2), routed(5, 3)])
    expect(devices[1]?.conflicts.map((source) => source.network)).toEqual([routed(5, 9)])
  })

  it("defaults to MAX_DEVICES instances and MAX_CONFLICTS other sources", () => {
    expect([MAX_DEVICES, MAX_CONFLICTS]).toEqual([4_096, 16])
    const collector = makeDiscoveryCollector()
    for (let mac = 0; mac < MAX_CONFLICTS + 3; mac++) collector.add(answer(6001, mac))
    for (let instance = 0; instance < MAX_DEVICES + 3; instance++) collector.add(answer(10_000 + instance))
    const devices = collector.devices()
    expect(devices).toHaveLength(MAX_DEVICES)
    expect(devices[0]?.conflicts).toHaveLength(MAX_CONFLICTS)
  })
})

/** A tracer that keeps every span it opens. */
const keepingTracer = () => {
  const spans: Array<Tracer.NativeSpan> = []
  const tracer = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options)
      spans.push(span)
      return span
    }
  })
  return { spans, tracer } as const
}

/** The name of a span's parent, `undefined` for a root span. */
const parentName = (span: Tracer.NativeSpan | undefined) =>
  span === undefined
    ? undefined
    : Option.getOrUndefined(Option.map(span.parent, (parent) => (parent._tag === "Span" ? parent.name : "")))

/** How many read_property requests debug mode counted for the test device with `outcome`. */
const counted = (outcome: string) =>
  Metric.value(Metric.withAttributes(debugRequests, { device: "debug-mode", service: "read_property", outcome })).pipe(
    Effect.map((state) => state.count)
  )

const debugOn = { until: Number.MAX_SAFE_INTEGER, readOnly: true } as const

describe("debug mode", () => {
  it.live("opens a span per request with what came back, and counts it by service and outcome", () =>
    Effect.gen(function* () {
      const { target } = yield* startDevice()
      const client = yield* startClient(target.address)
      const { spans, tracer } = keepingTracer()
      const debugging = <A, E>(effect: Effect.Effect<A, E>) =>
        effect.pipe(
          withMetricAttributes({ device: "debug-mode" }),
          Effect.withTracer(tracer),
          Effect.provideService(DebugMode, debugOn)
        )
      yield* debugging(client.readProperty(target, { object: supplyTemp, property: presentValue }))
      yield* debugging(
        client.readProperty(target, { object: supplyTemp, property: PropertyId["cov-increment"] }).pipe(Effect.flip)
      )
      const requests = spans.filter((span) => span.name === "BACnet.request")
      expect(requests.map((span) => span.attributes.get("bacnet.outcome"))).toEqual(["ok", "error"])
      expect(requests[1]?.attributes.get("bacnet.service")).toBe("read_property")
      expect(requests[1]?.attributes.get("bacnet.error_code")).toBe("unknown-property")
      expect(requests[1]?.attributes.get("bacnet.peer")).toBe(formatLinkAddress(target.address))
      expect([yield* counted("ok"), yield* counted("error")]).toEqual([1, 1])
    })
  )

  it.live("puts a request under a poll cycle in its trace, and one under a long-lived span in a trace of its own", () =>
    Effect.gen(function* () {
      const { target } = yield* startDevice()
      const client = yield* startClient(target.address)
      const { spans, tracer } = keepingTracer()
      const read = client.readProperty(target, { object: supplyTemp, property: presentValue })
      const external = Tracer.externalSpan({ traceId: "0af7651916cd43dd8448eb211c80319c", spanId: "b7ad6b7169203331" })
      yield* Effect.all([
        read.pipe(Effect.withSpan("Device.pollCycle"), Effect.withSpan("runGateway")),
        read.pipe(Effect.withSpan("Command"), Effect.withSpan("runGateway")),
        read.pipe(Effect.withSpan("runGateway")),
        read.pipe(Effect.withParentSpan(external))
      ]).pipe(Effect.withTracer(tracer), Effect.provideService(DebugMode, debugOn))
      const requests = spans.filter((span) => span.name === "BACnet.request")
      expect(requests.map(parentName)).toEqual(["Device.pollCycle", "Command", undefined, undefined])
    })
  )

  it.live("records a request cut off before its answer as interrupted", () =>
    Effect.gen(function* () {
      const { target } = yield* startDevice()
      const silent = { address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 9) } as const
      const client = yield* startClient(target.address)
      const { spans, tracer } = keepingTracer()
      const fiber = yield* client
        .readProperty(silent, { object: supplyTemp, property: presentValue })
        .pipe(Effect.withTracer(tracer), Effect.provideService(DebugMode, debugOn), Effect.forkChild)
      yield* Effect.sleep("50 millis")
      yield* Fiber.interrupt(fiber)
      const requests = spans.filter((span) => span.name === "BACnet.request")
      expect(requests.map((span) => span.attributes.get("bacnet.outcome"))).toEqual(["interrupted"])
    })
  )

  it.live("opens no span and counts nothing outside debug mode", () =>
    Effect.gen(function* () {
      const { target } = yield* startDevice()
      const client = yield* startClient(target.address)
      const { spans, tracer } = keepingTracer()
      yield* client
        .readProperty(target, { object: supplyTemp, property: presentValue })
        .pipe(withMetricAttributes({ device: "debug-off" }), Effect.withTracer(tracer))
      expect(spans.filter((span) => span.name === "BACnet.request")).toEqual([])
      const state = yield* Metric.value(
        Metric.withAttributes(debugRequests, { device: "debug-off", service: "read_property", outcome: "ok" })
      )
      expect(state.count).toBe(0)
    })
  )

  it("names services and outcomes as the metrics carry them", () => {
    expect(serviceLabel(ConfirmedService.ReadPropertyMultiple)).toBe("read_property_multiple")
    expect(serviceLabel(ConfirmedService.SubscribeCov)).toBe("subscribe_cov")
    expect(serviceLabel(99)).toBe("99")
    expect(requestOutcome(undefined).outcome).toBe("ok")
  })
})

describe("BACnet/IP client while the socket takes no writes", () => {
  it.effect("ends each blocked attempt as a timeout and resends, as a silent device", () =>
    Effect.gen(function* () {
      const opened = yield* NodeDatagramSocket.make({ bind: loopback })
      let writes = 0
      // The socket being reopened: a write waits and never completes.
      const socket: DatagramSocket.DatagramSocket = {
        ...opened,
        writer: Effect.map(opened.writer, (writer) => ({
          ...writer,
          write: () =>
            Effect.suspend(() => {
              writes++
              return Effect.never
            })
        }))
      }
      const here = NetAddress.inetAddressUnsafe(NetAddress.ipv4FromBytesUnsafe(Uint8Array.of(10, 0, 0, 9)), 47808)
      const client = yield* makeBacnetClient(socket, {
        broadcastAddress: here,
        requestTimeout: "3 seconds",
        retries: 2
      })
      const reading = yield* client
        .readProperty({ address: here }, { object: supplyTemp, property: presentValue })
        .pipe(Effect.flip, Effect.forkChild)
      for (let i = 0; i < 10; i++) yield* TestClock.adjust("1 second")
      const error = yield* Fiber.join(reading)
      expect({ tag: error._tag, writes }).toEqual({ tag: "BacnetTimeout", writes: 3 })
    }).pipe(Effect.scoped)
  )
})
