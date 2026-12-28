/**
 * Modbus TCP framing: MBAP header + PDU.
 *
 * Pure encode/decode functions, no I/O. The client and the simulator wire
 * these to an Effect socket. References:
 * - Modbus Application Protocol Specification v1.1b3 (MBAP-free PDUs, §6, §7)
 * - Modbus Messaging on TCP/IP Implementation Guide v1.0b (MBAP header, §3.1.3)
 */
import { Effect, Schema } from "effect"
import { type ByteOrder, type DataType, registerWidth, shortestFloat32 } from "@ot-gateway/core"

export const FunctionCode = {
  ReadCoils: 0x01,
  ReadDiscreteInputs: 0x02,
  ReadHoldingRegisters: 0x03,
  ReadInputRegisters: 0x04,
  WriteSingleCoil: 0x05,
  WriteSingleRegister: 0x06,
  WriteMultipleRegisters: 0x10,
  /** Encapsulated Interface Transport (spec §6.19), here only with MEI type 0x0E: Read Device Identification. */
  EncapsulatedInterface: 0x2b
} as const

/** The MEI type of Read Device Identification (spec §6.21), carried by FC 43. */
export const MEI_READ_DEVICE_ID = 0x0e

/** Read Device ID codes (spec §6.21): 01 asks the basic objects as a stream, 04 one object by its id. */
export const ReadDeviceIdCode = { Basic: 0x01, Regular: 0x02, Extended: 0x03, Specific: 0x04 } as const

/** The basic and regular object ids (spec §6.21, table "Object Id"): ASCII strings. */
export const DeviceIdObject = {
  VendorName: 0x00,
  ProductCode: 0x01,
  MajorMinorRevision: 0x02,
  VendorUrl: 0x03,
  ProductName: 0x04,
  ModelName: 0x05
} as const
export type RegisterReadCode = typeof FunctionCode.ReadHoldingRegisters | typeof FunctionCode.ReadInputRegisters
export type BitReadCode = typeof FunctionCode.ReadCoils | typeof FunctionCode.ReadDiscreteInputs
export type ReadCode = RegisterReadCode | BitReadCode

/** Exception codes a server answers with (spec §7). */
export const ExceptionCode = {
  IllegalFunction: 0x01,
  IllegalDataAddress: 0x02,
  IllegalDataValue: 0x03,
  ServerDeviceFailure: 0x04,
  Acknowledge: 0x05,
  ServerDeviceBusy: 0x06,
  GatewayPathUnavailable: 0x0a,
  GatewayTargetFailedToRespond: 0x0b
} as const

const exceptionNames: Record<number, string> = {
  [ExceptionCode.IllegalFunction]: "illegal_function",
  [ExceptionCode.IllegalDataAddress]: "illegal_data_address",
  [ExceptionCode.IllegalDataValue]: "illegal_data_value",
  [ExceptionCode.ServerDeviceFailure]: "server_device_failure",
  [ExceptionCode.Acknowledge]: "acknowledge",
  [ExceptionCode.ServerDeviceBusy]: "server_device_busy",
  [ExceptionCode.GatewayPathUnavailable]: "gateway_path_unavailable",
  [ExceptionCode.GatewayTargetFailedToRespond]: "gateway_target_failed_to_respond"
}

/** A stable, label-safe name for an exception code (spec §7), e.g. `illegal_data_address`. */
export const exceptionName = (code: number): string => exceptionNames[code] ?? `exception_${code}`

/**
 * Whether asking again soon can succeed (spec §7): the device is still busy
 * with a long command (05, 06) or a gateway could not reach its target (0A,
 * 0B). Every other code describes the request itself or the device's state,
 * so repeating the same request gets the same answer.
 */
export const isTransientException = (code: number): boolean =>
  code === ExceptionCode.Acknowledge || code === ExceptionCode.ServerDeviceBusy || isGatewayException(code)

