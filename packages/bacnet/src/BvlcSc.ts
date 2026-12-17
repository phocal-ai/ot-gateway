/**
 * BACnet Secure Connect virtual link control, BVLC-SC (ASHRAE 135-2020, Annex AB.2). Every BACnet/SC message is one
 * binary WebSocket message that starts with this header:
 *
 *     function (1) | control flags (1) | message id (2)
 *     | originating VMAC (6, optional) | destination VMAC (6, optional)
 *     | destination options (optional) | data options (optional) | payload
 *
 * Pure functions over bytes. A message that cannot be read decodes to a `BvlcScError` with the error class and code
 * the standard gives for it (AB.3.1.5, and the clarifications of EA-001-4), so the connection that received it can
 * answer a unicast message with a BVLC-Result NAK that says why. An error without a code is discarded silently.
 */
import { Result, Schema } from "effect"
import { BacnetEncodeError, Writer } from "./Encoding.ts"

/** BVLC-SC functions (AB.2.1). */
export const BvlcScFunction = {
  Result: 0x00,
  EncapsulatedNpdu: 0x01,
  AddressResolution: 0x02,
  AddressResolutionAck: 0x03,
  Advertisement: 0x04,
  AdvertisementSolicitation: 0x05,
  ConnectRequest: 0x06,
  ConnectAccept: 0x07,
  DisconnectRequest: 0x08,
  DisconnectAck: 0x09,
  HeartbeatRequest: 0x0a,
  HeartbeatAck: 0x0b,
  ProprietaryMessage: 0x0c
} as const

/** Control flags (AB.2.2): which optional header parts follow the message id. Bits 7 to 4 are reserved. */
const Control = { DataOptions: 0x01, DestinationOptions: 0x02, Destination: 0x04, Origin: 0x08 } as const

/** Header option marker bits (AB.2.3). */
const Marker = { More: 0x80, MustUnderstand: 0x40, HasData: 0x20, Type: 0x1f } as const

/** Header option types (AB.2.3.1, AB.2.3.2). */
export const BvlcScOptionType = { SecurePath: 1, Proprietary: 31 } as const

/** The WebSocket subprotocols of a hub connection and of a direct connection (AB.7.1). */
export const BvlcScSubprotocol = { Hub: "hub.bsc.bacnet.org", Direct: "dc.bsc.bacnet.org" } as const

/** The error class of every BVLC-SC error but one (clause 18). */
export const ErrorClassCommunication = 7

/** The error codes of the BACnet/SC data link (clause 18.7, Annex AB). */
export const BvlcScErrorCode = {
  "inconsistent-parameters": 7,
  "parameter-out-of-range": 80,
  "bvlc-function-unknown": 143,
  "bvlc-proprietary-function-unknown": 144,
  "header-encoding-error": 145,
  "header-not-understood": 146,
  "message-incomplete": 147,
  "not-a-bacnet-sc-hub": 148,
  "payload-expected": 149,
  "unexpected-data": 150,
  "node-duplicate-vmac": 151
} as const

export const VMAC_LENGTH = 6
export const UUID_LENGTH = 16

/** The Local Broadcast VMAC (AB.1.5.2): a message to it reaches every node of the network. */
export const BROADCAST_VMAC: Uint8Array = Uint8Array.of(0xff, 0xff, 0xff, 0xff, 0xff, 0xff)

/** One header option (AB.2.3). `data` is absent when the option carries none; a proprietary one's starts with its vendor id. */
export interface BvlcScOption {
  readonly type: number
  readonly mustUnderstand: boolean
  readonly data?: Uint8Array
}

/** Hub connection status of an Advertisement (AB.2.8). */
export const HubConnectionStatus = { None: 0, Primary: 1, Failover: 2 } as const

