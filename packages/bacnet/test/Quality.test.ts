/**
 * What goes out with a BACnet value: its object's status flags as quality, a multi-state point's state by name, and
 * a character string as text. Over real UDP on loopback, against simulated devices; the change-of-value side with a
 * scripted client.
 */
import * as NodeDatagramSocket from "@effect/platform-node/NodeDatagramSocket"
import { describe, expect, it } from "@effect/vitest"
import type { BacnetDevice, BacnetPoint, Reading } from "@ot-gateway/core"
import { Effect, Result, Stream } from "effect"
import * as NetAddress from "effect/net/NetAddress"
import { TestClock } from "effect/testing"
import {
  type Apdu,
  answer,
  type BacnetClient,
  ConfirmedService,
  decodeFrame,
  decodeReadPropertyMultiple,
  encodeErrorBody,
  encodeFrame,
  ErrorClass,
  ErrorCode,
  makeBacnetClient,
  makeBacnetDriverFromClient,
  makeSimulatedDevice,
  ObjectType,
  PropertyId,
  qualityOf,
  type SimulatedDevice,
  type SimulatedObjectConfig,
  setPresentValue,
  setStatusFlags,
  stateTextsOf
} from "../src/index.ts"
import {
  captureLogs,
  deviceConfig as scriptedConfig,
  points as scriptedPoints,
  scriptedClient
} from "./chaos/scripted.ts"

const loopback = { address: "127.0.0.1", port: 0 }

const point = (id: string, objectType: string, instance: number, property?: string): BacnetPoint => ({
  id,
  name: id,
  writable: false,
  priority: 8,
  objectType,
  instance,
  property: property ?? "present-value"
})

const supplyTemp = point("supply-temp", "analog-input", 1)
const fan = point("fan", "binary-output", 2)
const mode = point("mode", "multi-state-value", 3)
const message = point("message", "characterstring-value", 4)

const objects: ReadonlyArray<SimulatedObjectConfig> = [
  { objectType: "analog-input", instance: 1, name: "supply-temp", presentValue: { type: "real", value: 21.5 } },
  { objectType: "binary-output", instance: 2, name: "fan", presentValue: { type: "enumerated", value: 1 } },
  {
    objectType: "multi-state-value",
    instance: 3,
    name: "mode",
    presentValue: { type: "unsigned", value: 2 },
    stateText: ["Off", "Auto", "Heating", "Cooling"]
  },
  {
    objectType: "characterstring-value",
    instance: 4,
    name: "message",
    presentValue: { type: "character-string", value: "Filter due" }
  }
]

/** Serves `simulated` on a free port, each request counted by service, answered through `respond` when given. */
const setUp = Effect.fnUntraced(function* (
  points: ReadonlyArray<BacnetPoint>,
  simulated: SimulatedDevice,
  respond: (device: SimulatedDevice, request: Apdu) => Apdu | undefined = answer
) {
  const requests = new Map<number, number>()
  const serverSocket = yield* NodeDatagramSocket.make({ bind: loopback })
  const reader = yield* serverSocket.reader
  const writer = yield* serverSocket.writer
  yield* Effect.forever(
    Effect.flatMap(reader.pull, (datagrams) =>
      Effect.forEach(datagrams, (datagram) => {
        const frame = decodeFrame(datagram.payload)
        if (Result.isFailure(frame) || frame.success === undefined) return Effect.void
        const request = frame.success.apdu
        if (request._tag === "ConfirmedRequest") requests.set(request.service, (requests.get(request.service) ?? 0) + 1)
        const response = respond(simulated, request)
        return response === undefined
          ? Effect.void
          : writer.write({ payload: encodeFrame(response), address: datagram })
      })
    )
  ).pipe(Effect.forkScoped)
  const clientSocket = yield* NodeDatagramSocket.make({ bind: loopback })
  const client = yield* makeBacnetClient(clientSocket, {
    broadcastAddress: reader.address,
    requestTimeout: "1 second",
    retries: 1
  })
  const config: BacnetDevice = {
    protocol: "bacnet-ip",
    id: "ventilation-2",
    deviceInstance: 2001,
    cov: false,
    pollIntervalMs: 1000,
    address: NetAddress.formatInet(reader.address),
    points
  }
  return { client, config, requests, count: (service: number) => requests.get(service) ?? 0 }
})

/** The readings that say something is off about their value. */
const qualities = (readings: ReadonlyArray<Reading>) => readings.filter((reading) => reading.quality !== undefined)