/** Whether a gateway answered for a unit that did not: the unit is off, or its serial bus is. */
export const isGatewayException = (code: number): boolean =>
  code === ExceptionCode.GatewayPathUnavailable || code === ExceptionCode.GatewayTargetFailedToRespond

/** Largest quantity one read may ask for (spec §6.1–6.4). */
export const maxReadQuantity = (functionCode: ReadCode): number =>
  functionCode === FunctionCode.ReadCoils || functionCode === FunctionCode.ReadDiscreteInputs ? 2000 : 125

/** MBAP header (7 bytes) plus the largest PDU (253 bytes). */
const maxFrameLength = 260

/** The response could not be parsed. */
export class ModbusFrameError extends Schema.TaggedError<ModbusFrameError>()("ModbusFrameError", {
  message: Schema.String
}) {}

/** The device answered with a Modbus exception (function code | 0x80). */
export class ModbusException extends Schema.TaggedError<ModbusException>()("ModbusException", {
  functionCode: Schema.Int,
  exceptionCode: Schema.Int
}) {}

export interface ReadRequest {
  readonly transactionId: number
  readonly unitId: number
  readonly functionCode: ReadCode
  readonly address: number
  /** Registers (1 to 125) or bits (1 to 2000). */
  readonly quantity: number
}

/** Encode a read request for any of FC 01–04; they share one layout (12 bytes). */
export const encodeReadRequest = (req: ReadRequest): Uint8Array => {
  const buf = new Uint8Array(12)
  const view = new DataView(buf.buffer)
  view.setUint16(0, req.transactionId & 0xffff)
  view.setUint16(2, 0) // protocol id: always 0 for Modbus
  view.setUint16(4, 6) // length: unit id + 5 PDU bytes
  view.setUint8(6, req.unitId)
  view.setUint8(7, req.functionCode)
  view.setUint16(8, req.address)
  view.setUint16(10, req.quantity)
  return buf
}

/**
 * A write (v0.4): one coil (FC 05, spec §6.5), one holding register (FC 06,
 * §6.6), or several consecutive holding registers (FC 16, §6.12) for 32-bit
 * values, which must change in one request so no reader sees half of one.
 */
export type WriteRequest =
  | { readonly functionCode: typeof FunctionCode.WriteSingleCoil; readonly address: number; readonly value: boolean }
  | { readonly functionCode: typeof FunctionCode.WriteSingleRegister; readonly address: number; readonly value: number }
  | {
      readonly functionCode: typeof FunctionCode.WriteMultipleRegisters
      readonly address: number
      readonly values: ReadonlyArray<number>
    }

/** The PDU of a write request after the function code. */
const writeData = (req: WriteRequest): Uint8Array => {
  switch (req.functionCode) {
    case FunctionCode.WriteSingleCoil:
      // ON is 0xFF00 and OFF 0x0000; any other value is illegal (§6.5).
      return Uint8Array.of(req.address >> 8, req.address & 0xff, req.value ? 0xff : 0x00, 0x00)
    case FunctionCode.WriteSingleRegister:
      return Uint8Array.of(req.address >> 8, req.address & 0xff, (req.value >> 8) & 0xff, req.value & 0xff)
    case FunctionCode.WriteMultipleRegisters: {
      const data = new Uint8Array(5 + 2 * req.values.length)
      const view = new DataView(data.buffer)
      view.setUint16(0, req.address)
      view.setUint16(2, req.values.length)
      view.setUint8(4, 2 * req.values.length)
      req.values.forEach((value, index) => view.setUint16(5 + 2 * index, value & 0xffff))
      return data
    }
  }
}

/** MBAP header (length counts the unit id, function code and data) and PDU. */
const frameWith = (transactionId: number, unitId: number, functionCode: number, data: Uint8Array) => {
  const buf = new Uint8Array(8 + data.length)
  const view = new DataView(buf.buffer)
  view.setUint16(0, transactionId & 0xffff)
  view.setUint16(2, 0)
  view.setUint16(4, 2 + data.length)
  view.setUint8(6, unitId)
  view.setUint8(7, functionCode)
  buf.set(data, 8)
  return buf
}

