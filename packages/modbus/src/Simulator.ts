/**
 * A Modbus TCP server over an in-memory register bank, so the client and
 * driver are tested over real TCP without hardware (RULES.md R9.1), and
 * `pnpm gateway` can poll a simulated device.
 *
 * Serves FC 01–04. Unmapped addresses answer "illegal data address" and other
 * function codes "illegal function", as a strict device would.
 *
 * With one bank per unit id it plays a Modbus TCP gateway in front of an
 * RS-485 bus: a unit it does not have answers "gateway target failed to
 * respond", a unit in `silentUnits` never answers (a gateway that stays
 * quiet), and `maxConnections` refuses connections beyond the first few, as
 * many small gateways do.
 */
import type { ModbusPoint } from "@ot-gateway/core"
import * as NodeSocket from "@effect/platform-node/NodeSocket"
import { type Duration, Effect, Option } from "effect"
import * as Socket from "effect/socket/Socket"
import type * as SocketServer from "effect/socket/SocketServer"
import {
  appendChunks,
  decodeRequest,
  encodeBitResponse,
  encodeDeviceIdResponse,
  encodeExceptionResponse,
  encodeRegisterResponse,
  encodeValue,
  encodeWriteResponse,
  ExceptionCode,
  FunctionCode,
  maxReadQuantity,
  ReadDeviceIdCode,
  takeFrame
} from "./Frame.ts"
import type { DecodedRequest, ReadRequest, WriteRequest } from "./Frame.ts"

/** Simulated device memory, one map per Modbus table. */
export interface RegisterBank {
  readonly holding: Map<number, number>
  readonly input: Map<number, number>
  readonly coil: Map<number, boolean>
  readonly discrete: Map<number, boolean>
  /**
   * What the device says it is to Read Device Identification (FC 43 / MEI 0x0E, spec §6.21): objects by id, the
   * basic ones vendor name (0), product code (1) and revision (2). Without it the device answers illegal function,
   * as many devices do.
   */
  readonly identification?: ReadonlyArray<readonly [number, string]>
}

export const makeRegisterBank = (): RegisterBank => ({
  holding: new Map(),
  input: new Map(),
  coil: new Map(),
  discrete: new Map()
})

/** Store `value` where `point` reads it, encoded as the point's data type. */
export const setPointValue = (bank: RegisterBank, point: ModbusPoint, value: number | boolean): void => {
  const bit = typeof value === "boolean" ? value : value !== 0
  switch (point.table) {
    case "coil":
    case "discrete":
      bank[point.table].set(point.address, bit)
      return
    case "holding":
    case "input": {
      const table = bank[point.table]
      if (point.bit !== undefined) {
        // One bit of a register: the others keep what other points set.
        const current = table.get(point.address) ?? 0
        table.set(point.address, bit ? current | (1 << point.bit) : current & ~(1 << point.bit))
        return
      }
      encodeValue(value, point.dataType, point.byteOrder).forEach((register, i) =>
        table.set(point.address + i, register)
      )
    }
  }
}

/** Knobs for fault injection in tests. Mutable on purpose: flip them while the server runs. */
export interface SimulatorControl {
  /** Read requests but never answer, to exercise client timeouts. */
  silent: boolean
  /** Requests received so far. */
  requests: number
  /** Writes applied, in order. */
  readonly writes: Array<WriteRequest>
  /** Refuse every write with this exception code (a device in local override, say). */
  refuseWrites?: number
  /**
   * Asked before a write to an address the device has is applied: an exception code refuses it, as a device refuses
   * a value outside its range with illegal data value (spec §7, code 03); `undefined` applies it.
   */
  checkWrite?: (bank: RegisterBank, request: WriteRequest) => number | undefined
  /** Units whose requests are never answered: a serial device that is dead, behind a gateway that stays quiet. */
  readonly silentUnits: Set<number>
  /** Connections open at once beyond this are closed as soon as they are accepted. */
  maxConnections?: number
  /**
   * A connection that sends nothing for this long is closed, as a device drops a client that vanished (a laptop
   * that went to sleep). Off when left out, as for the bench and the tests.
   */
  idleTimeout?: Duration.Input
  /** Connections open now, and accepted so far (refused ones not counted). */
  open: number
  accepted: number
}

export const makeSimulatorControl = (): SimulatorControl => ({
  silent: false,
  requests: 0,
  writes: [],
  silentUnits: new Set(),
  open: 0,
  accepted: 0
})

