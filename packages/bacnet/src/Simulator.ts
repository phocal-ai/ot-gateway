/**
 * A simulated BACnet device, as pure request → response logic. It answers
 * Who-Is, ReadProperty and ReadPropertyMultiple the way a strict device
 * does: unknown objects and properties are errors, malformed requests are
 * rejected, other services are rejected as unrecognized, and an answer
 * larger than the requester accepts is aborted (it never segments).
 *
 * SubscribeCOV is supported for objects with a present value, with
 * unconfirmed notifications only. The device keeps the subscriptions;
 * `covNotifications` says who to notify when an object changed, and
 * `onChange` listeners hear about every change.
 *
 * With `readPropertyOnly` it answers like an older device that implements
 * only the basics: ReadPropertyMultiple and SubscribeCOV are rejected as
 * unrecognized services (BACnetRejectReason, clause 21), so a
 * client reads it property by property and polls every value.
 *
 * The UDP server that puts it on the network lives with the transport.
 */
import type { BacnetDevice } from "@ot-gateway/core"
import { Result } from "effect"
import { AbortReason, type Apdu, ConfirmedService, encodeApdu, RejectReason, UnconfirmedService } from "./Apdu.ts"
import { bacnetUnits } from "./Discovery.ts"
import type { BacnetValue, ObjectId } from "./Encoding.ts"
import { ErrorClass, ErrorCode, ObjectType, type ObjectTypeName, PropertyId, Segmentation } from "./Enums.ts"
import {
  type CovNotification,
  decodeReadProperty,
  decodeReadPropertyMultiple,
  decodeSubscribeCov,
  decodeWriteProperty,
  decodeWhoIs,
  encodeCovNotification,
  encodeErrorBody,
  encodeIAm,
  encodeReadPropertyAck,
  encodeReadPropertyMultipleAck,
  type PropertyReference,
  type PropertyResult,
  type ReadAccessResult,
  whoIsMatches
} from "./Services.ts"

export interface SimulatedObjectConfig {
  readonly objectType: ObjectTypeName
  readonly instance: number
  readonly name: string
  /** Its Description (property 28, optional in ASHRAE 135): left out when absent, as many devices do. */
  readonly description?: string
  readonly presentValue: BacnetValue
  /** BACnetEngineeringUnits, for analog objects (e.g. 62 = degrees Celsius). */
  readonly units?: number
  /** The names of a multi-state object's states, the first for state 1 (State_Text, clause 12.18.11). */
  readonly stateText?: ReadonlyArray<string>
  /** Leave Status_Flags out, as an object type without them (or a device that left them out) does. */
  readonly withoutStatusFlags?: boolean
}

export interface SimulatedDeviceConfig {
  readonly instance: number
  readonly name: string
  /** Default 0 (ASHRAE). */
  readonly vendorId?: number
  /** Largest APDU the device accepts and sends (default 1476). */
  readonly maxApdu?: number
  /** Reject ReadPropertyMultiple and SubscribeCOV as unrecognized, as an older device does (default false). */
  readonly readPropertyOnly?: boolean
  readonly objects: ReadonlyArray<SimulatedObjectConfig>
}

/** A COV subscription a simulated device holds (clause 13.14). */
export interface CovSubscription {
  /** Who subscribed, as the server identifies requesters (e.g. their address). */
  readonly subscriber: string
  readonly processId: number
  readonly object: ObjectId
  /** When it ends, in the milliseconds of `Requester.now`; absent for an indefinite one. */
  readonly expiresAt?: number
}