export const encodeWriteRequest = (transactionId: number, unitId: number, req: WriteRequest): Uint8Array =>
  frameWith(transactionId, unitId, req.functionCode, writeData(req))

/**
 * Decode a write response. FC 05 and 06 echo the request (§6.5, §6.6); FC 16
 * echoes the address and quantity (§6.12). An echo that differs answers some
 * other write, or the device changed what it wrote: both are frame errors.
 */
export const decodeWriteResponse = (
  frame: Uint8Array,
  unitId: number,
  req: WriteRequest
): Effect.Effect<void, ModbusFrameError | ModbusException> =>
  Effect.gen(function* () {
    yield* decodeHeader(frame, { unitId, functionCode: req.functionCode })
    const expected =
      req.functionCode === FunctionCode.WriteMultipleRegisters ? writeData(req).subarray(0, 4) : writeData(req)
    const echo = frame.subarray(8)
    if (echo.length !== expected.length || echo.some((byte, index) => byte !== expected[index])) {
      return yield* new ModbusFrameError({ message: "write response does not echo the request" })
    }
  })

const encoder = new TextEncoder()

/** Append socket chunks to a receive buffer (a socket may deliver strings; Modbus is bytes). */
export const appendChunks = (buffer: Uint8Array, chunks: ReadonlyArray<Uint8Array | string>): Uint8Array => {
  const bytes = chunks.map((chunk) => (typeof chunk === "string" ? encoder.encode(chunk) : chunk))
  const out = new Uint8Array(buffer.length + bytes.reduce((n, b) => n + b.length, 0))
  out.set(buffer, 0)
  let offset = buffer.length
  for (const b of bytes) {
    out.set(b, offset)
    offset += b.length
  }
  return out
}

/** The result of looking for one complete frame at the start of a byte stream. */
export type FrameSplit =
  | { readonly _tag: "Incomplete" }
  | { readonly _tag: "Frame"; readonly frame: Uint8Array; readonly rest: Uint8Array }
  | { readonly _tag: "Invalid"; readonly message: string }

/**
 * Take one MBAP frame off the front of `buffer`. TCP delivers a byte stream,
 * so a frame can arrive split or several can arrive together; the MBAP length
 * field (bytes after itself) says where each frame ends.
 */
export const takeFrame = (buffer: Uint8Array): FrameSplit => {
  if (buffer.length < 7) return { _tag: "Incomplete" }
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength)
  const protocolId = view.getUint16(2)
  const length = view.getUint16(4)
  if (protocolId !== 0) return { _tag: "Invalid", message: `unexpected protocol id ${protocolId}` }
  if (length < 2 || 6 + length > maxFrameLength) return { _tag: "Invalid", message: `invalid length field ${length}` }
  const total = 6 + length
  if (buffer.length < total) return { _tag: "Incomplete" }
  return { _tag: "Frame", frame: buffer.subarray(0, total), rest: buffer.subarray(total) }
}

/**
 * The transaction identifier of a frame from `takeFrame`: the first MBAP
 * field, which a server copies from the request so the client can pair them
 * (Implementation Guide §3.1.3).
 */
export const frameTransactionId = (frame: Uint8Array): number => ((frame[0] ?? 0) << 8) | (frame[1] ?? 0)

interface ResponseHeader {
  readonly transactionId: number
  readonly unitId: number
  readonly functionCode: number
  /** The data bytes after the byte count. */
  readonly data: Uint8Array
}

/** What a response must answer: the request's unit, function code and quantity. */
export interface ExpectedResponse {
  readonly unitId: number
  readonly functionCode: number
  readonly quantity: number
}

/**
 * Parse the MBAP header and the byte-counted body shared by FC 01–04
 * responses. The server echoes the request's unit identifier (Implementation
 * Guide §3.1.3, MBAP header). A normal response repeats the request's function
 * code (spec §4.1); an exception response carries it with the high bit set
 * (spec §7). Anything else answers some other request.
 */