/** One device's memory, or a gateway's: one bank per unit id. */
export type SimulatedUnits = RegisterBank | ReadonlyMap<number, RegisterBank>

const bankFor = (units: SimulatedUnits, unitId: number): RegisterBank | undefined =>
  "holding" in units ? units : units.get(unitId)

const readTable = <A>(table: Map<number, A>, address: number, quantity: number): ReadonlyArray<A> | undefined => {
  const values: Array<A> = []
  for (let i = 0; i < quantity; i++) {
    const value = table.get(address + i)
    if (value === undefined) return undefined
    values.push(value)
  }
  return values
}

/** The response frame for one read request. Pure. */
export const answerRead = (bank: RegisterBank, request: ReadRequest): Uint8Array => {
  const refuse = (code: number) =>
    encodeExceptionResponse(request.transactionId, request.unitId, request.functionCode, code)
  if (request.quantity < 1 || request.quantity > maxReadQuantity(request.functionCode)) {
    return refuse(ExceptionCode.IllegalDataValue)
  }
  switch (request.functionCode) {
    case FunctionCode.ReadCoils:
    case FunctionCode.ReadDiscreteInputs: {
      const table = request.functionCode === FunctionCode.ReadCoils ? bank.coil : bank.discrete
      const bits = readTable(table, request.address, request.quantity)
      return bits === undefined ? refuse(ExceptionCode.IllegalDataAddress) : encodeBitResponse(request, bits)
    }
    case FunctionCode.ReadHoldingRegisters:
    case FunctionCode.ReadInputRegisters: {
      const table = request.functionCode === FunctionCode.ReadHoldingRegisters ? bank.holding : bank.input
      const registers = readTable(table, request.address, request.quantity)
      return registers === undefined
        ? refuse(ExceptionCode.IllegalDataAddress)
        : encodeRegisterResponse(request, registers)
    }
  }
}

/**
 * Apply one write to `bank` and return the response frame. Like a device, it
 * refuses an address it does not have, and a value `control.checkWrite`
 * refuses; only coils and holding registers can be written.
 */
export const answerWrite = (
  bank: RegisterBank,
  control: SimulatorControl,
  transactionId: number,
  unitId: number,
  request: WriteRequest
): Uint8Array => {
  const refuse = (code: number) => encodeExceptionResponse(transactionId, unitId, request.functionCode, code)
  if (control.refuseWrites !== undefined) return refuse(control.refuseWrites)
  const known =
    request.functionCode === FunctionCode.WriteSingleCoil
      ? bank.coil.has(request.address)
      : request.functionCode === FunctionCode.WriteSingleRegister
        ? bank.holding.has(request.address)
        : request.values.every((_, index) => bank.holding.has(request.address + index))
  if (!known) return refuse(ExceptionCode.IllegalDataAddress)
  const refusal = control.checkWrite?.(bank, request)
  if (refusal !== undefined) return refuse(refusal)
  switch (request.functionCode) {
    case FunctionCode.WriteSingleCoil:
      bank.coil.set(request.address, request.value)
      break
    case FunctionCode.WriteSingleRegister:
      bank.holding.set(request.address, request.value)
      break
    case FunctionCode.WriteMultipleRegisters:
      request.values.forEach((value, index) => bank.holding.set(request.address + index, value))
  }
  control.writes.push(request)
  return encodeWriteResponse(transactionId, unitId, request)
}

/**
 * The answer to Read Device Identification: the objects from the one asked for as a stream (codes 01 to 03; an id the
 * device does not have starts from the first, spec §6.21), or the one object asked for (code 04), which is illegal
 * data address when the device does not have it.
 */
export const answerDeviceId = (
  bank: RegisterBank,
  request: {
    readonly transactionId: number
    readonly unitId: number
    readonly readDeviceIdCode: number
    readonly objectId: number
  }
): Uint8Array => {
  const { transactionId, unitId, readDeviceIdCode, objectId } = request
  const objects = bank.identification
  const refuse = (code: number) =>
    encodeExceptionResponse(transactionId, unitId, FunctionCode.EncapsulatedInterface, code)
  if (objects === undefined) return refuse(ExceptionCode.IllegalFunction)
  if (readDeviceIdCode === ReadDeviceIdCode.Specific) {
    const one = objects.filter(([id]) => id === objectId)
    return one.length === 0
      ? refuse(ExceptionCode.IllegalDataAddress)
      : encodeDeviceIdResponse(transactionId, unitId, readDeviceIdCode, one)
  }
  if (readDeviceIdCode < ReadDeviceIdCode.Basic || readDeviceIdCode > ReadDeviceIdCode.Extended) {
    return refuse(ExceptionCode.IllegalDataValue)
  }
  // §6.21: a stream gives its category's objects only, basic 0x00 to 0x02, regular to 0x7F, extended the rest.
  const last =
    readDeviceIdCode === ReadDeviceIdCode.Basic ? 0x02 : readDeviceIdCode === ReadDeviceIdCode.Regular ? 0x7f : 0xff
  const from = objects.some(([id]) => id === objectId && id <= last) ? objectId : 0
  return encodeDeviceIdResponse(
    transactionId,
    unitId,
    readDeviceIdCode,
    objects.filter(([id]) => id >= from && id <= last)
  )
}

