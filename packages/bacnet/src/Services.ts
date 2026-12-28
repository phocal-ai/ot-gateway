/**
 * Service parameters for the services a gateway needs to discover devices
 * and read them (ASHRAE 135, clause 21 for the ASN.1 productions):
 *
 * - Who-Is and I-Am (clause 16.10)
 * - ReadProperty (clause 15.5)
 * - ReadPropertyMultiple (clause 15.7)
 * - WriteProperty (clause 15.9), with a priority for commandable properties
 * - SubscribeCOV and the COV notifications (clauses 13.14, 13.6 and 13.7)
 * - the Error PDU's error class and code (clause 18)
 *
 * Each pair works on the bytes after the service choice in the APDU.
 */
import type { Result } from "effect"
import {
  type BacnetCodecError,
  type BacnetValue,
  decodeWith,
  type ObjectId,
  type Reader,
  MAX_INSTANCE,
  writeClosing,
  writeContextBoolean,
  writeContextObjectId,
  writeContextUnsigned,
  writeOpening,
  Writer,
  writeValue
} from "./Encoding.ts"

// --- Who-Is / I-Am -------------------------------------------------------------

/** Who-Is, optionally limited to device instances `low` to `high` (both or neither). */
export interface WhoIs {
  readonly range?: { readonly low: number; readonly high: number }
}

export const encodeWhoIs = (whoIs: WhoIs): Uint8Array => {
  const writer = new Writer()
  if (whoIs.range !== undefined) {
    // Device instances, 0 to 4,194,303 (clause 16.10.1.1.1).
    writeContextUnsigned(writer, 0, whoIs.range.low, MAX_INSTANCE)
    writeContextUnsigned(writer, 1, whoIs.range.high, MAX_INSTANCE)
  }
  return writer.toBytes()
}

export const decodeWhoIs = (body: Uint8Array): Result.Result<WhoIs, BacnetCodecError> =>
  decodeWith(body, (reader): WhoIs => {
    if (reader.remaining === 0) return {}
    const low = reader.contextUnsigned(0)
    const high = reader.contextUnsigned(1)
    return { range: { low, high } }
  })

/** Whether a Who-Is asks for device `instance`. */
export const whoIsMatches = (whoIs: WhoIs, instance: number) =>
  whoIs.range === undefined || (instance >= whoIs.range.low && instance <= whoIs.range.high)

export interface IAm {
  /** The device object, so its type is always `device` (8). */
  readonly device: ObjectId
  readonly maxApdu: number
  /** BACnetSegmentation, see `Segmentation`. */
  readonly segmentation: number
  readonly vendorId: number
}

export const encodeIAm = (iAm: IAm): Uint8Array => {
  const writer = new Writer()
  writeValue(writer, { type: "object-identifier", value: iAm.device })
  writeValue(writer, { type: "unsigned", value: iAm.maxApdu })
  writeValue(writer, { type: "enumerated", value: iAm.segmentation })
  writeValue(writer, { type: "unsigned", value: iAm.vendorId })
  return writer.toBytes()
}

export const decodeIAm = (body: Uint8Array): Result.Result<IAm, BacnetCodecError> =>
  decodeWith(body, (reader) => ({
    device: reader.applicationObjectId(),
    maxApdu: reader.applicationUnsigned(),
    segmentation: reader.applicationEnumerated(),
    vendorId: reader.applicationUnsigned()
  }))

// --- ReadProperty ----------------------------------------------------------------

export interface PropertyReference {
  readonly property: number
  /** An element of an array property; absent for the whole property. */
  readonly arrayIndex?: number
}

export interface ReadPropertyRequest extends PropertyReference {
  readonly object: ObjectId
}

export interface ReadPropertyAck extends ReadPropertyRequest {
  readonly values: ReadonlyArray<BacnetValue>
}

const writeReference = (writer: Writer, reference: PropertyReference, firstTag: number) => {
  writeContextUnsigned(writer, firstTag, reference.property)
  if (reference.arrayIndex !== undefined) writeContextUnsigned(writer, firstTag + 1, reference.arrayIndex)
}

const readReference = (reader: Reader, firstTag: number): PropertyReference => {
  const property = readUnsigned32(reader, firstTag)
  return reader.peekContext(firstTag + 1)
    ? { property, arrayIndex: readUnsigned32(reader, firstTag + 1) }
    : { property }
}