const decodeReadBody = (
  frame: Uint8Array,
  expected: ExpectedResponse
): Effect.Effect<ResponseHeader, ModbusFrameError | ModbusException> =>
  Effect.gen(function* () {
    const header = yield* decodeHeader(frame, expected)
    const byteCount = frame[8] ?? 0
    if (frame.length !== 9 + byteCount) {
      return yield* new ModbusFrameError({ message: `invalid byte count ${byteCount}` })
    }
    return { ...header, data: frame.subarray(9) }
  })

/**
 * The checks every response shares: MBAP header, the unit, and the function
 * code, or an exception for it. Fails with the exception or a frame error.
 */
const decodeHeader = (
  frame: Uint8Array,
  expected: Omit<ExpectedResponse, "quantity">
): Effect.Effect<Omit<ResponseHeader, "data">, ModbusFrameError | ModbusException> =>
  Effect.gen(function* () {
    if (frame.length < 9) {
      return yield* new ModbusFrameError({ message: `frame too short: ${frame.length} bytes` })
    }
    const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength)
    const transactionId = view.getUint16(0)
    const protocolId = view.getUint16(2)
    const length = view.getUint16(4)
    const unitId = view.getUint8(6)
    const functionCode = view.getUint8(7)
    if (protocolId !== 0) {
      return yield* new ModbusFrameError({ message: `unexpected protocol id ${protocolId}` })
    }
    if (frame.length !== 6 + length) {
      return yield* new ModbusFrameError({ message: `length field ${length} does not match frame` })
    }
    // Some TCP devices answer with unit 0 or 255 whatever was asked; the
    // transaction id already pairs the response, so only another real unit is refused.
    if (unitId !== expected.unitId && unitId !== 0 && unitId !== 0xff) {
      return yield* new ModbusFrameError({
        message: `response from unit ${unitId} does not answer a request to unit ${expected.unitId}`
      })
    }
    if (functionCode === (expected.functionCode | 0x80)) {
      if (frame.length !== 9) {
        return yield* new ModbusFrameError({ message: `exception response must be 9 bytes, got ${frame.length}` })
      }
      return yield* new ModbusException({ functionCode: expected.functionCode, exceptionCode: view.getUint8(8) })
    }
    if (functionCode !== expected.functionCode) {
      return yield* new ModbusFrameError({
        message: `response function code ${functionCode} does not answer request ${expected.functionCode}`
      })
    }
    return { transactionId, unitId, functionCode }
  })

export interface ReadResponse {
  readonly transactionId: number
  readonly unitId: number
  readonly functionCode: number
  readonly registers: ReadonlyArray<number>
}

/**
 * Decode a register read response (FC 03/04, spec §6.3–6.4), failing on
 * malformed frames, exceptions, and a register count other than requested
 * (a short answer must never turn into made-up zeros).
 */
export const decodeReadResponse = (
  frame: Uint8Array,
  expected: ExpectedResponse
): Effect.Effect<ReadResponse, ModbusFrameError | ModbusException> =>
  Effect.gen(function* () {
    const { data, ...header } = yield* decodeReadBody(frame, expected)
    if (data.length !== 2 * expected.quantity) {
      return yield* new ModbusFrameError({
        message: `byte count ${data.length} does not fit ${expected.quantity} registers`
      })
    }
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
    const registers: Array<number> = []
    for (let i = 0; i < data.length; i += 2) registers.push(view.getUint16(i))
    return { ...header, registers }
  })

export interface BitResponse {
  readonly transactionId: number
  readonly unitId: number
  readonly functionCode: number
  readonly bits: ReadonlyArray<boolean>
}

/**
 * Decode a coil or discrete input response (FC 01/02, spec §6.1–6.2). Bits are
 * packed LSB first; `quantity` says how many of the padded bits are real.
 */