export type BvlcScBody =
  | {
      readonly _tag: "Result"
      /** The function of the message this answers. */
      readonly forFunction: number
      /** Absent for an ACK. */
      readonly nak?: {
        readonly errorHeaderMarker: number
        readonly errorClass: number
        readonly errorCode: number
        readonly details: string
      }
    }
  | { readonly _tag: "EncapsulatedNpdu"; readonly npdu: Uint8Array }
  | { readonly _tag: "AddressResolution" }
  | { readonly _tag: "AddressResolutionAck"; readonly uris: ReadonlyArray<string> }
  | {
      readonly _tag: "Advertisement"
      readonly hubConnection: number
      readonly acceptsDirectConnections: boolean
      readonly maxBvlcLength: number
      readonly maxNpduLength: number
    }
  | { readonly _tag: "AdvertisementSolicitation" }
  | {
      readonly _tag: "ConnectRequest" | "ConnectAccept"
      readonly vmac: Uint8Array
      readonly uuid: Uint8Array
      readonly maxBvlcLength: number
      readonly maxNpduLength: number
    }
  | { readonly _tag: "DisconnectRequest" | "DisconnectAck" | "HeartbeatRequest" | "HeartbeatAck" }
  | {
      readonly _tag: "ProprietaryMessage"
      readonly vendorId: number
      readonly proprietaryFunction: number
      readonly data: Uint8Array
    }

export interface BvlcScMessage {
  readonly messageId: number
  readonly origin?: Uint8Array
  readonly destination?: Uint8Array
  readonly destinationOptions?: ReadonlyArray<BvlcScOption>
  readonly dataOptions?: ReadonlyArray<BvlcScOption>
  readonly body: BvlcScBody
}

/**
 * A message that cannot be read. With `errorCode`, the receiver of a unicast message answers it with a BVLC-Result
 * NAK for `function` and `messageId` (AB.3.1.5); without one, it is dropped without a word (fewer than four octets).
 * `answerWithNak` says which.
 */
export class BvlcScError extends Schema.TaggedError<BvlcScError>()("BvlcScError", {
  message: Schema.String,
  errorClass: Schema.optionalKey(Schema.Number),
  errorCode: Schema.optionalKey(Schema.Number),
  function: Schema.optionalKey(Schema.Number),
  messageId: Schema.optionalKey(Schema.Number),
  /** Whether the message had a destination other than the Local Broadcast VMAC, or none: only those get a NAK. */
  unicast: Schema.optionalKey(Schema.Boolean),
  /** The sender, when the header named it: a NAK forwarded by a hub goes back there. */
  origin: Schema.optionalKey(Schema.Uint8Array)
}) {}

/**
 * Whether a message that could not be read gets a NAK (AB.3.1.5): only a unicast one with an error code, and never
 * a BVLC-Result, so two nodes cannot answer each other's NAKs for ever.
 */
export const answerWithNak = (error: BvlcScError): boolean =>
  error.errorCode !== undefined && error.unicast === true && error.function !== BvlcScFunction.Result

const functionTags: ReadonlyArray<BvlcScBody["_tag"]> = [
  "Result",
  "EncapsulatedNpdu",
  "AddressResolution",
  "AddressResolutionAck",
  "Advertisement",
  "AdvertisementSolicitation",
  "ConnectRequest",
  "ConnectAccept",
  "DisconnectRequest",
  "DisconnectAck",
  "HeartbeatRequest",
  "HeartbeatAck",
  "ProprietaryMessage"
]

/** The function number of a body. */
export const bvlcScFunctionOf = (body: BvlcScBody): number => functionTags.indexOf(body._tag)

/** A function's name for a log line: `Connect-Request`, or `0x2a` for one the standard does not have. */
export const bvlcScFunctionName = (fn: number): string => {
  const tag = functionTags[fn]
  if (tag === undefined) return `0x${fn.toString(16).padStart(2, "0")}`
  if (tag === "Result") return "BVLC-Result"
  return tag
    .replace(/(?<=[a-z])(?=[A-Z])/g, "-")
    .replace("Npdu", "NPDU")
    .replace(/Ack$/, "ACK")
}