const byPoint = (readings: ReadonlyArray<Reading>) =>
  Object.fromEntries(readings.map(({ pointId, timestamp: _timestamp, ...rest }) => [pointId, rest]))

const flags = (...value: ReadonlyArray<boolean>) => qualityOf([{ type: "bit-string", value }])

describe("status flags and state names", () => {
  it("reads quality from the four status flags, in alarm left out", () => {
    // BACnetStatusFlags (clause 21): in-alarm, fault, overridden, out-of-service.
    expect(flags(false, false, false, false)).toEqual([])
    expect(flags(true, false, false, false)).toEqual([])
    expect(flags(false, true, false, false)).toEqual(["fault"])
    expect(flags(false, false, true, false)).toEqual(["overridden"])
    expect(flags(false, false, false, true)).toEqual(["out-of-service"])
    expect(flags(true, true, true, true)).toEqual(["fault", "overridden", "out-of-service"])
    // Anything else says nothing about the value.
    expect(flags(true, true)).toBeUndefined()
    expect(qualityOf([{ type: "unsigned", value: 4 }])).toBeUndefined()
    expect(qualityOf([])).toBeUndefined()
  })

  it("reads state names from an array of character strings only", () => {
    expect(
      stateTextsOf([
        { type: "character-string", value: "Off" },
        { type: "character-string", value: "On" }
      ])
    ).toEqual(["Off", "On"])
    expect(stateTextsOf([])).toEqual([])
    expect(stateTextsOf([{ type: "character-string", value: "Off" }, { type: "null" }])).toBeUndefined()
  })
})