export interface SimulatedDevice {
  readonly instance: number
  readonly vendorId: number
  readonly maxApdu: number
  /** Answers only Who-Is, ReadProperty and WriteProperty: ReadPropertyMultiple and SubscribeCOV are rejected. */
  readonly readPropertyOnly: boolean
  /** Property values by object (`type:instance`) and property number. */
  readonly objects: Map<string, Map<number, ReadonlyArray<BacnetValue>>>
  /** By subscriber, process and object: a new subscription for the same three replaces the old one. */
  readonly subscriptions: Map<string, CovSubscription>
  /** Called with the object whenever its present value or status flags change. */
  readonly onChange: Set<(object: ObjectId) => void>
  /** WriteProperty requests applied, in order. */
  readonly writes: Array<{ readonly object: ObjectId; readonly value: BacnetValue; readonly priority?: number }>
}

/** Who sent a request, and when, for the services that remember the requester. */
export interface Requester {
  readonly subscriber: string
  /** Milliseconds on a clock that only moves forward (the server passes `monotonicMillis`). */
  readonly now: number
}

const keyOf = (id: ObjectId) => `${id.objectType}:${id.instance}`

const subscriptionKey = (subscriber: string, processId: number, object: ObjectId) =>
  `${subscriber}|${processId}|${keyOf(object)}`

/** Properties whose change is reported to COV subscribers (clause 13.1, Table 13-1). */
const covProperties = [PropertyId["present-value"], PropertyId["status-flags"]] as const

/** What a `readPropertyOnly` device implements of the confirmed services. */
const readPropertyOnlyServices = new Set<number>([ConfirmedService.ReadProperty, ConfirmedService.WriteProperty])

/** Device instance 4,194,303 in a request means "this device", whatever its instance (clause 15.5.1.1.1). */
const WILDCARD_INSTANCE = 4_194_303

/** Objects whose present value is commanded through a priority array (clause 19.2); outputs must be. */
const commandable = new Set<ObjectTypeName>(["analog-output", "binary-output", "multi-state-output"])

/** A single-valued property. */
const one = (value: BacnetValue): ReadonlyArray<BacnetValue> => [value]

/** Properties that are arrays (clause 12): an index reads one element, index 0 the length. */
const arrayProperties = new Set<number>([
  PropertyId["object-list"],
  PropertyId["priority-array"],
  PropertyId["state-text"]
])

export const makeSimulatedDevice = (config: SimulatedDeviceConfig): SimulatedDevice => {
  const vendorId = config.vendorId ?? 0
  const maxApdu = config.maxApdu ?? 1476
  const deviceId: ObjectId = { objectType: ObjectType.device, instance: config.instance }
  const objectIds = config.objects.map((object) => ({
    objectType: ObjectType[object.objectType],
    instance: object.instance
  }))
  const objects = new Map<string, Map<number, ReadonlyArray<BacnetValue>>>()

  objects.set(
    keyOf(deviceId),
    new Map([
      [PropertyId["object-identifier"], one({ type: "object-identifier", value: deviceId })],
      [PropertyId["object-name"], one({ type: "character-string", value: config.name })],
      [PropertyId["object-type"], one({ type: "enumerated", value: ObjectType.device })],
      [PropertyId["system-status"], one({ type: "enumerated", value: 0 })],
      [PropertyId["vendor-name"], one({ type: "character-string", value: "OT Gateway simulator" })],
      [PropertyId["vendor-identifier"], one({ type: "unsigned", value: vendorId })],
      [PropertyId["model-name"], one({ type: "character-string", value: "simulated device" })],
      [PropertyId["protocol-version"], one({ type: "unsigned", value: 1 })],
      [PropertyId["protocol-revision"], one({ type: "unsigned", value: 14 })],
      [PropertyId["max-apdu-length-accepted"], one({ type: "unsigned", value: maxApdu })],
      [PropertyId["segmentation-supported"], one({ type: "enumerated", value: Segmentation["no-segmentation"] })],
      [
        PropertyId["object-list"],
        [deviceId, ...objectIds].map((value): BacnetValue => ({ type: "object-identifier", value }))
      ]
    ])
  )
  config.objects.forEach((object, index) => {
    const id = objectIds[index] ?? deviceId
    const properties = new Map<number, ReadonlyArray<BacnetValue>>([
      [PropertyId["object-identifier"], one({ type: "object-identifier", value: id })],
      [PropertyId["object-name"], one({ type: "character-string", value: object.name })],
      [PropertyId["object-type"], one({ type: "enumerated", value: id.objectType })],
      [PropertyId["present-value"], one(object.presentValue)],
      [PropertyId["status-flags"], one({ type: "bit-string", value: [false, false, false, false] })],
      [PropertyId["event-state"], one({ type: "enumerated", value: 0 })],
      [PropertyId["out-of-service"], one({ type: "boolean", value: false })]
    ])
    if (object.withoutStatusFlags === true) properties.delete(PropertyId["status-flags"])
    if (object.description !== undefined) {
      properties.set(PropertyId.description, one({ type: "character-string", value: object.description }))
    }
    if (object.units !== undefined) properties.set(PropertyId.units, one({ type: "enumerated", value: object.units }))
    if (object.stateText !== undefined) {
      properties.set(PropertyId["number-of-states"], one({ type: "unsigned", value: object.stateText.length }))
      properties.set(
        PropertyId["state-text"],
        object.stateText.map((value): BacnetValue => ({ type: "character-string", value }))
      )
    }
    if (commandable.has(object.objectType)) {
      properties.set(
        PropertyId["priority-array"],
        Array.from({ length: 16 }, (): BacnetValue => ({ type: "null" }))
      )
      properties.set(PropertyId["relinquish-default"], one(object.presentValue))
    }
    objects.set(keyOf(id), properties)
  })
  return {
    instance: config.instance,
    vendorId,
    maxApdu,
    readPropertyOnly: config.readPropertyOnly ?? false,
    objects,
    subscriptions: new Map(),
    onChange: new Set(),
    writes: []
  }
}