/** A VMAC as a person reads it: `02:4f:1c:00:9a:07`. */
export const formatVmac = (vmac: Uint8Array): string =>
  Array.from(vmac, (byte) => byte.toString(16).padStart(2, "0")).join(":")

export const isBroadcastVmac = (vmac: Uint8Array): boolean =>
  vmac.length === VMAC_LENGTH && vmac.every((b) => b === 0xff)

// --- Encoding ----------------------------------------------------------------

const refuse = (message: string): never => {
  throw new BacnetEncodeError({ message })
}

const checkLength = (what: string, bytes: Uint8Array, length: number) => {
  if (bytes.length !== length) refuse(`${what} is ${bytes.length} bytes, not ${length}`)
}

const checkU16 = (what: string, value: number) => {
  if (!Number.isInteger(value) || value < 0 || value > 0xff_ff) refuse(`${what} ${value} is not 0 to 65535`)
}

const checkByte = (what: string, value: number) => {
  if (!Number.isInteger(value) || value < 0 || value > 0xff) refuse(`${what} ${value} is not 0 to 255`)
}

/** The checks `readOptions` makes, so nothing is written that a receiver must refuse. */
const writeOptions = (writer: Writer, options: ReadonlyArray<BvlcScOption>, destination: boolean) => {
  options.forEach((option, index) => {
    if (!Number.isInteger(option.type) || option.type < 1 || option.type > Marker.Type) {
      refuse(`header option type ${option.type} is not 1 to 31`)
    }
    if (option.type === BvlcScOptionType.SecurePath && (destination || option.data !== undefined)) {
      refuse("a Secure Path option is a data option without data (AB.2.3.1)")
    }
    if (option.type === BvlcScOptionType.Proprietary && (option.data === undefined || option.data.length < 3)) {
      refuse("a proprietary header option starts with its vendor id and type (AB.2.3.2)")
    }
    const more = index < options.length - 1
    writer.byte(
      (more ? Marker.More : 0) |
        (option.mustUnderstand ? Marker.MustUnderstand : 0) |
        (option.data === undefined ? 0 : Marker.HasData) |
        option.type
    )
    if (option.data !== undefined) {
      checkU16("header option length", option.data.length)
      writer.u16(option.data.length).bytes(option.data)
    }
  })
}

const encoder = new TextEncoder()

/**
 * A message's bytes. Throws `BacnetEncodeError` for what the format cannot carry (a VMAC that is not 6 bytes, a
 * length above 65535); `tryEncode` turns that into a `Result`.
 */