describe("BACnet values with their quality and text", () => {
  it.live("reads a faulty, overridden or out-of-service object's value with its flags, in one request", () =>
    Effect.gen(function* () {
      const simulated = makeSimulatedDevice({ instance: 2001, name: "plant", objects })
      const { client, config, count } = yield* setUp([supplyTemp, fan], simulated)
      const driver = yield* makeBacnetDriverFromClient(config, client)
      // Nothing off: no quality at all, so a message stays as it was before there was one.
      expect(byPoint(yield* driver.readAll)).toEqual({ "supply-temp": { value: 21.5 }, fan: { value: true } })
      setStatusFlags(simulated, { objectType: "analog-input", instance: 1 }, { fault: true, inAlarm: true })
      setStatusFlags(simulated, { objectType: "binary-output", instance: 2 }, { overridden: true, outOfService: true })
      expect(byPoint(yield* driver.readAll)).toEqual({
        "supply-temp": { value: 21.5, quality: ["fault"] },
        fan: { value: true, quality: ["overridden", "out-of-service"] }
      })
      // In alarm alone is not about the value's quality.
      setStatusFlags(simulated, { objectType: "analog-input", instance: 1 }, { inAlarm: true })
      setStatusFlags(simulated, { objectType: "binary-output", instance: 2 }, {})
      expect(byPoint(yield* driver.readAll)).toEqual({ "supply-temp": { value: 21.5 }, fan: { value: true } })
      // The flags came with the values: one ReadPropertyMultiple per cycle, and no request of their own.
      expect(count(ConfirmedService.ReadPropertyMultiple)).toBe(3)
      // Only the question which device is at the address.
      expect(count(ConfirmedService.ReadProperty)).toBe(1)
    })
  )

  it.live("reads an object without status flags without quality, and the objects beside it with theirs", () =>
    Effect.gen(function* () {
      const simulated = makeSimulatedDevice({
        instance: 2001,
        name: "plant",
        objects: [
          {
            ...objects[0],
            objectType: "analog-input",
            instance: 1,
            name: "a",
            presentValue: { type: "real", value: 1 }
          },
          {
            objectType: "analog-value",
            instance: 9,
            name: "bare",
            presentValue: { type: "real", value: 2 },
            withoutStatusFlags: true
          }
        ]
      })
      const bare = point("bare", "analog-value", 9)
      const asked: Array<number> = []
      const { client, config } = yield* setUp([supplyTemp, bare], simulated, (device, request) => {
        if (request._tag === "ConfirmedRequest" && request.service === ConfirmedService.ReadPropertyMultiple) {
          const decoded = decodeReadPropertyMultiple(request.body)
          if (Result.isSuccess(decoded)) {
            asked.push(
              decoded.success
                .flatMap((specification) => specification.properties)
                .filter((reference) => reference.property === PropertyId["status-flags"]).length
            )
          }
        }
        return answer(device, request)
      })
      setStatusFlags(simulated, { objectType: "analog-input", instance: 1 }, { fault: true })
      const driver = yield* makeBacnetDriverFromClient(config, client)
      const expected = { "supply-temp": { value: 1, quality: ["fault"] }, bare: { value: 2 } }
      expect(byPoint(yield* driver.readAll)).toEqual(expected)
      expect(byPoint(yield* driver.readAll)).toEqual(expected)
      // Asked for both objects' flags once; the one that answered "unknown property" is not asked again.
      expect(asked).toEqual([2, 1])
    })
  )

  it.live("keeps reading in batches a device that refuses a request because of the status flags in it", () =>
    Effect.gen(function* () {
      const simulated = makeSimulatedDevice({ instance: 2001, name: "plant", objects })
      setStatusFlags(simulated, { objectType: "analog-input", instance: 1 }, { fault: true })
      const { layer, count: logged } = captureLogs()
      // Like a device that answers an unknown property with an error for the whole request.
      const { client, config, count } = yield* setUp([supplyTemp, fan], simulated, (device, request) => {
        if (request._tag === "ConfirmedRequest" && request.service === ConfirmedService.ReadPropertyMultiple) {
          const decoded = decodeReadPropertyMultiple(request.body)
          const withFlags =
            Result.isSuccess(decoded) &&
            decoded.success.some((specification) =>
              specification.properties.some((reference) => reference.property === PropertyId["status-flags"])
            )
          if (withFlags) {
            return {
              _tag: "Error",
              invokeId: request.invokeId,
              service: request.service,
              body: encodeErrorBody({ errorClass: ErrorClass.property, errorCode: ErrorCode["unknown-property"] })
            }
          }
        }
        return answer(device, request)
      })
      yield* Effect.gen(function* () {
        const driver = yield* makeBacnetDriverFromClient(config, client)
        // The flags still come, each object's read alone: a refused batch does not hide a fault in it.
        const expected = { "supply-temp": { value: 21.5, quality: ["fault"] }, fan: { value: true } }
        for (let cycle = 0; cycle < 3; cycle++) expect(byPoint(yield* driver.readAll)).toEqual(expected)
        // Refused once with the flags, then one request per cycle without them; never point by point.
        expect(count(ConfirmedService.ReadPropertyMultiple)).toBe(1 + 3)
        // The identity check, and each object's flags once in these three cycles.
        expect(count(ConfirmedService.ReadProperty)).toBe(1 + 2)
        expect(logged()["device refuses a request that asks for status flags, reading them one object at a time"]).toBe(
          1
        )
        expect(logged()["device does not support ReadPropertyMultiple, reading points one at a time"]).toBeUndefined()
      }).pipe(Effect.provide(layer))
    })
  )

  it.live("reads the flags of a device without ReadPropertyMultiple once a minute, not every cycle", () =>
    Effect.gen(function* () {
      const simulated = makeSimulatedDevice({ instance: 2001, name: "older", readPropertyOnly: true, objects })
      setStatusFlags(simulated, { objectType: "analog-input", instance: 1 }, { outOfService: true })
      const { client, config, count } = yield* setUp([supplyTemp, fan], simulated)
      const driver = yield* makeBacnetDriverFromClient(config, client)
      const expected = { "supply-temp": { value: 21.5, quality: ["out-of-service"] }, fan: { value: true } }
      for (let cycle = 0; cycle < 3; cycle++) expect(byPoint(yield* driver.readAll)).toEqual(expected)
      // The identity check, two points a cycle, and each object's flags once.
      expect(count(ConfirmedService.ReadProperty)).toBe(1 + 3 * 2 + 2)
    })
  )

  it.live("publishes a multi-state point's state with its name, read once per object", () =>
    Effect.gen(function* () {
      const simulated = makeSimulatedDevice({ instance: 2001, name: "plant", objects })
      const { client, config, count } = yield* setUp([mode, supplyTemp], simulated)
      const driver = yield* makeBacnetDriverFromClient(config, client)
      // The first value already has its name.
      expect(byPoint(yield* driver.readAll)).toEqual({
        mode: { value: 2, text: "Auto" },
        "supply-temp": { value: 21.5 }
      })
      setPresentValue(simulated, { objectType: "multi-state-value", instance: 3 }, { type: "unsigned", value: 4 })
      expect(byPoint(yield* driver.readAll)).toMatchObject({ mode: { value: 4, text: "Cooling" } })
      // A state the device has no name for goes out as its number alone.
      setPresentValue(simulated, { objectType: "multi-state-value", instance: 3 }, { type: "unsigned", value: 9 })
      expect(byPoint(yield* driver.readAll)).toMatchObject({ mode: { value: 9 } })
      expect(byPoint(yield* driver.readAll).mode).not.toHaveProperty("text")
      // The identity check and one read of the state names.
      expect(count(ConfirmedService.ReadProperty)).toBe(2)
    })
  )

  it.live("reads state names one at a time when all of them do not fit in one answer", () =>
    Effect.gen(function* () {
      const stateText = Array.from({ length: 40 }, (_, index) => `Operating mode number ${index + 1}`)
      const simulated = makeSimulatedDevice({
        instance: 2001,
        name: "small",
        maxApdu: 206,
        objects: [
          {
            objectType: "multi-state-input",
            instance: 3,
            name: "mode",
            presentValue: { type: "unsigned", value: 17 },
            stateText
          }
        ]
      })
      const { client, config, count } = yield* setUp([point("mode", "multi-state-input", 3)], simulated)
      const driver = yield* makeBacnetDriverFromClient(config, client)
      expect(byPoint(yield* driver.readAll)).toEqual({ mode: { value: 17, text: "Operating mode number 17" } })
      expect(byPoint(yield* driver.readAll)).toEqual({ mode: { value: 17, text: "Operating mode number 17" } })
      setPresentValue(simulated, { objectType: "multi-state-input", instance: 3 }, { type: "unsigned", value: 40 })
      expect(byPoint(yield* driver.readAll)).toEqual({ mode: { value: 40, text: "Operating mode number 40" } })
      // The identity check, the whole array (aborted as too large), and one read for each state that came up.
      expect(count(ConfirmedService.ReadProperty)).toBe(1 + 1 + 2)
    })
  )

  it.live("publishes a multi-state object without state names as its number", () =>
    Effect.gen(function* () {
      const simulated = makeSimulatedDevice({
        instance: 2001,
        name: "plant",
        objects: [
          { objectType: "multi-state-value", instance: 3, name: "mode", presentValue: { type: "unsigned", value: 2 } }
        ]
      })
      const { client, config, count } = yield* setUp([mode], simulated)
      const driver = yield* makeBacnetDriverFromClient(config, client)
      for (let cycle = 0; cycle < 3; cycle++) expect(byPoint(yield* driver.readAll)).toEqual({ mode: { value: 2 } })
      // Asked once; "unknown property" is remembered.
      expect(count(ConfirmedService.ReadProperty)).toBe(2)
    })
  )

  it.live("publishes a character string as text", () =>
    Effect.gen(function* () {
      const simulated = makeSimulatedDevice({ instance: 2001, name: "plant", objects })
      const name = point("name", "analog-input", 1, "object-name")
      const { client, config } = yield* setUp([message, name, supplyTemp], simulated)
      const driver = yield* makeBacnetDriverFromClient(config, client)
      expect(byPoint(yield* driver.readAll)).toEqual({
        message: { value: "Filter due" },
        name: { value: "supply-temp" },
        "supply-temp": { value: 21.5 }
      })
      setPresentValue(
        simulated,
        { objectType: ObjectType["characterstring-value"], instance: 4 },
        { type: "character-string", value: "" }
      )
      // An empty string is a value too: the message was cleared.
      expect(byPoint(yield* driver.readAll)).toMatchObject({ message: { value: "" } })
    })
  )
})