/** An Unsigned32 (clause 21): a property or process identifier, an array index, a lifetime. */
const readUnsigned32 = (reader: Reader, tagNumber: number) => {
  const value = reader.contextUnsigned(tagNumber)
  return value <= 0xffffffff ? value : reader.fail(`context tag ${tagNumber}: ${value} does not fit in 32 bits`)
}

/** The values between opening and closing tag `tagNumber`. */
const readValuesIn = (reader: Reader, tagNumber: number): ReadonlyArray<BacnetValue> => {
  reader.opening(tagNumber)
  const values: Array<BacnetValue> = []
  while (!reader.peekContext(tagNumber, "closing")) {
    if (reader.remaining === 0) reader.fail(`opening tag ${tagNumber} is never closed`)
    values.push(reader.value())
  }
  reader.closing(tagNumber)
  return values
}

const writeValuesIn = (writer: Writer, tagNumber: number, values: ReadonlyArray<BacnetValue>) => {
  writeOpening(writer, tagNumber)
  for (const value of values) writeValue(writer, value)
  writeClosing(writer, tagNumber)
}

export const encodeReadProperty = (request: ReadPropertyRequest): Uint8Array => {
  const writer = new Writer()
  writeContextObjectId(writer, 0, request.object)
  writeReference(writer, request, 1)
  return writer.toBytes()
}

export const decodeReadProperty = (body: Uint8Array): Result.Result<ReadPropertyRequest, BacnetCodecError> =>
  decodeWith(body, (reader) => {
    const object = reader.contextObjectId(0)
    return { object, ...readReference(reader, 1) }
  })

export const encodeReadPropertyAck = (ack: ReadPropertyAck): Uint8Array => {
  const writer = new Writer()
  writeContextObjectId(writer, 0, ack.object)
  writeReference(writer, ack, 1)
  writeValuesIn(writer, 3, ack.values)
  return writer.toBytes()
}

export const decodeReadPropertyAck = (body: Uint8Array): Result.Result<ReadPropertyAck, BacnetCodecError> =>
  decodeWith(body, (reader) => {
    const object = reader.contextObjectId(0)
    const reference = readReference(reader, 1)
    return { object, ...reference, values: readValuesIn(reader, 3) }
  })

// --- WriteProperty -----------------------------------------------------------------

/**
 * WriteProperty (clause 15.9). For a commandable property (an output's
 * present value, clause 19.2) `priority` picks the slot of the priority
 * array, 1 (highest) to 16, and a Null value relinquishes that slot. The
 * answer is a SimpleACK.
 */
export interface WritePropertyRequest extends ReadPropertyRequest {
  readonly value: BacnetValue
  readonly priority?: number
}

export const encodeWriteProperty = (request: WritePropertyRequest): Uint8Array => {
  const writer = new Writer()
  writeContextObjectId(writer, 0, request.object)
  writeReference(writer, request, 1)
  writeValuesIn(writer, 3, [request.value])
  if (request.priority !== undefined) writeContextUnsigned(writer, 4, request.priority)
  return writer.toBytes()
}

export const decodeWriteProperty = (body: Uint8Array): Result.Result<WritePropertyRequest, BacnetCodecError> =>
  decodeWith(body, (reader) => {
    const object = reader.contextObjectId(0)
    const reference = readReference(reader, 1)
    const [value, ...extra] = readValuesIn(reader, 3)
    if (value === undefined || extra.length > 0) reader.fail("WriteProperty must carry exactly one value")
    const priority = reader.peekContext(4) ? reader.contextUnsigned(4) : undefined
    if (priority !== undefined && (priority < 1 || priority > 16)) reader.fail(`priority ${priority} is not 1 to 16`)
    return { object, ...reference, value: value ?? { type: "null" }, ...(priority === undefined ? {} : { priority }) }
  })

// --- ReadPropertyMultiple ----------------------------------------------------------

export interface ReadAccessSpecification {
  readonly object: ObjectId
  readonly properties: ReadonlyArray<PropertyReference>
}