/** Change a property, as a sensor or an operator would. Returns false if the object does not exist. */
export const setProperty = (
  device: SimulatedDevice,
  object: { readonly objectType: ObjectTypeName | number; readonly instance: number },
  property: number,
  value: BacnetValue
): boolean => {
  const objectType = typeof object.objectType === "number" ? object.objectType : ObjectType[object.objectType]
  const id = { objectType, instance: object.instance }
  const properties = device.objects.get(keyOf(id))
  if (properties === undefined) return false
  const before = properties.get(property)
  properties.set(property, [value])
  const changed = before === undefined || before.length !== 1 || !sameValue(before[0], value)
  if (changed && covProperties.some((covProperty) => covProperty === property)) {
    for (const listener of device.onChange) listener(id)
  }
  return true
}

const sameValue = (left: BacnetValue | undefined, right: BacnetValue) =>
  left !== undefined && JSON.stringify(left) === JSON.stringify(right)

/**
 * The notifications `object` causes now: one UnconfirmedCOVNotification per
 * live subscription to it (only `subscriber`'s, if given), with its present
 * value and status flags. Expired subscriptions are dropped on the way.
 */
export const covNotifications = (
  device: SimulatedDevice,
  object: ObjectId,
  now: number,
  subscriber?: string
): ReadonlyArray<{ readonly subscriber: string; readonly apdu: Apdu }> => {
  const properties = device.objects.get(keyOf(object))
  if (properties === undefined) return []
  const notifications: Array<{ readonly subscriber: string; readonly apdu: Apdu }> = []
  for (const [key, subscription] of device.subscriptions) {
    if (subscription.expiresAt !== undefined && subscription.expiresAt <= now) {
      device.subscriptions.delete(key)
      continue
    }
    if (keyOf(subscription.object) !== keyOf(object)) continue
    if (subscriber !== undefined && subscription.subscriber !== subscriber) continue
    const notification: CovNotification = {
      processId: subscription.processId,
      initiatingDevice: { objectType: ObjectType.device, instance: device.instance },
      object,
      timeRemaining:
        subscription.expiresAt === undefined ? 0 : Math.max(1, Math.ceil((subscription.expiresAt - now) / 1000)),
      values: covProperties.map((property) => ({ property, values: properties.get(property) ?? [] }))
    }
    notifications.push({
      subscriber: subscription.subscriber,
      apdu: {
        _tag: "UnconfirmedRequest",
        service: UnconfirmedService.UnconfirmedCovNotification,
        body: encodeCovNotification(notification)
      }
    })
  }
  return notifications
}