export const encodeBvlcSc = (message: BvlcScMessage): Uint8Array => {
  checkU16("message id", message.messageId)
  const destinationOptions = message.destinationOptions ?? []
  const dataOptions = message.dataOptions ?? []
  const writer = new Writer()
  writer
    .byte(bvlcScFunctionOf(message.body))
    .byte(
      (message.origin === undefined ? 0 : Control.Origin) |
        (message.destination === undefined ? 0 : Control.Destination) |
        (destinationOptions.length === 0 ? 0 : Control.DestinationOptions) |
        (dataOptions.length === 0 ? 0 : Control.DataOptions)
    )
    .u16(message.messageId)
  if (message.origin !== undefined) {
    checkLength("originating VMAC", message.origin, VMAC_LENGTH)
    writer.bytes(message.origin)
  }
  if (message.destination !== undefined) {
    checkLength("destination VMAC", message.destination, VMAC_LENGTH)
    writer.bytes(message.destination)
  }
  writeOptions(writer, destinationOptions, true)
  writeOptions(writer, dataOptions, false)
  const body = message.body
  if (dataOptions.length > 0 && body._tag !== "EncapsulatedNpdu") refuse(`${body._tag} with data options`)
  if (
    (message.origin !== undefined || message.destination !== undefined) &&
    /^(Connect|Disconnect|Heartbeat)/.test(body._tag)
  ) {
    refuse(`${body._tag} belongs to one connection and carries no VMAC`)
  }
  switch (body._tag) {
    case "Result":
      // A NAK may answer a function this node does not know (AB.3.1.5), so it carries any octet; an ACK only a known one.
      if (
        !Number.isInteger(body.forFunction) ||
        body.forFunction < 0 ||
        body.forFunction > (body.nak === undefined ? BvlcScFunction.ProprietaryMessage : 0xff)
      ) {
        refuse(`BVLC-Result for function ${body.forFunction}`)
      }
      writer.byte(body.forFunction).byte(body.nak === undefined ? 0 : 1)
      if (body.nak !== undefined) {
        checkByte("error header marker", body.nak.errorHeaderMarker)
        checkU16("error class", body.nak.errorClass)
        checkU16("error code", body.nak.errorCode)
        writer
          .byte(body.nak.errorHeaderMarker)
          .u16(body.nak.errorClass)
          .u16(body.nak.errorCode)
          .bytes(encoder.encode(body.nak.details))
      }
      break
    case "EncapsulatedNpdu":
      writer.bytes(body.npdu)
      break
    case "AddressResolutionAck":
      writer.bytes(encoder.encode(body.uris.join(" ")))
      break
    case "Advertisement":
      if (![0, 1, 2].includes(body.hubConnection)) refuse(`hub connection status ${body.hubConnection}`)
      checkU16("maximum BVLC length", body.maxBvlcLength)
      checkU16("maximum NPDU length", body.maxNpduLength)
      writer
        .byte(body.hubConnection)
        .byte(body.acceptsDirectConnections ? 1 : 0)
        .u16(body.maxBvlcLength)
        .u16(body.maxNpduLength)
      break
    case "ConnectRequest":
    case "ConnectAccept":
      checkLength("VMAC", body.vmac, VMAC_LENGTH)
      checkLength("device UUID", body.uuid, UUID_LENGTH)
      checkU16("maximum BVLC length", body.maxBvlcLength)
      checkU16("maximum NPDU length", body.maxNpduLength)
      writer.bytes(body.vmac).bytes(body.uuid).u16(body.maxBvlcLength).u16(body.maxNpduLength)
      break
    case "ProprietaryMessage":
      checkU16("vendor id", body.vendorId)
      checkByte("proprietary function", body.proprietaryFunction)
      writer.u16(body.vendorId).byte(body.proprietaryFunction).bytes(body.data)
      break
    case "AddressResolution":
    case "AdvertisementSolicitation":
    case "DisconnectRequest":
    case "DisconnectAck":
    case "HeartbeatRequest":
    case "HeartbeatAck":
      break
  }
  return writer.toBytes()
}

/**
 * A BVLC-Result NAK that answers `to` (AB.2.4): what a node sends back for a unicast message it cannot take. It goes
 * to the message's origin when the message named one, so a hub can route it. `errorHeaderMarker` is the marker of
 * the option not understood (`headerMarkerOf`) for `header-not-understood`, and 0 otherwise.
 */
export const nakFor = (
  to: { readonly function: number; readonly messageId: number; readonly origin?: Uint8Array | undefined },
  errorCode: number,
  details: string,
  options: { readonly errorClass?: number; readonly errorHeaderMarker?: number } = {}
): BvlcScMessage => ({
  messageId: to.messageId,
  ...(to.origin === undefined ? {} : { destination: to.origin }),
  body: {
    _tag: "Result",
    forFunction: to.function,
    nak: {
      errorHeaderMarker: options.errorHeaderMarker ?? 0,
      errorClass: options.errorClass ?? ErrorClassCommunication,
      errorCode,
      details
    }
  }
})

/** An option's header marker (AB.2.3) without the More flag: what a NAK of `header-not-understood` names. */
export const headerMarkerOf = (option: BvlcScOption): number =>
  (option.mustUnderstand ? Marker.MustUnderstand : 0) | (option.data === undefined ? 0 : Marker.HasData) | option.type

// --- Decoding ----------------------------------------------------------------