/** What one property read returned: its values, or why it could not be read. */
export type PropertyResult = PropertyReference &
  (
    | { readonly _tag: "Value"; readonly values: ReadonlyArray<BacnetValue> }
    | { readonly _tag: "Error"; readonly errorClass: number; readonly errorCode: number }
  )

export interface ReadAccessResult {
  readonly object: ObjectId
  readonly results: ReadonlyArray<PropertyResult>
}

export const encodeReadPropertyMultiple = (specifications: ReadonlyArray<ReadAccessSpecification>): Uint8Array => {
  const writer = new Writer()
  for (const specification of specifications) {
    writeContextObjectId(writer, 0, specification.object)
    writeOpening(writer, 1)
    for (const reference of specification.properties) writeReference(writer, reference, 0)
    writeClosing(writer, 1)
  }
  return writer.toBytes()
}

export const decodeReadPropertyMultiple = (
  body: Uint8Array
): Result.Result<ReadonlyArray<ReadAccessSpecification>, BacnetCodecError> =>
  decodeWith(body, (reader) => {
    const specifications: Array<ReadAccessSpecification> = []
    while (reader.remaining > 0) {
      const object = reader.contextObjectId(0)
      reader.opening(1)
      const properties: Array<PropertyReference> = []
      while (!reader.peekContext(1, "closing")) {
        if (reader.remaining === 0) reader.fail("list of property references is never closed")
        properties.push(readReference(reader, 0))
      }
      reader.closing(1)
      if (properties.length === 0) reader.fail("read access specification without properties")
      specifications.push({ object, properties })
    }
    if (specifications.length === 0) reader.fail("ReadPropertyMultiple without a specification")
    return specifications
  })

const writeErrorPair = (writer: Writer, errorClass: number, errorCode: number) => {
  writeValue(writer, { type: "enumerated", value: errorClass })
  writeValue(writer, { type: "enumerated", value: errorCode })
}

export const encodeReadPropertyMultipleAck = (results: ReadonlyArray<ReadAccessResult>): Uint8Array => {
  const writer = new Writer()
  for (const result of results) {
    writeContextObjectId(writer, 0, result.object)
    writeOpening(writer, 1)
    for (const item of result.results) {
      writeReference(writer, item, 2)
      if (item._tag === "Value") writeValuesIn(writer, 4, item.values)
      else {
        writeOpening(writer, 5)
        writeErrorPair(writer, item.errorClass, item.errorCode)
        writeClosing(writer, 5)
      }
    }
    writeClosing(writer, 1)
  }
  return writer.toBytes()
}

export const decodeReadPropertyMultipleAck = (
  body: Uint8Array
): Result.Result<ReadonlyArray<ReadAccessResult>, BacnetCodecError> =>
  decodeWith(body, (reader) => {
    const results: Array<ReadAccessResult> = []
    while (reader.remaining > 0) {
      const object = reader.contextObjectId(0)
      reader.opening(1)
      const items: Array<PropertyResult> = []
      while (!reader.peekContext(1, "closing")) {
        if (reader.remaining === 0) reader.fail("list of results is never closed")
        const reference = readReference(reader, 2)
        if (reader.peekContext(4, "opening")) {
          items.push({ ...reference, _tag: "Value", values: readValuesIn(reader, 4) })
        } else {
          reader.opening(5)
          const errorClass = reader.applicationEnumerated()
          const errorCode = reader.applicationEnumerated()
          reader.closing(5)
          items.push({ ...reference, _tag: "Error", errorClass, errorCode })
        }
      }
      reader.closing(1)
      results.push({ object, results: items })
    }
    return results
  })

// --- SubscribeCOV and COV notifications -------------------------------------------

/**
 * SubscribeCOV (clause 13.14). Without `confirmed` and `lifetime` it cancels
 * the subscription; `lifetime` 0 means indefinite.
 */
export interface SubscribeCovRequest {
  readonly processId: number
  readonly object: ObjectId
  readonly confirmed?: boolean
  /** Seconds. */
  readonly lifetime?: number
}

/** Subscriber process identifiers are Unsigned32 (clause 13.14.1.1). */
const MAX_PROCESS_ID = 0xff_ff_ff_ff