export const decodeBitResponse = (
  frame: Uint8Array,
  expected: ExpectedResponse
): Effect.Effect<BitResponse, ModbusFrameError | ModbusException> =>
  Effect.gen(function* () {
    const { quantity } = expected
    const { data, ...header } = yield* decodeReadBody(frame, expected)
    if (data.length !== Math.ceil(quantity / 8)) {
      return yield* new ModbusFrameError({ message: `byte count ${data.length} does not fit ${quantity} bits` })
    }
    const bits: Array<boolean> = []
    for (let i = 0; i < quantity; i++) bits.push((((data[i >> 3] ?? 0) >> (i & 7)) & 1) === 1)
    return { ...header, bits }
  })

/** A request as a server sees it: a read or a write it can answer, or a function it does not support. */
export type DecodedRequest =
  | { readonly _tag: "Read"; readonly request: ReadRequest }
  | { readonly _tag: "Write"; readonly transactionId: number; readonly unitId: number; readonly request: WriteRequest }
  | {
      readonly _tag: "DeviceId"
      readonly transactionId: number
      readonly unitId: number
      readonly readDeviceIdCode: number
      readonly objectId: number
    }
  | {
      readonly _tag: "Unsupported"
      readonly transactionId: number
      readonly unitId: number
      readonly functionCode: number
    }

/** Decode a request frame on the server side (used by the simulator). */
export const decodeRequest = (frame: Uint8Array): Effect.Effect<DecodedRequest, ModbusFrameError> =>
  Effect.gen(function* () {
    if (frame.length < 8) {
      return yield* new ModbusFrameError({ message: `request too short: ${frame.length} bytes` })
    }
    const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength)
    const transactionId = view.getUint16(0)
    const unitId = view.getUint8(6)
    const functionCode = view.getUint8(7)
    switch (functionCode) {
      case FunctionCode.ReadCoils:
      case FunctionCode.ReadDiscreteInputs:
      case FunctionCode.ReadHoldingRegisters:
      case FunctionCode.ReadInputRegisters: {
        if (frame.length !== 12) {
          return yield* new ModbusFrameError({ message: `read request must be 12 bytes, got ${frame.length}` })
        }
        const request = {
          transactionId,
          unitId,
          functionCode,
          address: view.getUint16(8),
          quantity: view.getUint16(10)
        }
        return { _tag: "Read", request } as const
      }
      case FunctionCode.WriteSingleCoil:
      case FunctionCode.WriteSingleRegister: {
        if (frame.length !== 12) {
          return yield* new ModbusFrameError({ message: `write request must be 12 bytes, got ${frame.length}` })
        }
        const address = view.getUint16(8)
        const raw = view.getUint16(10)
        if (functionCode === FunctionCode.WriteSingleRegister) {
          return { _tag: "Write", transactionId, unitId, request: { functionCode, address, value: raw } } as const
        }
        if (raw !== 0xff00 && raw !== 0x0000) {
          return yield* new ModbusFrameError({ message: `coil value must be 0xFF00 or 0x0000, got ${raw}` })
        }
        return {
          _tag: "Write",
          transactionId,
          unitId,
          request: { functionCode, address, value: raw === 0xff00 }
        } as const
      }
      case FunctionCode.WriteMultipleRegisters: {
        const quantity = frame.length >= 13 ? view.getUint16(10) : 0
        if (frame.length !== 13 + 2 * quantity || view.getUint8(12) !== 2 * quantity || quantity === 0) {
          return yield* new ModbusFrameError({ message: "malformed write multiple registers request" })
        }
        const values = Array.from({ length: quantity }, (_, index) => view.getUint16(13 + 2 * index))
        return {
          _tag: "Write",
          transactionId,
          unitId,
          request: { functionCode, address: view.getUint16(8), values }
        } as const
      }
      case FunctionCode.EncapsulatedInterface: {
        // Another MEI type (CANopen, 0x0D) is a function this server does not have.
        if (frame.length < 9 || view.getUint8(8) !== MEI_READ_DEVICE_ID) {
          return { _tag: "Unsupported", transactionId, unitId, functionCode } as const
        }
        if (frame.length !== 11) {
          return yield* new ModbusFrameError({
            message: `device identification request must be 11 bytes, got ${frame.length}`
          })
        }
        return {
          _tag: "DeviceId",
          transactionId,
          unitId,
          readDeviceIdCode: view.getUint8(9),
          objectId: view.getUint8(10)
        } as const
      }
      default:
        return { _tag: "Unsupported", transactionId, unitId, functionCode } as const
    }
  })