/** Thrown inside `decodeBvlcSc` and caught there: every decoding failure leaves as a `Result`. */
class Failure {
  readonly code: number | undefined
  readonly message: string
  constructor(code: number | undefined, message: string) {
    this.code = code
    this.message = message
  }
}

const fail = (code: keyof typeof BvlcScErrorCode, message: string): never => {
  throw new Failure(BvlcScErrorCode[code], message)
}

const decoder = new TextDecoder("utf-8", { fatal: true })

const utf8 = (bytes: Uint8Array, what: string): string => {
  try {
    return decoder.decode(bytes)
  } catch {
    return fail("inconsistent-parameters", `${what} is not UTF-8`)
  }
}

const u16At = (bytes: Uint8Array, at: number) => ((bytes[at] ?? 0) << 8) | (bytes[at + 1] ?? 0)

/** The header options from `at` (AB.2.3), and where they end. */
const readOptions = (
  bytes: Uint8Array,
  at: number,
  destination: boolean
): { readonly options: ReadonlyArray<BvlcScOption>; readonly end: number } => {
  const options: Array<BvlcScOption> = []
  let offset = at
  while (true) {
    const marker = bytes[offset]
    if (marker === undefined) return fail("message-incomplete", "header options end before their last option")
    offset += 1
    const type = marker & Marker.Type
    const mustUnderstand = (marker & Marker.MustUnderstand) !== 0
    if (type === BvlcScOptionType.SecurePath && destination) {
      fail("header-encoding-error", "a Secure Path option among the destination options (AB.2.3.1)")
    }
    if (type === BvlcScOptionType.SecurePath && (marker & Marker.HasData) !== 0) {
      fail("header-encoding-error", "a Secure Path option with data (AB.2.3.1)")
    }
    if (type === BvlcScOptionType.Proprietary && (marker & Marker.HasData) === 0) {
      fail("header-encoding-error", "a proprietary header option without data (AB.2.3.2)")
    }
    if ((marker & Marker.HasData) === 0) {
      options.push({ type, mustUnderstand })
    } else {
      if (offset + 2 > bytes.length) fail("message-incomplete", "a header option ends before its length")
      const length = u16At(bytes, offset)
      offset += 2
      if (offset + length > bytes.length) fail("message-incomplete", `a header option of ${length} bytes is cut off`)
      if (type === BvlcScOptionType.Proprietary && length < 3) {
        fail("header-encoding-error", "a proprietary header option shorter than its vendor id and type (AB.2.3.2)")
      }
      options.push({ type, mustUnderstand, data: bytes.subarray(offset, offset + length) })
      offset += length
    }
    if ((marker & Marker.More) === 0) return { options, end: offset }
  }
}

const noPayload = (payload: Uint8Array, name: string) => {
  if (payload.length > 0) fail("unexpected-data", `${name} with ${payload.length} bytes of payload`)
}

const exactly = (payload: Uint8Array, length: number, name: string) => {
  if (payload.length < length) fail("message-incomplete", `${name} of ${payload.length} bytes, not ${length}`)
  if (payload.length > length) fail("unexpected-data", `${name} of ${payload.length} bytes, not ${length}`)
}