/** The response to one request, from `bank`: the unit the request names, or none behind a gateway. */
const answer = (decoded: DecodedRequest, bank: RegisterBank | undefined, control: SimulatorControl): Uint8Array => {
  switch (decoded._tag) {
    case "Unsupported":
      return encodeExceptionResponse(
        decoded.transactionId,
        decoded.unitId,
        decoded.functionCode,
        ExceptionCode.IllegalFunction
      )
    case "Read":
      return bank === undefined
        ? encodeExceptionResponse(
            decoded.request.transactionId,
            decoded.request.unitId,
            decoded.request.functionCode,
            ExceptionCode.GatewayTargetFailedToRespond
          )
        : answerRead(bank, decoded.request)
    case "Write":
      return bank === undefined
        ? encodeExceptionResponse(
            decoded.transactionId,
            decoded.unitId,
            decoded.request.functionCode,
            ExceptionCode.GatewayTargetFailedToRespond
          )
        : answerWrite(bank, control, decoded.transactionId, decoded.unitId, decoded.request)
    case "DeviceId":
      return bank === undefined
        ? encodeExceptionResponse(
            decoded.transactionId,
            decoded.unitId,
            FunctionCode.EncapsulatedInterface,
            ExceptionCode.GatewayTargetFailedToRespond
          )
        : answerDeviceId(bank, decoded)
  }
}

const serveConnection = (units: SimulatedUnits, control: SimulatorControl) =>
  Effect.fnUntraced(
    function* (socket: Socket.Socket) {
      // A gateway out of connection slots: accept, then reset the connection at once.
      if (control.maxConnections !== undefined && control.open >= control.maxConnections) {
        const net = yield* Effect.serviceOption(NodeSocket.NetSocket)
        if (Option.isSome(net)) net.value.destroy()
        // Elsewhere (an in-memory network), close it the portable way: end the socket's writer.
        else {
          const closing = yield* socket.writer
          yield* closing.write(new Socket.CloseEvent())
        }
        return
      }
      const writer = yield* socket.writer
      control.open++
      control.accepted++
      yield* Effect.addFinalizer(() => Effect.sync(() => control.open--))
      const { pull } = yield* socket.reader
      let buffer: Uint8Array = new Uint8Array(0)
      // A silent client is let go after `idleTimeout`, so a device that runs for days does not keep its socket.
      const next =
        control.idleTimeout === undefined ? Effect.asSome(pull) : Effect.timeoutOption(pull, control.idleTimeout)
      while (true) {
        const chunks = yield* next
        if (Option.isNone(chunks)) return
        buffer = appendChunks(buffer, chunks.value)
        let split = takeFrame(buffer)
        while (split._tag === "Frame") {
          buffer = split.rest
          control.requests++
          const decoded = yield* decodeRequest(split.frame)
          const unitId = decoded._tag === "Read" ? decoded.request.unitId : decoded.unitId
          const bank = bankFor(units, unitId)
          if (!control.silent && !control.silentUnits.has(unitId)) {
            yield* writer.write(answer(decoded, bank, control))
          }
          split = takeFrame(buffer)
        }
        // A real device drops a connection it cannot parse; so does the simulator.
        if (split._tag === "Invalid") return
      }
    },
    Effect.scoped,
    // The peer closing the connection, or a request too garbled to answer, ends this connection only.
    Effect.catchTags({ SocketError: () => Effect.void, ModbusFrameError: () => Effect.void })
  )

/** Serve one bank, or one per unit id, on `server` until the surrounding scope closes. */
export const serveModbus = (
  server: SocketServer.SocketServer["Service"],
  units: SimulatedUnits,
  control: SimulatorControl = makeSimulatorControl()
): Effect.Effect<never, SocketServer.SocketServerError> => server.run(serveConnection(units, control))