/** MBAP header plus function code and byte-counted data. */
const encodeResponse = (transactionId: number, unitId: number, functionCode: number, data: Uint8Array) => {
  const buf = new Uint8Array(9 + data.length)
  const view = new DataView(buf.buffer)
  view.setUint16(0, transactionId & 0xffff)
  view.setUint16(2, 0)
  view.setUint16(4, 3 + data.length)
  view.setUint8(6, unitId)
  view.setUint8(7, functionCode)
  view.setUint8(8, data.length)
  buf.set(data, 9)
  return buf
}

/** Encode the response to a write: the echo of FC 05/06, or address and quantity for FC 16. */
export const encodeWriteResponse = (transactionId: number, unitId: number, req: WriteRequest): Uint8Array =>
  frameWith(
    transactionId,
    unitId,
    req.functionCode,
    req.functionCode === FunctionCode.WriteMultipleRegisters ? writeData(req).subarray(0, 4) : writeData(req)
  )

/** Encode a register read response (FC 03/04). */
export const encodeRegisterResponse = (req: ReadRequest, registers: ReadonlyArray<number>): Uint8Array => {
  const data = new Uint8Array(registers.length * 2)
  const view = new DataView(data.buffer)
  registers.forEach((register, i) => view.setUint16(i * 2, register & 0xffff))
  return encodeResponse(req.transactionId, req.unitId, req.functionCode, data)
}

/** Encode a coil or discrete input response (FC 01/02), packing bits LSB first. */
export const encodeBitResponse = (req: ReadRequest, bits: ReadonlyArray<boolean>): Uint8Array => {
  const data = new Uint8Array(Math.ceil(bits.length / 8))
  bits.forEach((bit, i) => {
    if (bit) data[i >> 3] = (data[i >> 3] ?? 0) | (1 << (i & 7))
  })
  return encodeResponse(req.transactionId, req.unitId, req.functionCode, data)
}

/** Encode an exception response (spec §7): function code with the high bit set, then the code. */
export const encodeExceptionResponse = (
  transactionId: number,
  unitId: number,
  functionCode: number,
  exceptionCode: number
): Uint8Array => {
  const buf = new Uint8Array(9)
  const view = new DataView(buf.buffer)
  view.setUint16(0, transactionId & 0xffff)
  view.setUint16(2, 0)
  view.setUint16(4, 3)
  view.setUint8(6, unitId)
  view.setUint8(7, (functionCode | 0x80) & 0xff)
  view.setUint8(8, exceptionCode)
  return buf
}

/**
 * A Read Device Identification request (FC 43 / MEI 0x0E, spec §6.21): the basic objects (vendor name, product
 * code, revision) as a stream from object 0. 11 bytes: MBAP, function code, MEI type, read device id code, object id.
 */
export const encodeDeviceIdRequest = (
  transactionId: number,
  unitId: number,
  readDeviceIdCode: number = ReadDeviceIdCode.Basic,
  objectId: number = DeviceIdObject.VendorName
): Uint8Array =>
  frameWith(
    transactionId,
    unitId,
    FunctionCode.EncapsulatedInterface,
    Uint8Array.of(MEI_READ_DEVICE_ID, readDeviceIdCode, objectId)
  )