describe("change of value with quality and text", () => {
  const timing = { lifetimeSeconds: 300, renewMs: 150_000, checkMs: 5_000, retryMs: 30_000, retryMaxMs: 600_000 }

  /** A driver over the scripted client with change of value on, its pushed readings collected. */
  const start = Effect.fnUntraced(function* (points: ReadonlyArray<BacnetPoint>, client: BacnetClient) {
    const driver = yield* makeBacnetDriverFromClient(
      scriptedConfig(points, { cov: true, address: "10.0.0.5" }),
      client,
      { cov: timing }
    )
    const pushed: Array<Omit<Reading, "timestamp" | "receivedAt">> = []
    yield* driver.readAll
    if (driver.changes !== undefined) {
      yield* Stream.runForEach(driver.changes, ({ timestamp: _timestamp, receivedAt: _receivedAt, ...reading }) =>
        Effect.sync(() => pushed.push(reading))
      ).pipe(Effect.forkScoped)
    }
    yield* TestClock.adjust("1 millis")
    return { driver, pushed }
  })

  it.effect("takes a notification's status flags as the value's quality, and keeps them for the next poll", () =>
    Effect.gen(function* () {
      const scripted = scriptedClient()
      const [first] = scriptedPoints(1)
      const { driver, pushed } = yield* start(first === undefined ? [] : [first], scripted.client)
      const notify = (value: number, statusFlags?: ReadonlyArray<boolean>) => {
        scripted.state.listener?.(
          {
            processId: 1,
            initiatingDevice: { objectType: ObjectType.device, instance: 2001 },
            object: { objectType: ObjectType["analog-input"], instance: 1 },
            timeRemaining: 300,
            values: [
              { property: PropertyId["present-value"], values: [{ type: "real", value }] },
              ...(statusFlags === undefined
                ? []
                : [
                    {
                      property: PropertyId["status-flags"],
                      values: [{ type: "bit-string" as const, value: statusFlags }]
                    }
                  ])
            ]
          },
          { address: scripted.state.at }
        )
        return TestClock.adjust("1 millis")
      }
      yield* notify(20, [false, false, false, false])
      yield* notify(21, [false, true, false, false])
      // A notification without flags (not what clause 13.1 asks for) keeps what the object last said.
      yield* notify(22)
      yield* notify(23, [false, false, false, false])
      expect(pushed).toEqual([
        { pointId: "p-0", value: 20 },
        { pointId: "p-0", value: 21, quality: ["fault"] },
        { pointId: "p-0", value: 22, quality: ["fault"] },
        { pointId: "p-0", value: 23 }
      ])
      // The subscription lapses in silence: the poll reads the object again, with the flags the device has then.
      scripted.state.statusFlags = [false, false, true, false]
      yield* TestClock.adjust("6 minutes")
      expect(byPoint(yield* driver.readAll)).toEqual({ "p-0": { value: 1, quality: ["overridden"] } })
    })
  )

  describe("status flags read beside the values", () => {
    const fixed = { address: "10.0.0.5" }
    const fault = [false, true, false, false]

    it.effect("reads them again after a minute, and an object that has none again after an hour", () =>
      Effect.gen(function* () {
        const { state, client } = scriptedClient()
        state.mode = "reject-rpm"
        state.statusFlags = fault
        const driver = yield* makeBacnetDriverFromClient(scriptedConfig(scriptedPoints(2), fixed), client)
        expect(qualities(yield* driver.readAll)).toHaveLength(2)
        expect(state.flags).toBe(2)
        yield* TestClock.adjust("30 seconds")
        yield* driver.readAll
        expect(state.flags).toBe(2)
        // The fault clears: seen with the first read a minute after the flags were read.
        state.statusFlags = [false, false, false, false]
        yield* TestClock.adjust("31 seconds")
        expect(qualities(yield* driver.readAll)).toHaveLength(0)
        expect(state.flags).toBe(4)
        // From now on the device has no such property: not asked again for an hour.
        state.flagsAnswer = "refuse"
        yield* TestClock.adjust("61 seconds")
        yield* driver.readAll
        expect(state.flags).toBe(6)
        yield* TestClock.adjust("59 minutes")
        yield* driver.readAll
        expect(state.flags).toBe(6)
        state.flagsAnswer = "ok"
        state.statusFlags = fault
        yield* TestClock.adjust("2 minutes")
        expect(qualities(yield* driver.readAll)).toHaveLength(2)
        expect(state.flags).toBe(8)
      })
    )

    it.effect("reads the flags of many objects within four cycles, a quarter of them per cycle", () =>
      Effect.gen(function* () {
        const { state, client } = scriptedClient()
        state.mode = "reject-rpm"
        state.statusFlags = fault
        const driver = yield* makeBacnetDriverFromClient(scriptedConfig(scriptedPoints(200), fixed), client)
        expect(qualities(yield* driver.readAll)).toHaveLength(50)
        for (let cycle = 0; cycle < 3; cycle++) {
          yield* TestClock.adjust("5 seconds")
          yield* driver.readAll
        }
        // 50, then a quarter of the 150 left (38), of the 112 (28), of the 84 (21).
        expect(state.flags).toBe(50 + 38 + 28 + 21)
      })
    )

    it.effect("leaves an object alone for ten minutes when the device does not answer for its flags", () =>
      Effect.gen(function* () {
        const { state, client } = scriptedClient()
        state.mode = "reject-rpm"
        state.flagsAnswer = "timeout"
        const driver = yield* makeBacnetDriverFromClient(scriptedConfig(scriptedPoints(2), fixed), client)
        // The values come all the same; one request without an answer ends the cycle's extra requests.
        expect(yield* driver.readAll).toHaveLength(2)
        expect(state.flags).toBe(1)
        yield* TestClock.adjust("5 seconds")
        expect(yield* driver.readAll).toHaveLength(2)
        expect(state.flags).toBe(2)
        for (let cycle = 0; cycle < 5; cycle++) {
          yield* TestClock.adjust("1 minute")
          yield* driver.readAll
        }
        expect(state.flags).toBe(2)
        yield* TestClock.adjust("5 minutes")
        yield* driver.readAll
        expect(state.flags).toBe(3)
      })
    )

    it.effect("stops publishing flags that could not be read again for six cycles and five minutes", () =>
      Effect.gen(function* () {
        const { state, client } = scriptedClient()
        state.mode = "reject-rpm"
        state.statusFlags = fault
        const driver = yield* makeBacnetDriverFromClient(scriptedConfig(scriptedPoints(1), fixed), client)
        expect(qualities(yield* driver.readAll)).toHaveLength(1)
        state.flagsAnswer = "timeout"
        for (let cycle = 0; cycle < 4; cycle++) {
          yield* TestClock.adjust("1 minute")
          expect(qualities(yield* driver.readAll)).toHaveLength(1)
        }
        for (let cycle = 0; cycle < 3; cycle++) {
          yield* TestClock.adjust("1 minute")
          yield* driver.readAll
        }
        // Seven cycles and seven minutes later: whether the fault still holds is not known, so it is not said.
        expect(qualities(yield* driver.readAll)).toHaveLength(0)
      })
    )

    it.effect("reads in batches without flags a device that drops a request naming them, and the flags alone", () =>
      Effect.gen(function* () {
        const { state, client } = scriptedClient()
        const { layer, count: logged } = captureLogs()
        state.rpmWithFlags = "timeout"
        state.statusFlags = fault
        yield* Effect.gen(function* () {
          const driver = yield* makeBacnetDriverFromClient(scriptedConfig(scriptedPoints(4), fixed), client)
          // Dropped once with the flags, answered without them; the flags come one object at a time.
          const first = yield* driver.readAll
          expect(first).toHaveLength(4)
          expect(qualities(first)).toHaveLength(4)
          expect(state.rpm).toBe(2)
          expect(state.flags).toBe(4)
          for (let cycle = 0; cycle < 3; cycle++) {
            yield* TestClock.adjust("5 seconds")
            expect(yield* driver.readAll).toHaveLength(4)
          }
          expect(state.rpm).toBe(2 + 3)
          expect(
            logged()["device does not answer a request that asks for status flags, reading them one object at a time"]
          ).toBe(1)
        }).pipe(Effect.provide(layer))
      })
    )

    it.effect("asks a device that is off once more without flags, once, not every cycle", () =>
      Effect.gen(function* () {
        const { state, client } = scriptedClient()
        const driver = yield* makeBacnetDriverFromClient(scriptedConfig(scriptedPoints(4), fixed), client)
        expect(yield* driver.readAll).toHaveLength(4)
        const before = state.rpm
        state.mode = "timeout"
        yield* TestClock.adjust("5 seconds")
        yield* Effect.exit(driver.readAll)
        expect(state.rpm - before).toBe(2)
        yield* TestClock.adjust("5 seconds")
        yield* Effect.exit(driver.readAll)
        expect(state.rpm - before).toBe(3)
      })
    )
  })

  describe("state names beside many status flags", () => {
    it.live("reads the names although more objects wait for their flags than a cycle reads", () =>
      Effect.gen(function* () {
        const many = Array.from({ length: 40 }, (_, index) => index + 10)
        const simulated = makeSimulatedDevice({
          instance: 2001,
          name: "older",
          readPropertyOnly: true,
          objects: [
            ...objects,
            ...many.map((instance): SimulatedObjectConfig => ({
              objectType: "analog-input",
              instance,
              name: `input-${instance}`,
              presentValue: { type: "real", value: 1 }
            }))
          ]
        })
        const { client, config } = yield* setUp(
          [...many.map((instance) => point(`input-${instance}`, "analog-input", instance)), mode],
          simulated
        )
        const driver = yield* makeBacnetDriverFromClient(config, client)
        expect(byPoint(yield* driver.readAll)).toMatchObject({ mode: { value: 2, text: "Auto" } })
      })
    )
  })
})