/**
 * Set an object's status flags, as a sensor fault, a hand switch or a commissioning engineer would (clause 12,
 * Status_Flags): the flags not named are cleared. Subscribers are notified, as for a change of value.
 */
export const setStatusFlags = (
  device: SimulatedDevice,
  object: { readonly objectType: ObjectTypeName | number; readonly instance: number },
  flags: {
    readonly inAlarm?: boolean
    readonly fault?: boolean
    readonly overridden?: boolean
    readonly outOfService?: boolean
  }
) =>
  setProperty(device, object, PropertyId["status-flags"], {
    type: "bit-string",
    value: [flags.inAlarm === true, flags.fault === true, flags.overridden === true, flags.outOfService === true]
  })

/** Change an object's present value. */
export const setPresentValue = (
  device: SimulatedDevice,
  object: { readonly objectType: ObjectTypeName | number; readonly instance: number },
  value: BacnetValue
) => setProperty(device, object, PropertyId["present-value"], value)

const propertyError = (errorCode: number) => ({
  _tag: "Error" as const,
  errorClass: errorCode === ErrorCode["unknown-object"] ? ErrorClass.object : ErrorClass.property,
  errorCode
})

/** Read one property reference of one object, as a ReadPropertyMultiple result. */
const readOne = (device: SimulatedDevice, object: ObjectId, reference: PropertyReference): PropertyResult => {
  const properties = device.objects.get(keyOf(object))
  if (properties === undefined) return { ...reference, ...propertyError(ErrorCode["unknown-object"]) }
  const values = properties.get(reference.property)
  if (values === undefined) return { ...reference, ...propertyError(ErrorCode["unknown-property"]) }
  if (reference.arrayIndex === undefined) return { ...reference, _tag: "Value", values }
  if (!arrayProperties.has(reference.property)) {
    return { ...reference, ...propertyError(ErrorCode["property-is-not-an-array"]) }
  }
  if (reference.arrayIndex === 0)
    return { ...reference, _tag: "Value", values: [{ type: "unsigned", value: values.length }] }
  const element = values[reference.arrayIndex - 1]
  return element === undefined
    ? { ...reference, ...propertyError(ErrorCode["invalid-array-index"]) }
    : { ...reference, _tag: "Value", values: [element] }
}

/** `all` and `required` expand to every property the object has (clause 15.7.3.1.2). */
const expand = (
  device: SimulatedDevice,
  object: ObjectId,
  reference: PropertyReference
): ReadonlyArray<PropertyReference> => {
  if (reference.property !== PropertyId.all && reference.property !== PropertyId.required) return [reference]
  const properties = device.objects.get(keyOf(object))
  return properties === undefined ? [reference] : [...properties.keys()].map((property) => ({ property }))
}

/** Bytes of the shortest ReadPropertyMultiple result: the property identifier (2), an opening and a closing tag. */
const SHORTEST_RESULT = 4

/** COV subscriptions a device holds at once, as a real one has room for so many: a refusal says there is none left. */
export const MAX_COV_SUBSCRIPTIONS = 1024

/** Drops the subscriptions that ended by `now`. */
const dropExpired = (device: SimulatedDevice, now: number) => {
  for (const [key, subscription] of device.subscriptions) {
    if (subscription.expiresAt !== undefined && subscription.expiresAt <= now) device.subscriptions.delete(key)
  }
}