/** What a device says it is: its identification objects by id, as ASCII strings. */
export interface DeviceIdentification {
  readonly conformityLevel: number
  readonly objects: ReadonlyMap<number, string>
}

const latin1 = (bytes: Uint8Array) => String.fromCharCode(...bytes)

/**
 * Decode a Read Device Identification response (spec §6.21): MEI type, read device id code, conformity level, more
 * follows, next object id, number of objects, then each object as id, length and value. Every length is checked
 * against the bytes that are there before it is read; a device that says more follows gives what one frame holds.
 */
export const decodeDeviceIdResponse = (
  frame: Uint8Array,
  unitId: number,
  readDeviceIdCode: number = ReadDeviceIdCode.Basic
): Effect.Effect<DeviceIdentification, ModbusFrameError | ModbusException> =>
  Effect.gen(function* () {
    yield* decodeHeader(frame, { unitId, functionCode: FunctionCode.EncapsulatedInterface })
    const data = frame.subarray(8)
    if (data.length < 6 || data[0] !== MEI_READ_DEVICE_ID) {
      return yield* new ModbusFrameError({ message: "not a Read Device Identification response" })
    }
    if (data[1] !== readDeviceIdCode) {
      return yield* new ModbusFrameError({
        message: `a Read Device Identification answer for code ${data[1]}, not the ${readDeviceIdCode} asked`
      })
    }
    const conformityLevel = data[2] ?? 0
    const count = data[5] ?? 0
    const objects = new Map<number, string>()
    let at = 6
    for (let index = 0; index < count; index++) {
      const id = data[at]
      const length = data[at + 1]
      if (id === undefined || length === undefined || at + 2 + length > data.length) {
        return yield* new ModbusFrameError({
          message: `device identification object ${index + 1} of ${count} is cut short`
        })
      }
      objects.set(id, latin1(data.subarray(at + 2, at + 2 + length)))
      at += 2 + length
    }
    if (at !== data.length) {
      return yield* new ModbusFrameError({ message: `${data.length - at} stray bytes after the device identification` })
    }
    return { conformityLevel, objects }
  })

/**
 * The response to a Read Device Identification request: the objects of `objects` from the one asked for, as one
 * stream (conformity level 0x81: basic objects, stream and individual access). Each value is cut to what one frame
 * holds; ASCII only, as the spec has them.
 */
export const encodeDeviceIdResponse = (
  transactionId: number,
  unitId: number,
  readDeviceIdCode: number,
  objects: ReadonlyArray<readonly [number, string]>
): Uint8Array => {
  const body: Array<number> = [MEI_READ_DEVICE_ID, readDeviceIdCode, 0x81, 0x00, 0x00, objects.length]
  for (const [id, value] of objects) {
    // ASCII by code unit: one byte each, ? for any other character rather than bits of it.
    const bytes = Array.from({ length: Math.min(value.length, 64) }, (_, index) => {
      const code = value.charCodeAt(index)
      return code < 0x80 ? code : 0x3f
    })
    body.push(id, bytes.length, ...bytes)
  }
  return frameWith(transactionId, unitId, FunctionCode.EncapsulatedInterface, Uint8Array.from(body))
}

/** Registers occupied by a data type. */
export const registerCount = (dataType: DataType): number => registerWidth(dataType)

/**
 * Registers reordered between the device's byte order and big-endian (ABCD).
 * Both steps are their own inverse, so the same function goes either way:
 * CDAB and DCBA reverse the registers, BADC and DCBA swap the two bytes of
 * each (see `ByteOrder`).
 */
export const reorderRegisters = (registers: ReadonlyArray<number>, byteOrder: ByteOrder): ReadonlyArray<number> => {
  const words = byteOrder === "CDAB" || byteOrder === "DCBA" ? registers.toReversed() : registers
  return byteOrder === "BADC" || byteOrder === "DCBA"
    ? words.map((word) => ((word & 0xff) << 8) | ((word >> 8) & 0xff))
    : words
}