export const encodeSubscribeCov = (request: SubscribeCovRequest): Uint8Array => {
  const writer = new Writer()
  writeContextUnsigned(writer, 0, request.processId, MAX_PROCESS_ID)
  writeContextObjectId(writer, 1, request.object)
  if (request.confirmed !== undefined) writeContextBoolean(writer, 2, request.confirmed)
  if (request.lifetime !== undefined) writeContextUnsigned(writer, 3, request.lifetime)
  return writer.toBytes()
}

export const decodeSubscribeCov = (body: Uint8Array): Result.Result<SubscribeCovRequest, BacnetCodecError> =>
  decodeWith(body, (reader) => {
    const processId = readUnsigned32(reader, 0)
    const object = reader.contextObjectId(1)
    const confirmed = reader.peekContext(2) ? reader.contextBoolean(2) : undefined
    const lifetime = reader.peekContext(3) ? readUnsigned32(reader, 3) : undefined
    return {
      processId,
      object,
      ...(confirmed === undefined ? {} : { confirmed }),
      ...(lifetime === undefined ? {} : { lifetime })
    }
  })

/** BACnetPropertyValue (clause 21): a property's new value, as a COV notification carries it. */
export interface PropertyValue extends PropertyReference {
  readonly values: ReadonlyArray<BacnetValue>
  readonly priority?: number
}

/** The parameters of ConfirmedCOVNotification and UnconfirmedCOVNotification, which are the same (13.6, 13.7). */
export interface CovNotification {
  readonly processId: number
  readonly initiatingDevice: ObjectId
  readonly object: ObjectId
  /** Seconds left on the subscription; 0 for an indefinite one. */
  readonly timeRemaining: number
  readonly values: ReadonlyArray<PropertyValue>
}

export const encodeCovNotification = (notification: CovNotification): Uint8Array => {
  const writer = new Writer()
  writeContextUnsigned(writer, 0, notification.processId, MAX_PROCESS_ID)
  writeContextObjectId(writer, 1, notification.initiatingDevice)
  writeContextObjectId(writer, 2, notification.object)
  writeContextUnsigned(writer, 3, notification.timeRemaining)
  writeOpening(writer, 4)
  for (const value of notification.values) {
    writeReference(writer, value, 0)
    writeValuesIn(writer, 2, value.values)
    if (value.priority !== undefined) writeContextUnsigned(writer, 3, value.priority)
  }
  writeClosing(writer, 4)
  return writer.toBytes()
}

export const decodeCovNotification = (body: Uint8Array): Result.Result<CovNotification, BacnetCodecError> =>
  decodeWith(body, (reader) => {
    const processId = reader.contextUnsigned(0)
    const initiatingDevice = reader.contextObjectId(1)
    const object = reader.contextObjectId(2)
    const timeRemaining = reader.contextUnsigned(3)
    reader.opening(4)
    const values: Array<PropertyValue> = []
    while (!reader.peekContext(4, "closing")) {
      if (reader.remaining === 0) reader.fail("list of values is never closed")
      const reference = readReference(reader, 0)
      const propertyValues = readValuesIn(reader, 2)
      const priority = reader.peekContext(3) ? reader.contextUnsigned(3) : undefined
      values.push({ ...reference, values: propertyValues, ...(priority === undefined ? {} : { priority }) })
    }
    reader.closing(4)
    return { processId, initiatingDevice, object, timeRemaining, values }
  })

// --- Error PDU ---------------------------------------------------------------------

export interface ErrorBody {
  readonly errorClass: number
  readonly errorCode: number
}

export const encodeErrorBody = (error: ErrorBody): Uint8Array => {
  const writer = new Writer()
  writeErrorPair(writer, error.errorClass, error.errorCode)
  return writer.toBytes()
}

/**
 * The error class and code of an Error PDU. Most services send the plain
 * pair; a few (WritePropertyMultiple, for one) wrap it in context tag 0
 * and add detail after it, which is skipped.
 */
export const decodeErrorBody = (body: Uint8Array): Result.Result<ErrorBody, BacnetCodecError> =>
  decodeWith(
    body,
    (reader) => {
      const wrapped = reader.peekContext(0, "opening")
      if (wrapped) reader.opening(0)
      const errorClass = reader.applicationEnumerated()
      const errorCode = reader.applicationEnumerated()
      if (wrapped) reader.closing(0)
      return { errorClass, errorCode }
    },
    { whole: false }
  )