/** Forgets in `known`, a server's addresses by subscriber, everyone who holds no subscription to `device` any more. */
export const forgetSubscribers = (device: SimulatedDevice, known: Map<string, unknown>) => {
  const holding = new Set([...device.subscriptions.values()].map((each) => each.subscriber))
  for (const subscriber of known.keys()) if (!holding.has(subscriber)) known.delete(subscriber)
}

/**
 * The device's answer to `request`, or `undefined` when it stays silent
 * (an unconfirmed request it does not act on, or anything that is not a
 * request).
 */
const resolveWildcard = (device: SimulatedDevice, object: ObjectId): ObjectId =>
  object.objectType === ObjectType.device && object.instance === WILDCARD_INSTANCE
    ? { objectType: ObjectType.device, instance: device.instance }
    : object

export const answer = (
  device: SimulatedDevice,
  request: Apdu,
  requester: Requester = { subscriber: "", now: 0 }
): Apdu | undefined => {
  if (request._tag === "UnconfirmedRequest") {
    if (request.service !== UnconfirmedService.WhoIs) return undefined
    const whoIs = decodeWhoIs(request.body)
    if (Result.isFailure(whoIs) || !whoIsMatches(whoIs.success, device.instance)) return undefined
    return {
      _tag: "UnconfirmedRequest",
      service: UnconfirmedService.IAm,
      body: encodeIAm({
        device: { objectType: ObjectType.device, instance: device.instance },
        maxApdu: device.maxApdu,
        segmentation: Segmentation["no-segmentation"],
        vendorId: device.vendorId
      })
    }
  }
  if (request._tag !== "ConfirmedRequest") return undefined
  const { invokeId, service } = request
  const reject = (reason: number): Apdu => ({ _tag: "Reject", invokeId, reason })
  if (device.readPropertyOnly && !readPropertyOnlyServices.has(service)) {
    return reject(RejectReason.UnrecognizedService)
  }
  const longest = Math.min(request.maxApdu, device.maxApdu)
  // Never segments: an answer that does not fit what either side accepts is aborted (clause 20.1.2.5).
  const tooLong: Apdu = {
    _tag: "Abort",
    invokeId,
    reason: AbortReason.SegmentationNotSupported,
    fromServer: true
  }
  // A request longer than the device says it takes (Max_APDU_Length_Accepted) is not read: it would have to come in
  // segments too.
  if (request.body.length > device.maxApdu) return tooLong
  const ack = (body: Uint8Array): Apdu => {
    const response: Apdu = { _tag: "ComplexAck", invokeId, service, body }
    return encodeApdu(response).length > longest ? tooLong : response
  }

  switch (service) {
    case ConfirmedService.ReadProperty: {
      const decoded = decodeReadProperty(request.body)
      if (Result.isFailure(decoded)) return reject(RejectReason.InvalidTag)
      const { object: requested, ...reference } = decoded.success
      const object = resolveWildcard(device, requested)
      const result = readOne(device, object, reference)
      if (result._tag === "Error") {
        return {
          _tag: "Error",
          invokeId,
          service,
          body: encodeErrorBody({ errorClass: result.errorClass, errorCode: result.errorCode })
        }
      }
      return ack(encodeReadPropertyAck({ object, ...reference, values: result.values }))
    }
    case ConfirmedService.ReadPropertyMultiple: {
      const decoded = decodeReadPropertyMultiple(request.body)
      if (Result.isFailure(decoded)) return reject(RejectReason.InvalidTag)
      const results: Array<ReadAccessResult> = []
      let count = 0
      for (const specification of decoded.success) {
        const object = resolveWildcard(device, specification.object)
        const read: Array<PropertyResult> = []
        for (const reference of specification.properties) {
          for (const each of expand(device, object, reference)) read.push(readOne(device, object, each))
          // No result is shorter than its property and two tags around its value: past this, it cannot fit.
          if ((count + read.length) * SHORTEST_RESULT > longest) return tooLong
        }
        count += read.length
        results.push({ object, results: read })
      }
      return ack(encodeReadPropertyMultipleAck(results))
    }
    case ConfirmedService.SubscribeCov: {
      const decoded = decodeSubscribeCov(request.body)
      if (Result.isFailure(decoded)) return reject(RejectReason.InvalidTag)
      const subscription = decoded.success
      const error = (errorClass: number, errorCode: number): Apdu => ({
        _tag: "Error",
        invokeId,
        service,
        body: encodeErrorBody({ errorClass, errorCode })
      })
      const properties = device.objects.get(keyOf(subscription.object))
      if (properties === undefined) return error(ErrorClass.object, ErrorCode["unknown-object"])
      if (!properties.has(PropertyId["present-value"])) {
        return error(ErrorClass.object, ErrorCode["optional-functionality-not-supported"])
      }
      const key = subscriptionKey(requester.subscriber, subscription.processId, subscription.object)
      if (subscription.confirmed === undefined && subscription.lifetime === undefined) {
        // A cancellation; one for a subscription that does not exist succeeds too (clause 13.14.2).
        device.subscriptions.delete(key)
      } else if (subscription.confirmed === true) {
        return error(ErrorClass.services, ErrorCode["optional-functionality-not-supported"])
      } else {
        if (!device.subscriptions.has(key) && device.subscriptions.size >= MAX_COV_SUBSCRIPTIONS) {
          dropExpired(device, requester.now)
          if (device.subscriptions.size >= MAX_COV_SUBSCRIPTIONS) {
            return error(ErrorClass.resources, ErrorCode["no-space-to-add-list-element"])
          }
        }
        const lifetime = subscription.lifetime ?? 0
        device.subscriptions.set(key, {
          subscriber: requester.subscriber,
          processId: subscription.processId,
          object: subscription.object,
          ...(lifetime === 0 ? {} : { expiresAt: requester.now + lifetime * 1000 })
        })
      }
      return { _tag: "SimpleAck", invokeId, service }
    }
    case ConfirmedService.WriteProperty: {
      const decoded = decodeWriteProperty(request.body)
      if (Result.isFailure(decoded)) return reject(RejectReason.InvalidTag)
      const refused = writeOne(device, decoded.success)
      if (refused !== undefined) {
        return { _tag: "Error", invokeId, service, body: encodeErrorBody(refused) }
      }
      device.writes.push({
        object: decoded.success.object,
        value: decoded.success.value,
        ...(decoded.success.priority === undefined ? {} : { priority: decoded.success.priority })
      })
      return { _tag: "SimpleAck", invokeId, service }
    }
    default:
      return reject(RejectReason.UnrecognizedService)
  }
}

