/**
 * Read Device Identification (FC 43 / MEI 0x0E, spec §6.21): the request, the response's objects, what a short or
 * padded answer gives, and the simulator answering it, so discovery can ask a device what it is.
 */
import { describe, expect, it } from "@effect/vitest"
import { makeMemoryNetwork } from "@ot-gateway/core"
import { Effect, Exit } from "effect"
import {
  answerDeviceId,
  decodeDeviceIdResponse,
  decodeRequest,
  DeviceIdObject,
  encodeDeviceIdRequest,
  encodeDeviceIdResponse,
  ExceptionCode,
  FunctionCode,
  makeModbusClient,
  makeRegisterBank,
  makeSimulatorControl,
  ReadDeviceIdCode,
  serveModbus
} from "../src/index.ts"

const hex = (bytes: Uint8Array) => [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join(" ")
const ascii = (text: string) => Array.from({ length: text.length }, (_, index) => text.charCodeAt(index))

/** The objects of §6.21's example: a vendor, a product code and a revision. */
const example: ReadonlyArray<readonly [number, string]> = [
  [DeviceIdObject.VendorName, "Company identification"],
  [DeviceIdObject.ProductCode, "Product code XX"],
  [DeviceIdObject.MajorMinorRevision, "V2.11"]
]

describe("Read Device Identification", () => {
  it("asks for the basic objects as a stream from object 0 (§6.21)", () => {
    expect(hex(encodeDeviceIdRequest(7, 1))).toBe("00 07 00 00 00 05 01 2b 0e 01 00")
  })

  it("reads each object of a response, by id", () => {
    const frame = encodeDeviceIdResponse(7, 1, ReadDeviceIdCode.Basic, example)
    // MEI type, read device id code, conformity level, more follows, next object id, number of objects, objects.
    expect([...frame.subarray(7, 14)]).toEqual([0x2b, 0x0e, 0x01, 0x81, 0x00, 0x00, 0x03])
    expect([...frame.subarray(14, 16 + 22)]).toEqual([0x00, 22, ...ascii("Company identification")])
    const decoded = Effect.runSync(decodeDeviceIdResponse(frame, 1))
    expect(decoded.conformityLevel).toBe(0x81)
    expect([...decoded.objects]).toEqual(example)
  })

  it("fails with a frame error on an object cut short or bytes after the last, never reads past the frame", () => {
    const frame = encodeDeviceIdResponse(7, 1, ReadDeviceIdCode.Basic, example)
    // The last object says 5 bytes; drop one and fix the MBAP length.
    const cut = frame.slice(0, frame.length - 1)
    cut[5] = (cut[5] ?? 0) - 1
    const short = Effect.runSyncExit(decodeDeviceIdResponse(cut, 1))
    expect(Exit.isFailure(short) && JSON.stringify(short.cause)).toContain("cut short")
    const padded = Uint8Array.of(...frame, 0)
    padded[5] = (padded[5] ?? 0) + 1
    const stray = Effect.runSyncExit(decodeDeviceIdResponse(padded, 1))
    expect(Exit.isFailure(stray) && JSON.stringify(stray.cause)).toContain("stray bytes")
    // Another MEI type is no device identification.
    const other = Uint8Array.of(...frame)
    other[8] = 0x0d
    expect(Exit.isFailure(Effect.runSyncExit(decodeDeviceIdResponse(other, 1)))).toBe(true)
  })

  it("is a request the server side decodes; another MEI type is a function it does not have", () => {
    const decoded = Effect.runSync(decodeRequest(encodeDeviceIdRequest(9, 3, ReadDeviceIdCode.Specific, 1)))
    expect(decoded).toEqual({ _tag: "DeviceId", transactionId: 9, unitId: 3, readDeviceIdCode: 4, objectId: 1 })
    const canopen = Uint8Array.of(0, 9, 0, 0, 0, 5, 3, 0x2b, 0x0d, 0, 0)
    expect(Effect.runSync(decodeRequest(canopen))._tag).toBe("Unsupported")
  })

  it("is answered by the simulator: the stream, one object, and illegal function without an identity", () => {
    const bank = { ...makeRegisterBank(), identification: example }
    const request = { transactionId: 1, unitId: 1, readDeviceIdCode: ReadDeviceIdCode.Basic, objectId: 0 }
    expect([...Effect.runSync(decodeDeviceIdResponse(answerDeviceId(bank, request), 1)).objects]).toEqual(example)
    const one = answerDeviceId(bank, { ...request, readDeviceIdCode: ReadDeviceIdCode.Specific, objectId: 1 })
    expect([...Effect.runSync(decodeDeviceIdResponse(one, 1, ReadDeviceIdCode.Specific)).objects]).toEqual([example[1]])
    // An answer for another code than the one asked is no answer to it.
    expect(Exit.isFailure(Effect.runSyncExit(decodeDeviceIdResponse(one, 1)))).toBe(true)
    // A basic stream gives the basic objects only (0x00 to 0x02), whatever else the device holds.
    const more = { ...bank, identification: [...example, [DeviceIdObject.ProductName, "Room"] as const] }
    expect([...Effect.runSync(decodeDeviceIdResponse(answerDeviceId(more, request), 1)).objects]).toEqual(example)
    // A character that is not ASCII goes out as ?, never as other bits of it.
    const accented = encodeDeviceIdResponse(1, 1, ReadDeviceIdCode.Basic, [[DeviceIdObject.VendorName, "Égal"]])
    expect(Effect.runSync(decodeDeviceIdResponse(accented, 1)).objects.get(0)).toBe("?gal")
    const missing = answerDeviceId(bank, { ...request, readDeviceIdCode: ReadDeviceIdCode.Specific, objectId: 5 })
    expect([...missing.subarray(7)]).toEqual([
      FunctionCode.EncapsulatedInterface | 0x80,
      ExceptionCode.IllegalDataAddress
    ])
    const none = answerDeviceId(makeRegisterBank(), request)
    expect([...none.subarray(7)]).toEqual([FunctionCode.EncapsulatedInterface | 0x80, ExceptionCode.IllegalFunction])
  })

  it.effect("is read by the client over a connection, and a device without one answers an exception", () =>
    Effect.gen(function* () {
      const network = makeMemoryNetwork()
      yield* serveModbus(yield* network.listen("10.0.0.5", 502), {
        ...makeRegisterBank(),
        identification: example
      }).pipe(Effect.forkScoped)
      yield* serveModbus(yield* network.listen("10.0.0.6", 502), makeRegisterBank(), makeSimulatorControl()).pipe(
        Effect.forkScoped
      )
      const client = (host: string) =>
        Effect.flatMap(network.host("10.0.0.1").tcp({ host, port: 502, openTimeout: "1 second" }), (socket) =>
          makeModbusClient(socket, { unitId: 1, endpoint: host })
        )
      const identity = yield* (yield* client("10.0.0.5")).readDeviceIdentification()
      expect(identity.objects.get(DeviceIdObject.VendorName)).toBe("Company identification")
      const refused = yield* Effect.flip((yield* client("10.0.0.6")).readDeviceIdentification())
      expect(refused).toMatchObject({ _tag: "ModbusException", exceptionCode: ExceptionCode.IllegalFunction })
    }).pipe(Effect.scoped)
  )
})