/**
 * Decode a value from registers sent in `byteOrder` (default big-endian,
 * high word first). A float32 is the shortest decimal that is the same
 * single-precision number (`shortestFloat32`). A 64-bit integer beyond ±2^53 is rounded to the nearest
 * number a float64 holds, so a caller that publishes it asks `exceedsSafeInteger` first (the driver does, and
 * leaves such a value out; `probe` flags it).
 */
export const decodeValue = (
  registers: ReadonlyArray<number>,
  dataType: DataType,
  byteOrder: ByteOrder = "ABCD"
): number | boolean => {
  const ordered = reorderRegisters(registers.slice(0, registerWidth(dataType)), byteOrder)
  const view = new DataView(new ArrayBuffer(8))
  ordered.forEach((register, index) => view.setUint16(index * 2, register))
  switch (dataType) {
    case "bool":
      return (registers[0] ?? 0) !== 0
    case "uint16":
      return view.getUint16(0)
    case "int16":
      return view.getInt16(0)
    case "uint32":
      return view.getUint32(0)
    case "int32":
      return view.getInt32(0)
    case "float32":
      // As the device meant it: 6.73, not the 6.730000019073486 that its 32 bits are as a float64.
      return shortestFloat32(view.getFloat32(0))
    case "uint64":
      return Number(view.getBigUint64(0))
    case "int64":
      return Number(view.getBigInt64(0))
    case "float64":
      return view.getFloat64(0)
  }
}

/**
 * The 64-bit integer the registers hold, digit for digit, when a JavaScript number cannot: beyond ±(2^53 - 1) a
 * float64 has no whole numbers left between its neighbours, so `decodeValue` would give 18446744073709552000 for a
 * register full of ones. Undefined for every value a number holds exactly, and for the other data types. In the
 * field such a value is a "not available" marker (all bits set), a serial number or bit mask read as a counter, or
 * a wrong byte order; no meter counts that far in its own unit.
 */
export const exceedsSafeInteger = (
  registers: ReadonlyArray<number>,
  dataType: DataType,
  byteOrder: ByteOrder = "ABCD"
): bigint | undefined => {
  if (dataType !== "uint64" && dataType !== "int64") return undefined
  const ordered = reorderRegisters(registers.slice(0, registerWidth(dataType)), byteOrder)
  const view = new DataView(new ArrayBuffer(8))
  ordered.forEach((register, index) => view.setUint16(index * 2, register))
  const exact = dataType === "uint64" ? view.getBigUint64(0) : view.getBigInt64(0)
  return exact > BigInt(Number.MAX_SAFE_INTEGER) || exact < BigInt(Number.MIN_SAFE_INTEGER) ? exact : undefined
}

/**
 * The inverse of `decodeValue`: the registers holding `value` as `dataType`,
 * in `byteOrder`. Integers are truncated and wrap; callers that write check
 * the range first (`writeRequestFor`).
 */
export const encodeValue = (
  value: number | boolean,
  dataType: DataType,
  byteOrder: ByteOrder = "ABCD"
): ReadonlyArray<number> => {
  const view = new DataView(new ArrayBuffer(8))
  const numeric = typeof value === "boolean" ? Number(value) : value
  switch (dataType) {
    case "bool":
      return [numeric === 0 ? 0 : 1]
    case "uint16":
    case "int16":
      view.setUint16(0, Math.trunc(numeric) & 0xffff)
      break
    case "uint32":
    case "int32":
      view.setUint32(0, Math.trunc(numeric) >>> 0)
      break
    case "float32":
      view.setFloat32(0, numeric)
      break
    case "uint64":
    case "int64":
      view.setBigUint64(0, BigInt.asUintN(64, BigInt(Math.trunc(numeric))))
      break
    case "float64":
      view.setFloat64(0, numeric)
  }
  const width = registerWidth(dataType)
  return reorderRegisters(
    Array.from({ length: width }, (_, index) => view.getUint16(index * 2)),
    byteOrder
  )
}