/** Priority 6 is reserved for minimum on/off time (clause 19.2.1.1). */
const MINIMUM_ON_OFF_PRIORITY = 6

/**
 * Apply a WriteProperty to the present value, as clause 19.2 commands it:
 * an output takes the value into its priority array slot (16 when no
 * priority is given) and presents the highest-priority non-null slot, or
 * its relinquish default once every slot is null. A value object without a
 * priority array takes the value as it is; an input refuses while in
 * service (clause 12.2.4). The value must have the object's type.
 */
const writeOne = (
  device: SimulatedDevice,
  request: {
    readonly object: ObjectId
    readonly property: number
    readonly value: BacnetValue
    readonly priority?: number
  }
): { readonly errorClass: number; readonly errorCode: number } | undefined => {
  const properties = device.objects.get(keyOf(request.object))
  if (properties === undefined) return { errorClass: ErrorClass.object, errorCode: ErrorCode["unknown-object"] }
  if (request.property !== PropertyId["present-value"]) {
    return { errorClass: ErrorClass.property, errorCode: ErrorCode["write-access-denied"] }
  }
  const objectTypeName = Object.entries(ObjectType).find(([, number]) => number === request.object.objectType)?.[0]
  if (objectTypeName?.endsWith("-input") === true) {
    return { errorClass: ErrorClass.property, errorCode: ErrorCode["write-access-denied"] }
  }
  const binary = objectTypeName?.startsWith("binary-") === true
  const multiState = objectTypeName?.startsWith("multi-state-") === true
  const { value } = request
  // As a strict device checks it: binary takes BACnetBinaryPV, multi-state an Unsigned state from 1, the integer and
  // large analog values their own type, analog a REAL.
  const typeMatches = binary
    ? value.type === "enumerated" && (value.value === 0 || value.value === 1)
    : multiState
      ? value.type === "unsigned" && value.value >= 1
      : value.type === (numberTypes.get(objectTypeName ?? "") ?? "real")
  const priorities = properties.get(PropertyId["priority-array"])
  if (priorities === undefined) {
    if (!typeMatches) return { errorClass: ErrorClass.property, errorCode: ErrorCode["invalid-data-type"] }
    setProperty(device, request.object, PropertyId["present-value"], value)
    return undefined
  }
  const priority = request.priority ?? 16
  if (priority === MINIMUM_ON_OFF_PRIORITY) {
    return { errorClass: ErrorClass.property, errorCode: ErrorCode["write-access-denied"] }
  }
  if (value.type !== "null" && !typeMatches) {
    return { errorClass: ErrorClass.property, errorCode: ErrorCode["invalid-data-type"] }
  }
  const slots = [...priorities]
  slots[priority - 1] = value
  properties.set(PropertyId["priority-array"], slots)
  const commanded = slots.find((slot) => slot.type !== "null")
  const presented = commanded ?? properties.get(PropertyId["relinquish-default"])?.[0]
  if (presented !== undefined) setProperty(device, request.object, PropertyId["present-value"], presented)
  return undefined
}