const decodeBody = (
  fn: number,
  payload: Uint8Array,
  header: { readonly addressed: boolean; readonly dataOptions: boolean }
): BvlcScBody => {
  const name = bvlcScFunctionName(fn)
  // Only an Encapsulated-NPDU carries data options (AB.2.3: they belong to the NPDU).
  if (header.dataOptions && fn !== BvlcScFunction.EncapsulatedNpdu) {
    fail("inconsistent-parameters", `${name} with data options`)
  }
  switch (fn) {
    case BvlcScFunction.Result: {
      if (payload.length === 0) return fail("payload-expected", "BVLC-Result without a payload")
      if (payload.length < 2) return fail("message-incomplete", "BVLC-Result without its result code")
      const forFunction = payload[0] ?? 0
      const code = payload[1]
      if (forFunction > BvlcScFunction.ProprietaryMessage) {
        fail("parameter-out-of-range", `BVLC-Result for unknown function ${bvlcScFunctionName(forFunction)}`)
      }
      if (code === 0) {
        noPayload(payload.subarray(2), "BVLC-Result ACK")
        return { _tag: "Result", forFunction }
      }
      if (code !== 1) return fail("parameter-out-of-range", `BVLC-Result code ${code}, not 0 (ACK) or 1 (NAK)`)
      if (payload.length < 7) return fail("message-incomplete", "BVLC-Result NAK without its error class and code")
      return {
        _tag: "Result",
        forFunction,
        nak: {
          errorHeaderMarker: payload[2] ?? 0,
          errorClass: u16At(payload, 3),
          errorCode: u16At(payload, 5),
          details: utf8(payload.subarray(7), "BVLC-Result error details")
        }
      }
    }
    case BvlcScFunction.EncapsulatedNpdu:
      if (payload.length === 0) return fail("payload-expected", "Encapsulated-NPDU without an NPDU")
      return { _tag: "EncapsulatedNpdu", npdu: payload }
    case BvlcScFunction.AddressResolution:
      noPayload(payload, name)
      return { _tag: "AddressResolution" }
    case BvlcScFunction.AddressResolutionAck: {
      const text = utf8(payload, "Address-Resolution-ACK URIs")
      return { _tag: "AddressResolutionAck", uris: text.split(" ").filter((uri) => uri !== "") }
    }
    case BvlcScFunction.Advertisement: {
      if (payload.length === 0) return fail("payload-expected", "Advertisement without a payload")
      exactly(payload, 6, name)
      const hubConnection = payload[0] ?? 0
      const direct = payload[1] ?? 0
      if (hubConnection > HubConnectionStatus.Failover) {
        fail("parameter-out-of-range", `Advertisement hub connection status ${hubConnection}`)
      }
      if (direct > 1) fail("parameter-out-of-range", `Advertisement direct connection support ${direct}`)
      return {
        _tag: "Advertisement",
        hubConnection,
        acceptsDirectConnections: direct === 1,
        maxBvlcLength: u16At(payload, 2),
        maxNpduLength: u16At(payload, 4)
      }
    }
    case BvlcScFunction.AdvertisementSolicitation:
      noPayload(payload, name)
      return { _tag: "AdvertisementSolicitation" }
    case BvlcScFunction.ConnectRequest:
    case BvlcScFunction.ConnectAccept:
    case BvlcScFunction.DisconnectRequest:
    case BvlcScFunction.DisconnectAck:
    case BvlcScFunction.HeartbeatRequest:
    case BvlcScFunction.HeartbeatAck: {
      // These belong to one connection, never forwarded, so they carry no address (AB.2.10 to AB.2.15).
      if (header.addressed) fail("header-encoding-error", `${name} with a VMAC in its header`)
      if (fn === BvlcScFunction.ConnectRequest || fn === BvlcScFunction.ConnectAccept) {
        if (payload.length === 0) return fail("payload-expected", `${name} without a payload`)
        exactly(payload, VMAC_LENGTH + UUID_LENGTH + 4, name)
        return {
          _tag: fn === BvlcScFunction.ConnectRequest ? "ConnectRequest" : "ConnectAccept",
          vmac: payload.slice(0, VMAC_LENGTH),
          uuid: payload.slice(VMAC_LENGTH, VMAC_LENGTH + UUID_LENGTH),
          maxBvlcLength: u16At(payload, VMAC_LENGTH + UUID_LENGTH),
          maxNpduLength: u16At(payload, VMAC_LENGTH + UUID_LENGTH + 2)
        }
      }
      noPayload(payload, name)
      const tag = functionTags[fn]
      return tag === "DisconnectRequest" || tag === "DisconnectAck" || tag === "HeartbeatRequest"
        ? { _tag: tag }
        : { _tag: "HeartbeatAck" }
    }
    case BvlcScFunction.ProprietaryMessage:
      if (payload.length === 0) return fail("payload-expected", "Proprietary-Message without a payload")
      if (payload.length < 3)
        return fail("message-incomplete", "Proprietary-Message without its vendor id and function")
      return {
        _tag: "ProprietaryMessage",
        vendorId: u16At(payload, 0),
        proprietaryFunction: payload[2] ?? 0,
        data: payload.subarray(3)
      }
    default:
      return fail("bvlc-function-unknown", `unknown BVLC-SC function ${name}`)
  }
}