/** The present value's type of the numeric objects that hold no REAL. */
const numberTypes = new Map<string, "double" | "signed" | "unsigned">([
  ["large-analog-value", "double"],
  ["integer-value", "signed"],
  ["positive-integer-value", "unsigned"]
])

const binaryObjectTypes = new Set<string>(["binary-input", "binary-output", "binary-value"])
const multiStateObjectTypes = new Set<string>(["multi-state-input", "multi-state-output", "multi-state-value"])

const isObjectTypeName = (name: string): name is ObjectTypeName => Object.hasOwn(ObjectType, name)

/**
 * A simulated device with an object for every point of `device` (named
 * object types only; proprietary numeric ones are left out). Binary objects
 * start `inactive`, multi-state ones in state 1, everything else at 0. Analog,
 * large analog and integer objects carry the point's unit as BACnetEngineeringUnits when there is one.
 */
export const simulatedDeviceFor = (device: BacnetDevice): SimulatedDevice => {
  const objects = new Map<string, SimulatedObjectConfig>()
  for (const point of device.points) {
    const objectType = point.objectType
    if (!isObjectTypeName(objectType)) continue
    const holdsNumber = objectType.startsWith("analog-") || numberTypes.has(objectType)
    const units = holdsNumber && point.unit !== undefined ? bacnetUnits.get(point.unit) : undefined
    objects.set(`${objectType}:${point.instance}`, {
      objectType,
      instance: point.instance,
      name: point.name,
      ...(point.description === undefined ? {} : { description: point.description }),
      presentValue: binaryObjectTypes.has(objectType)
        ? { type: "enumerated", value: 0 }
        : multiStateObjectTypes.has(objectType)
          ? { type: "unsigned", value: 1 }
          : { type: numberTypes.get(objectType) ?? "real", value: 0 },
      ...(units === undefined ? {} : { units })
    })
  }
  return makeSimulatedDevice({ instance: device.deviceInstance, name: device.id, objects: [...objects.values()] })
}