/** Read one BVLC-SC message: one whole binary WebSocket message. */
export const decodeBvlcSc = (bytes: Uint8Array): Result.Result<BvlcScMessage, BvlcScError> => {
  // Fewer than four octets: discarded, never answered (EA-001-4).
  if (bytes.length < 4) return Result.fail(new BvlcScError({ message: `a BVLC-SC message of ${bytes.length} bytes` }))
  const fn = bytes[0] ?? 0
  const flags = bytes[1] ?? 0
  const messageId = u16At(bytes, 2)
  let offset = 4
  let origin: Uint8Array | undefined
  let destination: Uint8Array | undefined
  let unicast = true
  try {
    if ((flags & Control.Origin) !== 0) {
      if (offset + VMAC_LENGTH > bytes.length) fail("message-incomplete", "the originating VMAC is cut off")
      origin = bytes.slice(offset, offset + VMAC_LENGTH)
      offset += VMAC_LENGTH
    }
    if ((flags & Control.Destination) !== 0) {
      if (offset + VMAC_LENGTH > bytes.length) fail("message-incomplete", "the destination VMAC is cut off")
      destination = bytes.slice(offset, offset + VMAC_LENGTH)
      offset += VMAC_LENGTH
      unicast = !isBroadcastVmac(destination)
    }
    // After the addresses, so an unknown function in a broadcast is dropped rather than answered (AB.3.1.5).
    if (fn > BvlcScFunction.ProprietaryMessage)
      fail("bvlc-function-unknown", `unknown BVLC-SC function ${bvlcScFunctionName(fn)}`)
    let destinationOptions: ReadonlyArray<BvlcScOption> | undefined
    let dataOptions: ReadonlyArray<BvlcScOption> | undefined
    if ((flags & Control.DestinationOptions) !== 0) {
      const read = readOptions(bytes, offset, true)
      destinationOptions = read.options
      offset = read.end
    }
    if ((flags & Control.DataOptions) !== 0) {
      const read = readOptions(bytes, offset, false)
      dataOptions = read.options
      offset = read.end
    }
    const body = decodeBody(fn, bytes.subarray(offset), {
      addressed: origin !== undefined || destination !== undefined,
      dataOptions: dataOptions !== undefined
    })
    return Result.succeed({
      messageId,
      ...(origin === undefined ? {} : { origin }),
      ...(destination === undefined ? {} : { destination }),
      ...(destinationOptions === undefined ? {} : { destinationOptions }),
      ...(dataOptions === undefined ? {} : { dataOptions }),
      body
    })
  } catch (error) {
    if (!(error instanceof Failure)) throw error
    return Result.fail(
      new BvlcScError({
        message: error.message,
        ...(error.code === undefined ? {} : { errorClass: ErrorClassCommunication, errorCode: error.code }),
        function: fn,
        messageId,
        unicast,
        ...(origin === undefined ? {} : { origin })
      })
    )
  }
}

/**
 * The first option a receiver must understand and does not (AB.2.3): it then drops the message, and answers a
 * unicast one with a NAK of `header-not-understood`. `understood` holds the option types the receiver processes.
 */
export const optionNotUnderstood = (
  message: Pick<BvlcScMessage, "destinationOptions" | "dataOptions">,
  understood: ReadonlySet<number>
): BvlcScOption | undefined =>
  [...(message.destinationOptions ?? []), ...(message.dataOptions ?? [])].find(
    (option) => option.mustUnderstand && !understood.has(option.type)
  )
