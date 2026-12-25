/**
 * BACnet/IP client: one UDP socket shared by every BACnet device the gateway
 * reads, because devices answer on the port the request came from and
 * broadcast I-Am to the BACnet port (47808), which only one socket can own.
 *
 * - Confirmed requests (clause 5.4.4) get an invoke ID, are resent with the
 *   same ID after each timeout up to the retry limit, and are matched to
 *   their answer by invoke ID, the address they were sent to and, for a
 *   device behind a router, its network address. A reply from anywhere else
 *   is ignored, and so is an answer about another object or property. The
 *   invoke ID of a request given up on rests for a while before reuse.
 * - Who-Is goes to every network through the broadcast address (or to one
 *   device's address), and every I-Am that arrives meanwhile is collected
 *   (clause 16.10).
 * - The client asks for unsegmented answers. A device whose answer does not
 *   fit aborts it, and the caller reads less at a time.
 * - COV subscriptions (clause 13.14) are made with `subscribeCov`. The
 *   UnconfirmedCOVNotifications that follow go to whoever registered for
 *   their process identifier. The client asks for unconfirmed notifications
 *   only, so it never acknowledges any.
 *
 * - A BBMD's Forwarded-NPDU (Annex J.2.5) names the original sender, which
 *   anyone on the LAN can forge. It is believed only when it comes from the
 *   configured BBMD or from the address it names; otherwise it is dropped.
 * - At most 256 requests are in flight (one-byte invoke IDs), and at most 64
 *   of them COV subscriptions, so subscriptions cannot starve the polls. A
 *   request that finds no free invoke ID within its whole timeout (every
 *   attempt) fails as a timeout instead of waiting without bound.
 *
 * - Of the requests to devices behind one router, a few go out at once and the
 *   others wait their turn (`RouterTurns.ts`), except writes and
 *   cancelled subscriptions.
 *
 * If the socket fails while running, it is reopened every 5 s; requests in
 * the meantime time out. A datagram that cannot be handled is logged and
 * dropped, and never stops the receive loop.
 */
import {
  debugActive,
  debugRequestSeconds,
  debugRequests,
  describeDatagramSocketError,
  driverConnects,
  driverRequests,
  monotonicMillis,
  POLL_CYCLE_SPAN,
  timeRequest
} from "@ot-gateway/core"
import {
  Cause,
  Deferred,
  Duration,
  Effect,
  Exit,
  Metric,
  Option,
  Queue,
  Random,
  Result,
  Schema,
  Scope,
  Semaphore,
  type Tracer
} from "effect"
import * as NetAddress from "effect/net/NetAddress"
import type * as DatagramSocket from "effect/socket/DatagramSocket"
import { AbortReason, type Apdu, ConfirmedService, MAX_APDU_IP, RejectReason, UnconfirmedService } from "./Apdu.ts"
import { BacnetCodecError, type BacnetEncodeError, type BacnetValue, type ObjectId, tryEncode } from "./Encoding.ts"
import { ErrorClass, ErrorCode, nameOf, ObjectType, PropertyId } from "./Enums.ts"
import {
  BvlcFunction,
  BvlcResultCode,
  decodeBvlc,
  decodeBvlcResult,
  encodeRegisterForeignDevice,
  MAX_FOREIGN_DEVICE_TTL_SECONDS
} from "./Bvlc.ts"
import { BROADCAST_VMAC, formatVmac, VMAC_LENGTH } from "./BvlcSc.ts"
import { decodeFrame, decodeNpduFrame, type EncodeOptions, encodeFrame, encodeNpduFrame, type Frame } from "./Frame.ts"
import type { NetworkAddress } from "./Npdu.ts"
import {
  type CovNotification,
  decodeCovNotification,
  decodeErrorBody,
  decodeIAm,
  decodeReadPropertyAck,
  decodeReadPropertyMultipleAck,
  encodeReadProperty,
  encodeReadPropertyMultiple,
  encodeSubscribeCov,
  encodeWriteProperty,
  encodeWhoIs,
  type IAm,
  type PropertyReference,
  type ReadAccessResult,
  type ReadAccessSpecification,
  type ReadPropertyAck,
  type ReadPropertyRequest,
  type SubscribeCovRequest,
  type WritePropertyRequest,
  type WhoIs,
  whoIsMatches
} from "./Services.ts"
import { makeRouterTurns, TURN_WITHIN } from "./RouterTurns.ts"
import type { ScHubConnector } from "./ScHubConnector.ts"

/**
 * No answer arrived, including after the retries. A request to a device says which address it went to (`peer`) and
 * how long its last attempt waited (`within`, `3 s`), so the driver can name the device in front of them.
 */
export class BacnetTimeout extends Schema.TaggedError<BacnetTimeout>()("BacnetTimeout", {
  message: Schema.String,
  peer: Schema.optionalKey(Schema.String),
  within: Schema.optionalKey(Schema.String)
}) {}

/** `3 s`, `2.5 s` or `500 ms`: a wait as a person reads it, the same as the Modbus client's. */
export const waitText = (millis: number) =>
  millis < 1000 ? `${Math.round(millis)} ms` : `${Number((millis / 1000).toFixed(1))} s`

/** The device answered with an Error, Reject or Abort PDU instead of a result. */
export class BacnetDeviceError extends Schema.TaggedError<BacnetDeviceError>()("BacnetDeviceError", {
  kind: Schema.Literals(["error", "reject", "abort"]),
  /** For `error`: the error class (clause 18). */
  errorClass: Schema.optionalKey(Schema.Int),
  /** For `error`: the error code; for `reject` and `abort`: the reason. */
  code: Schema.Int,
  message: Schema.String
}) {}

/** The UDP socket could not be opened or written. */
export class BacnetSocketError extends Schema.TaggedError<BacnetSocketError>()("BacnetSocketError", {
  message: Schema.String,
  /** The UDP port could not be bound because another program holds it. */
  addressInUse: Schema.optionalKey(Schema.Boolean)
}) {}

/** Every way a request can fail; `BacnetEncodeError` when it carries a value out of range and was never sent. */
export type BacnetRequestError =
  | BacnetTimeout
  | BacnetDeviceError
  | BacnetCodecError
  | BacnetSocketError
  | BacnetEncodeError

/** A BACnet/SC node, by its VMAC (Annex AB.1.5.2) in six hex octets: `02:4f:a1:00:13:9c`. */
export interface ScNodeAddress {
  readonly _tag: "ScVmac"
  readonly vmac: string
}

/** Where a node is on its data link: an IP address and port on BACnet/IP, a VMAC on BACnet/SC. */
export type LinkAddress = NetAddress.InetAddress | ScNodeAddress

/** A VMAC as a link address; undefined unless it is six octets. */
export const scNodeAddress = (vmac: Uint8Array): ScNodeAddress | undefined =>
  vmac.length === VMAC_LENGTH ? { _tag: "ScVmac", vmac: formatVmac(vmac) } : undefined

/** `192.168.1.20:47808`, `[fe80::1]:47808` or the VMAC `02:4f:a1:00:13:9c`. */
export const formatLinkAddress = (address: LinkAddress): string =>
  address._tag === "ScVmac" ? address.vmac : NetAddress.formatInet(address)

/** The Local Broadcast VMAC (Annex AB.1.5.2): every node on the hub. */
const SC_BROADCAST: ScNodeAddress = { _tag: "ScVmac", vmac: formatVmac(BROADCAST_VMAC) }

/**
 * The bytes of a VMAC written as `formatVmac` writes it (six lower-case hex octets), or undefined. Upper case is
 * refused rather than read, because addresses are matched as text: build addresses from text with `parseScNodeAddress`.
 */
const vmacBytes = (vmac: string): Uint8Array | undefined => {
  if (!/^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/.test(vmac)) return undefined
  return Uint8Array.from(vmac.split(":"), (octet) => Number.parseInt(octet, 16))
}

/** A VMAC typed by a person (`02:4F:A1:00:13:9C`, `024fa100139c`) as the address the client matches on, or undefined. */
export const parseScNodeAddress = (text: string): ScNodeAddress | undefined => {
  const hex = text.trim().toLowerCase().replaceAll(/[:-]/g, "")
  if (!/^[0-9a-f]{12}$/.test(hex)) return undefined
  return { _tag: "ScVmac", vmac: hex.match(/../g)?.join(":") ?? "" }
}

/** Where a device is reached. */
export interface DeviceAddress<A extends LinkAddress = LinkAddress> {
  /**
   * Its IP address and port, or the router's for a device on another BACnet network; on BACnet/SC its VMAC, or the
   * VMAC of the router to its network.
   */
  readonly address: A
  /** Set for a device behind a BACnet router: its network number and address there. */
  readonly network?: NetworkAddress
}

/** A device that answered Who-Is. */
export interface DiscoveredDevice<A extends LinkAddress = LinkAddress> extends DeviceAddress<A>, Omit<IAm, "device"> {
  readonly instance: number
}

/** Most other sources `discover` keeps for one instance. */
export const MAX_CONFLICTS = 16

/** Most instances one `discover` keeps; answers for further instances are dropped. */
export const MAX_DEVICES = 4_096

/** What `discover` found for one instance: the first answer, and every other source that answered for it. */
export interface FoundDevice<A extends LinkAddress = LinkAddress> extends DiscoveredDevice<A> {
  /**
   * The other addresses (with their networks) that answered for the same
   * instance, in the order they answered, at most `MAX_CONFLICTS`; empty
   * when only one did. When there are any, the instance alone does not say
   * which host is the device.
   */
  readonly conflicts: ReadonlyArray<DeviceAddress<A>>
}

export interface BacnetClientOptions {
  /** Where Who-Is goes when no device address is given, e.g. the subnet broadcast on port 47808. */
  readonly broadcastAddress: NetAddress.InetAddress
  /** How long to wait for each attempt (the device's APDU_Timeout, clause 12.11.27). Default 3 s. */
  readonly requestTimeout?: Duration.Input
  /** How often to resend after a timeout (Number_Of_APDU_Retries, clause 12.11.28). Default 2. */
  readonly retries?: number
  /**
   * The BBMD on this subnet (Annex J.4), whose Forwarded-NPDUs are believed.
   * Without it, a Forwarded-NPDU counts only when it comes from the address
   * it names, i.e. from a device that is its own BBMD.
   */
  readonly bbmdAddress?: NetAddress.InetAddress
  /**
   * Register with `bbmdAddress` as a foreign device (Annex J.5.2) and keep the registration: for a client on a
   * subnet without a BBMD. Its Who-Is broadcasts then also go through the BBMD (Distribute-Broadcast-To-Network).
   * Without a `bbmdAddress` there is no one to register with, and this does nothing.
   */
  readonly foreignDevice?: {
    /** How long the BBMD is asked to keep each registration; it is renewed at half of this. */
    readonly ttlSeconds: number
  }
}

/** A client on BACnet/SC: requests time out and are resent as on BACnet/IP; the hub connector does the rest. */
export type BacnetScClientOptions = Pick<BacnetClientOptions, "requestTimeout" | "retries">

/** The data link a client sends through, and `own`: the addresses of that link, the only ones it hands out. */
type Link<A extends LinkAddress> = { readonly own: (address: LinkAddress) => A | undefined } & (
  | {
      readonly _tag: "ip"
      readonly socket: DatagramSocket.DatagramSocket
      readonly options: BacnetClientOptions
      readonly own: (address: LinkAddress) => NetAddress.InetAddress | undefined
    }
  | {
      readonly _tag: "sc"
      readonly connector: ScHubConnector
      readonly options: BacnetScClientOptions
      readonly own: (address: LinkAddress) => ScNodeAddress | undefined
    }
)

/** Where a client's foreign device registration stands, after its last attempt. */
export type ForeignDeviceState =
  /** The client does not register. */
  | { readonly _tag: "Off" }
  /** The BBMD accepted the last registration. */
  | { readonly _tag: "Registered"; readonly bbmd: string; readonly ttlSeconds: number }
  /** The BBMD answered with a NAK: it takes no foreign devices, or its table is full. */
  | { readonly _tag: "Refused"; readonly bbmd: string; readonly code: number }
  /** Nothing came back from the BBMD's address, or the registration could not be sent (`error`). */
  | { readonly _tag: "NoAnswer"; readonly bbmd: string; readonly error?: string }

export interface DiscoverOptions {
  /** Only devices in this instance range. */
  readonly range?: NonNullable<WhoIs["range"]>
  /** Ask one address instead of broadcasting. */
  readonly target?: DeviceAddress
  /**
   * With a `target`: address the Who-Is sent there to every network (clause 6.2.2), so a router at that address
   * passes it on to the networks behind it, and take the answers of every device that answers through that address,
   * on whatever network. A device that is no router answers it as it answers any Who-Is.
   */
  readonly everyNetworkBehind?: boolean
  /**
   * Broadcast the same Who-Is to each of these instead of the client's `broadcastAddress`: the directed broadcast of
   * every network a machine is on, since one to 255.255.255.255 leaves through the default route's network only.
   * Answers from all of them are collected in the one listening window, one entry per instance as ever. None (an
   * empty list) sends no Who-Is and only listens: for the I-Am broadcasts that answer Who-Is sent from other sockets.
   */
  readonly broadcastAddresses?: ReadonlyArray<NetAddress.InetAddress>
  /**
   * How long to collect I-Am answers (default: the request timeout). Who-Is goes out at the start and once more
   * halfway: it is a datagram nobody acknowledges, and Wi-Fi sends a broadcast once, however weak the signal.
   */
  readonly within?: Duration.Input
  /**
   * After `within`, keep listening while answers still come, until none came for this long: a large site's I-Am
   * answers trickle in for longer than a small one's. Without it, discovery stops at `within`.
   */
  readonly quiet?: Duration.Input
  /** With `quiet`, the longest discovery listens in all, however long answers keep coming (default: 30 seconds). */
  readonly atMost?: Duration.Input
}

/** A client on one data link: `A` is how it addresses a node there (an IP address and port, or a VMAC). */
export interface BacnetClient<A extends LinkAddress = LinkAddress> {
  /** Send a confirmed request and return the body of its ComplexAck (empty for a SimpleAck). */
  readonly confirmed: (
    target: DeviceAddress,
    service: number,
    body: Uint8Array
  ) => Effect.Effect<Uint8Array, BacnetRequestError>
  readonly readProperty: (
    target: DeviceAddress,
    request: ReadPropertyRequest
  ) => Effect.Effect<ReadonlyArray<BacnetValue>, BacnetRequestError>
  readonly readPropertyMultiple: (
    target: DeviceAddress,
    specifications: ReadonlyArray<ReadAccessSpecification>
  ) => Effect.Effect<ReadonlyArray<ReadAccessResult>, BacnetRequestError>
  /**
   * Broadcast Who-Is (or ask `target` only) and collect the devices that
   * answer, one entry per instance, with every other source that answered
   * for the same instance in its `conflicts`. At most `MAX_DEVICES`
   * instances, the first to answer.
   */
  readonly discover: (options?: DiscoverOptions) => Effect.Effect<ReadonlyArray<FoundDevice<A>>, BacnetSocketError>
  /**
   * Find one device by instance: Who-Is for exactly that instance, resent
   * like a request. With a `target`, only an I-Am from that address counts,
   * so a device elsewhere with the same instance is not taken for it. Without one, the first answer is waited on
   * for others a moment longer (`CONFLICT_WINDOW`), and what else answered for the instance is in `conflicts`.
   */
  readonly locate: (
    instance: number,
    options?: Omit<DiscoverOptions, "range" | "within">
  ) => Effect.Effect<FoundDevice<A>, BacnetTimeout | BacnetSocketError>
  /** Subscribe to an object's changes, or cancel that with neither `confirmed` nor `lifetime`. */
  readonly subscribeCov: (
    target: DeviceAddress,
    request: SubscribeCovRequest
  ) => Effect.Effect<void, BacnetRequestError>
  /**
   * Write one property (clause 15.9). Resent with the same invoke ID after a
   * timeout like every confirmed request, which is safe: writing the same
   * value at the same priority again leaves the same state.
   */
  readonly writeProperty: (
    target: DeviceAddress,
    request: WritePropertyRequest
  ) => Effect.Effect<void, BacnetRequestError>
  /** A random subscriber process identifier that no other caller of this client gets. */
  readonly newProcessId: Effect.Effect<number>
  /** Where the foreign device registration stands, once its first attempt has ended. */
  readonly foreignDevice: Effect.Effect<ForeignDeviceState>
  /**
   * How often a BACnet/SC hub has taken the gateway (0 on BACnet/IP). When it goes up, the connection before it ended
   * and the gateway may have another VMAC, so what devices were to send it unasked did not come.
   */
  readonly hubSession: Effect.Effect<number>
  /** Hand every COV notification for `processId` to `listener`, until the scope closes. */
  readonly onCovNotification: (
    processId: number,
    listener: (notification: CovNotification, from: DeviceAddress<A>) => void
  ) => Effect.Effect<void, never, Scope.Scope>
}

const keyOf = formatLinkAddress

/** Whether `apdu` ends a confirmed request. */
const isAnswer = (apdu: Frame["apdu"]) =>
  apdu._tag === "SimpleAck" ||
  apdu._tag === "ComplexAck" ||
  apdu._tag === "Error" ||
  apdu._tag === "Reject" ||
  apdu._tag === "Abort"

/** Of the 256 invoke IDs, how many COV subscriptions may hold at once, across every device. */
const COV_REQUESTS = 64

const countRequest = (outcome: "ok" | "timeout" | "exception" | "invalid_response" | "connection") =>
  Metric.update(Metric.withAttributes(driverRequests, { outcome }), 1)

/** Opening the shared socket, counted like a driver connection under the device name `$bacnet`. */
const countConnect = (outcome: "ok" | "failed") =>
  Metric.update(Metric.withAttributes(driverConnects, { device: "$bacnet", outcome }), 1)

/** A confirmed service as a metric label: `ReadPropertyMultiple` is `read_property_multiple`. */
export const serviceLabel = (service: number) =>
  nameOf(ConfirmedService, service)
    .replace(/([a-z])([A-Z])/g, "$1_$2")
    .toLowerCase()

/**
 * What became of a request in debug mode: the `outcome` its metrics carry and the span attributes with the detail.
 * A device's Error carries its class and code by name (clause 18), a Reject or Abort its reason (clause 21).
 */
export const requestOutcome = (
  error: BacnetRequestError | undefined
): { readonly outcome: string; readonly attributes: Readonly<Record<string, string | number>> } => {
  if (error === undefined) return { outcome: "ok", attributes: {} }
  switch (error._tag) {
    case "BacnetTimeout":
      return { outcome: "timeout", attributes: { "bacnet.error": error.message } }
    case "BacnetDeviceError": {
      const detail =
        error.kind === "error"
          ? {
              "bacnet.error_class": nameOf(ErrorClass, error.errorClass ?? -1),
              "bacnet.error_code": nameOf(ErrorCode, error.code)
            }
          : { "bacnet.reason": nameOf(error.kind === "reject" ? RejectReason : AbortReason, error.code) }
      return { outcome: error.kind, attributes: { ...detail, "bacnet.error": error.message } }
    }
    case "BacnetCodecError":
      return { outcome: "invalid_response", attributes: { "bacnet.error": error.message } }
    case "BacnetSocketError":
      return { outcome: "connection", attributes: { "bacnet.error": error.message } }
    case "BacnetEncodeError":
      return { outcome: "not_sent", attributes: { "bacnet.error": error.message } }
  }
}

/**
 * Spans that end within seconds, so a request under one belongs in its trace. A request anywhere else (a COV
 * renewal, a write) runs under a span that lasts as long as the gateway: as its child it would make one trace of
 * hours that a trace store cuts or never shows whole, so it starts a trace of its own.
 */
const BOUNDED_SPANS = new Set([
  POLL_CYCLE_SPAN,
  "BACnet.discover",
  "BACnet.locate",
  "Bacnet.describeDevice",
  "Command",
  "readOnce",
  "Setup.discoverDevices",
  "Setup.discoverObjects"
])

/** Whether `span` or a span above it is one of `BOUNDED_SPANS`. */
const underBoundedSpan = (span: Tracer.AnySpan | undefined): boolean => {
  for (let at = span; at !== undefined; at = at._tag === "Span" ? Option.getOrUndefined(at.parent) : undefined) {
    if (at._tag === "Span" && BOUNDED_SPANS.has(at.name)) return true
  }
  return false
}

/** `effect` in a span named `name`: in the current trace under a bounded span, otherwise as a trace of its own. */
const tracedSpan =
  (name: string, attributes: Record<string, unknown> = {}) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.flatMap(Effect.option(Effect.currentParentSpan), (parent) =>
      effect.pipe(Effect.withSpan(name, { root: !underBoundedSpan(Option.getOrUndefined(parent)), attributes }))
    )

/**
 * `request` as debug mode sees it (`DebugMode` in `@ot-gateway/core`): a `BACnet.request` span with the service, the
 * peer and what came back, its round trip in `ot_gateway_debug_request_seconds` and its outcome in
 * `ot_gateway_debug_requests`, and a debug line for an answer that is not a timeout (a device that stops answering
 * is logged by the driver, once). Outside debug mode it is `request` unchanged.
 */
const observed = <A>(
  service: number,
  target: DeviceAddress,
  request: Effect.Effect<A, BacnetRequestError>
): Effect.Effect<A, BacnetRequestError> =>
  Effect.flatMap(debugActive, (active) => {
    if (!active) return request
    const label = serviceLabel(service)
    const peer = describeTarget(target)
    const record = (startedAt: number, exit: Exit.Exit<A, BacnetRequestError>) =>
      Effect.gen(function* () {
        const seconds = Math.max(0, (yield* monotonicMillis) - startedAt) / 1000
        const error = Exit.isFailure(exit) ? Cause.findErrorOption(exit.cause) : Option.none<BacnetRequestError>()
        const { outcome, attributes } = Exit.isSuccess(exit)
          ? requestOutcome(undefined)
          : Option.isSome(error)
            ? requestOutcome(error.value)
            : { outcome: "interrupted", attributes: {} }
        yield* Effect.annotateCurrentSpan({ "bacnet.outcome": outcome, "bacnet.seconds": seconds, ...attributes })
        yield* Metric.update(Metric.withAttributes(debugRequests, { service: label, outcome }), 1)
        yield* Metric.update(Metric.withAttributes(debugRequestSeconds, { service: label }), seconds)
        if (Option.isSome(error) && outcome !== "timeout") {
          yield* Effect.logDebug("BACnet request failed").pipe(
            Effect.annotateLogs({ service: label, peer, outcome, ...attributes })
          )
        }
      })
    return Effect.flatMap(monotonicMillis, (startedAt) =>
      request.pipe(Effect.onExit((exit) => record(startedAt, exit)))
    ).pipe(tracedSpan("BACnet.request", { "bacnet.service": label, "bacnet.peer": peer }))
  })

/**
 * A discovery in debug mode: a `BACnet.discover` span with how many devices answered, and a debug line for each
 * with what its I-Am said, so a capture shows every device that was there even if none was configured.
 */
const observedDiscovery = <D extends DiscoveredDevice, E>(
  discovery: Effect.Effect<ReadonlyArray<D>, E>
): Effect.Effect<ReadonlyArray<D>, E> =>
  Effect.flatMap(debugActive, (active) =>
    active
      ? discovery.pipe(
          Effect.tap((devices) =>
            Effect.gen(function* () {
              yield* Effect.annotateCurrentSpan({ "bacnet.devices": devices.length })
              for (const device of devices) {
                yield* Effect.logDebug("BACnet device answered Who-Is").pipe(
                  Effect.annotateLogs({
                    instance: device.instance,
                    peer: describeTarget(device),
                    vendorId: device.vendorId,
                    maxApdu: device.maxApdu,
                    segmentation: device.segmentation
                  })
                )
              }
            })
          ),
          tracedSpan("BACnet.discover")
        )
      : discovery
  )

/**
 * Finding one configured device by Who-Is in debug mode (the driver does it for a device without an address, and
 * again when it stops answering): a `BACnet.locate` span with the instance, and a debug line with what its I-Am said
 * or that none came.
 */
const observedLocate = <D extends DiscoveredDevice, E>(
  instance: number,
  locate: Effect.Effect<D, E>
): Effect.Effect<D, E> =>
  Effect.flatMap(debugActive, (active) =>
    active
      ? locate.pipe(
          Effect.tap((device) =>
            Effect.logDebug("BACnet device answered Who-Is").pipe(
              Effect.annotateLogs({
                instance,
                peer: describeTarget(device),
                vendorId: device.vendorId,
                maxApdu: device.maxApdu,
                segmentation: device.segmentation
              })
            )
          ),
          Effect.tapError(() =>
            Effect.logDebug("BACnet device did not answer Who-Is").pipe(Effect.annotateLogs({ instance }))
          ),
          tracedSpan("BACnet.locate", { "bacnet.instance": instance })
        )
      : locate
  )

/** A device's address as a person reads it: `192.168.1.20:47808`, and `network 5 address 0c` behind a router. */
const describeTarget = (target: DeviceAddress) =>
  target.network === undefined
    ? keyOf(target.address)
    : `${keyOf(target.address)} network ${target.network.network} address ${Array.from(target.network.address, (byte) => byte.toString(16).padStart(2, "0")).join("")}`

const socketError = (error: DatagramSocket.DatagramSocketError) =>
  new BacnetSocketError({
    message: describeDatagramSocketError(error),
    ...(error.reason._tag === "DatagramSocketOpenError" && error.reason.kind === "AddressInUse"
      ? { addressInUse: true }
      : {})
  })

/** A registration the BBMD did not accept is tried again after this long, then less often. */
const FOREIGN_DEVICE_RETRY = { firstMs: 5_000, maxMs: 60_000 } as const

/** Every BACnet network: routers pass a global broadcast on to all of theirs (clause 6.2.2). */
const GLOBAL_BROADCAST: NetworkAddress = { network: 0xffff, address: new Uint8Array(0) }

/** Device instance 4,194,303 in a request stands for whichever device receives it (clause 15.5.1.1.1). */
const WILDCARD_INSTANCE = 4_194_303

/** Property identifiers that a device expands into a list of properties in its answer (clause 15.7.3.1.1). */
const expandingProperties = new Set<number>([PropertyId.all, PropertyId.required, PropertyId.optional])

const routedTo = (target: DeviceAddress) => (target.network === undefined ? {} : { destination: target.network })

const sameNetwork = (left: NetworkAddress | undefined, right: NetworkAddress | undefined): boolean =>
  left === undefined || right === undefined
    ? left === right
    : left.network === right.network &&
      left.address.length === right.address.length &&
      left.address.every((byte, index) => byte === right.address[index])

/** How long `locate` waits for a second host that claims the instance, after the first answered its broadcast. */
const CONFLICT_WINDOW = Duration.millis(500)

/** Whether `device` answered from `target`: the same IP address and port, and the same network behind a router. */
const sameDevice = (device: DeviceAddress, target: DeviceAddress) =>
  keyOf(device.address) === keyOf(target.address) && sameNetwork(device.network, target.network)

export interface DiscoveryLimits {
  /** Most instances kept (default `MAX_DEVICES`); answers for further instances are dropped. */
  readonly maxDevices?: number
  /** Most other sources kept per instance (default `MAX_CONFLICTS`). */
  readonly maxConflicts?: number
}

/**
 * What `discover` does with each I-Am it accepts: one entry per instance,
 * the first answer, and every other source that answered for the instance
 * in `conflicts`. The same source again (a resent I-Am) is not a conflict.
 */
export const makeDiscoveryCollector = <A extends LinkAddress = LinkAddress>(limits: DiscoveryLimits = {}) => {
  const maxDevices = limits.maxDevices ?? MAX_DEVICES
  const maxConflicts = limits.maxConflicts ?? MAX_CONFLICTS
  const found = new Map<number, { readonly device: DiscoveredDevice<A>; readonly conflicts: Array<DeviceAddress<A>> }>()
  return {
    add: (device: DiscoveredDevice<A>): void => {
      const first = found.get(device.instance)
      if (first === undefined) {
        if (found.size < maxDevices) found.set(device.instance, { device, conflicts: [] })
        return
      }
      const known = sameDevice(device, first.device) || first.conflicts.some((other) => sameDevice(device, other))
      if (known || first.conflicts.length >= maxConflicts) return
      first.conflicts.push({
        address: device.address,
        ...(device.network === undefined ? {} : { network: device.network })
      })
    },
    devices: (): ReadonlyArray<FoundDevice<A>> =>
      Array.from(found.values(), ({ device, conflicts }) => ({ ...device, conflicts }))
  }
}

const sameObject = (asked: ObjectId, answered: ObjectId) =>
  asked.objectType === answered.objectType &&
  (asked.instance === answered.instance ||
    (asked.objectType === ObjectType.device && asked.instance === WILDCARD_INSTANCE))

const sameReference = (asked: PropertyReference, answered: PropertyReference) =>
  asked.property === answered.property && asked.arrayIndex === answered.arrayIndex

const notAsked = (what: string) =>
  Result.fail(new BacnetCodecError({ message: `answer is for ${what} than was asked` }))

/** The values of a ReadProperty answer, if it is about the object and property that were asked for. */
export const checkReadPropertyAck = (
  request: ReadPropertyRequest,
  ack: ReadPropertyAck
): Result.Result<ReadonlyArray<BacnetValue>, BacnetCodecError> =>
  sameObject(request.object, ack.object) && sameReference(request, ack)
    ? Result.succeed(ack.values)
    : notAsked("another object or property")

/**
 * A ReadPropertyMultiple answer, if it lists the objects that were asked for
 * in order, and the same properties for each one that names them one by one.
 */
export const checkReadPropertyMultipleAck = (
  specifications: ReadonlyArray<ReadAccessSpecification>,
  results: ReadonlyArray<ReadAccessResult>
): Result.Result<ReadonlyArray<ReadAccessResult>, BacnetCodecError> => {
  if (results.length !== specifications.length) return notAsked("a different number of objects")
  for (const [index, specification] of specifications.entries()) {
    const result = results[index]
    if (result === undefined || !sameObject(specification.object, result.object)) return notAsked("other objects")
    if (specification.properties.some((reference) => expandingProperties.has(reference.property))) continue
    const sameProperties =
      result.results.length === specification.properties.length &&
      specification.properties.every((reference, position) => {
        const answered = result.results[position]
        return answered !== undefined && sameReference(reference, answered)
      })
    if (!sameProperties) return notAsked("other properties")
  }
  return Result.succeed(results)
}

/** The reason a check of an answer against its request failed, if it did. */
const mismatchOf = <A>(checked: Result.Result<A, BacnetCodecError>): string | undefined =>
  Result.isFailure(checked) ? checked.failure.message : undefined

/**
 * Why `apdu`, on a request's invoke ID, does not answer that request's question, or undefined when it does: an ack
 * or error for its service and, with data, `about` what it asked (objects, properties, array indexes). An Error names
 * only its service, and a Reject or Abort nothing, so they count for any question on the ID (they fail the request;
 * no wrong value is taken); so does a segment, which is aborted and read as a failure. The receive loop drops an
 * answer that does not answer the request's question but does answer the question the ID's previous request asked:
 * a late or repeated answer to that one. Any other answer is taken, and one about something else fails at once.
 */
export const answersQuestion =
  (service: number, about: ((body: Uint8Array) => string | undefined) | undefined) =>
  (apdu: Apdu): string | undefined => {
    switch (apdu._tag) {
      case "SimpleAck":
      case "Error":
        return apdu.service === service ? undefined : `answer is for service ${apdu.service}, not ${service}`
      case "ComplexAck":
        if (apdu.service !== service) return `answer is for service ${apdu.service}, not ${service}`
        return apdu.segment !== undefined || about === undefined ? undefined : about(apdu.body)
      case "Reject":
      case "Abort":
      case "ConfirmedRequest":
      case "UnconfirmedRequest":
      case "SegmentAck":
        return undefined
    }
  }

const wrongService = (answered: number, asked: number) =>
  Result.fail(new BacnetCodecError({ message: `answer is for service ${answered}, not ${asked}` }))

/** What an answer to confirmed request `service` means: its result, or why there is none. */
export const interpretAnswer = (
  service: number,
  answer: Apdu
): Result.Result<Uint8Array, BacnetDeviceError | BacnetCodecError> => {
  switch (answer._tag) {
    case "SimpleAck":
      return answer.service === service ? Result.succeed(new Uint8Array(0)) : wrongService(answer.service, service)
    case "ComplexAck":
      if (answer.service !== service) return wrongService(answer.service, service)
      // Asked for unsegmented answers; a segment alone is not the whole result. The answer did not fit,
      // just as if the device had aborted it, so the caller can ask for less.
      return answer.segment === undefined
        ? Result.succeed(answer.body)
        : Result.fail(
            new BacnetDeviceError({
              kind: "abort",
              code: AbortReason.SegmentationNotSupported,
              message: "device segmented its answer, which was not requested"
            })
          )
    case "Error": {
      if (answer.service !== service) return wrongService(answer.service, service)
      const body = decodeErrorBody(answer.body)
      if (Result.isFailure(body)) return Result.fail(body.failure)
      const { errorClass, errorCode } = body.success
      return Result.fail(
        new BacnetDeviceError({
          kind: "error",
          errorClass,
          code: errorCode,
          message: `${nameOf(ErrorClass, errorClass)}: ${nameOf(ErrorCode, errorCode)}`
        })
      )
    }
    case "Reject":
      return Result.fail(
        new BacnetDeviceError({
          kind: "reject",
          code: answer.reason,
          message: `rejected: ${nameOf(RejectReason, answer.reason)}`
        })
      )
    case "Abort":
      return Result.fail(
        new BacnetDeviceError({
          kind: "abort",
          code: answer.reason,
          message: `aborted: ${nameOf(AbortReason, answer.reason)}`
        })
      )
    case "ConfirmedRequest":
    case "UnconfirmedRequest":
    case "SegmentAck":
      return Result.fail(new BacnetCodecError({ message: `unexpected ${answer._tag} as an answer` }))
  }
}

const reopenAfter = (problem: string) =>
  Effect.logWarning("BACnet socket failed, reopening it in 5 s").pipe(
    Effect.annotateLogs({ error: problem }),
    Effect.andThen(Effect.sleep("5 seconds"))
  )

/** Turn a socket failure, or a defect, into a pause before the socket is reopened. Only interruption stops it. */
const recoverReceiving = <R>(receiving: Effect.Effect<void, DatagramSocket.DatagramSocketError, R>) =>
  receiving.pipe(
    Effect.catch((error) => reopenAfter(describeDatagramSocketError(error))),
    Effect.catchDefect((defect) => reopenAfter(String(defect)))
  )

interface Pending {
  readonly answer: Deferred.Deferred<Apdu>
  /** Why an answer on this ID is not about the question asked (its service, and for data its objects, properties and array indexes), if not. */
  readonly mismatch: (apdu: Apdu) => string | undefined
  /** The last answer dropped as an earlier request's: its timeout says so if its own never comes. */
  readonly dropped: { reason: string | undefined }
}

/**
 * One device's invoke IDs (clause 20.1.2.3: an ID names a request between this client and one device). The key is
 * the device's address and, behind a router, its network and address there: an answer counts only from there.
 */
interface DeviceIds {
  readonly pending: Map<number, Pending>
  /** Per resting ID: when its rest ends (monotonic ms). */
  readonly resting: Map<number, number>
  /** Per ID: how its last request told an answer to its question from others, to know a late answer to it. */
  readonly previous: Map<number, (apdu: Apdu) => string | undefined>
  /** The round robin's next ID. */
  next: number
  /** Its requests are waiting for an ID: logged when it starts and when it ends. */
  short: boolean
  /** Completed and replaced whenever one of its IDs is freed without a rest, for its requests that wait for one. */
  freed: Deferred.Deferred<void>
  /** One permit per ID: its requests wait for these apart from other devices' requests. */
  readonly permits: Semaphore.Semaphore
  /** Its requests that started and have not ended, waiting ones included: the record stays while there are any. */
  active: number
  /** When a request to it last ended (monotonic ms). */
  usedAt: number
}

const deviceKey = (address: LinkAddress, network: NetworkAddress | undefined) =>
  network === undefined ? keyOf(address) : `${keyOf(address)}/${network.network}:${network.address.join(".")}`

/**
 * Build a client on `socket`, which must be bound to the BACnet port (47808)
 * with broadcast enabled to receive broadcast I-Am answers. The socket is
 * opened now, so a port that is in use fails here, and closed with the
 * surrounding scope.
 */
export const makeBacnetClient = (
  socket: DatagramSocket.DatagramSocket,
  options: BacnetClientOptions
): Effect.Effect<BacnetClient<NetAddress.InetAddress>, BacnetSocketError, Scope.Scope> =>
  makeClient({
    _tag: "ip",
    socket,
    options,
    own: (address): NetAddress.InetAddress | undefined => (address._tag === "ScVmac" ? undefined : address)
  })

/**
 * Build a client on a BACnet/SC hub connector (Annex AB): the same requests, discovery and COV as on BACnet/IP, to
 * devices by VMAC. Who-Is goes to the Local Broadcast VMAC, so every node on the hub hears it. BBMDs and foreign
 * device registration are BACnet/IP's and do not apply. A request while no hub holds the gateway fails at once as a
 * `BacnetSocketError`.
 */
export const makeBacnetScClient = (
  connector: ScHubConnector,
  options: BacnetScClientOptions = {}
): Effect.Effect<BacnetClient<ScNodeAddress>, BacnetSocketError, Scope.Scope> =>
  makeClient({
    _tag: "sc",
    connector,
    options,
    own: (address): ScNodeAddress | undefined => (address._tag === "ScVmac" ? address : undefined)
  })

const makeClient = <L extends LinkAddress>(
  link: Link<L>
): Effect.Effect<BacnetClient<L>, BacnetSocketError, Scope.Scope> =>
  Effect.gen(function* () {
    const options: Omit<BacnetClientOptions, "broadcastAddress"> = link.options
    // tla:invoke-id begin (InvokeId.tla's constants: T, Attempts, D, Q, and N IDs and P permits per device)
    const requestTimeout = options.requestTimeout ?? "3 seconds"
    const retries = options.retries ?? 2
    const timeoutText = waitText(Duration.toMillis(Duration.fromInputUnsafe(requestTimeout)))
    // An invoke ID that was sent rests for a while before it is used again, so a late or repeated answer to it cannot
    // be taken for the answer to a new request; one later still must also answer the new request's question.
    const quarantineMillis = Math.max(10_000, 2 * Duration.toMillis(requestTimeout))
    // How long a whole request may take, every attempt included; waiting for an invoke ID counts against it.
    const requestTimeoutMillis = Duration.toMillis(Duration.fromInputUnsafe(requestTimeout))
    const requestDeadline = Duration.millis(requestTimeoutMillis * (retries + 1))
    const bbmd = options.bbmdAddress === undefined ? undefined : keyOf(options.bbmdAddress)
    const devices = new Map<string, DeviceIds>()
    const iAmListeners = new Set<(device: DiscoveredDevice<L>) => void>()
    const covListeners = new Map<number, (notification: CovNotification, from: DeviceAddress<L>) => void>()
    const issuedProcessIds = new Set<number>()
    // Senders of refused Forwarded-NPDUs already warned about (bounded, so a spoofing host cannot grow it).
    const untrustedForwarders = new Set<string>()
    // Invoke IDs are one byte (clause 20.1.2.3), 256 per device: at most 256 requests in flight to one device.
    const covRequests = yield* Semaphore.make(COV_REQUESTS)
    // Moves on with every ID handed out to any device; a device asked again after it was forgotten starts here, not at
    // 0, so its next request does not take at once the ID its last one had.
    let cursor = 0
    // When the rests of every device were last tidied (monotonic ms).
    let tidied = 0
    // tla:invoke-id end
    const routerTurns = makeRouterTurns()

    const clientScope = yield* Effect.scope
    const writer = link._tag === "ip" ? yield* link.socket.writer : undefined
    /** Who-Is without a target goes here: the configured broadcast on BACnet/IP, every node of the hub on BACnet/SC. */
    const defaultBroadcast: LinkAddress = link._tag === "ip" ? link.options.broadcastAddress : SC_BROADCAST

    // tla:foreign-device begin (ForeignDevice.tla: the gateway's claim, the answer it waits for, and Refresh)
    const foreign =
      options.foreignDevice === undefined || options.bbmdAddress === undefined
        ? undefined
        : {
            bbmd: options.bbmdAddress,
            ttlSeconds: Math.max(
              1,
              Math.min(MAX_FOREIGN_DEVICE_TTL_SECONDS, Math.trunc(options.foreignDevice.ttlSeconds))
            )
          }
    let foreignState: ForeignDeviceState = { _tag: "Off" }
    /** Done when the first registration attempt has ended, however: a broadcast waits for it, not for a success. */
    const firstRegistration = Deferred.makeUnsafe<void>()
    /** The registration waiting for the BBMD's BVLC-Result, which names no request: there is one at a time. */
    let registering: Deferred.Deferred<number> | undefined
    /** Completed to register again now: the BBMD refused a broadcast, so it no longer knows this client. */
    let registerNow = Deferred.makeUnsafe<void>()

    /** A BVLC-Result (Annex J.2.1). Only the BBMD's count, and only for what this client asks of it. */
    const onBvlcResult = (payload: Uint8Array, from: string): Effect.Effect<void> => {
      if (foreign === undefined || from !== bbmd) return Effect.void
      const code = decodeBvlcResult(payload)
      if (typeof code !== "number") return Effect.void
      if (code === BvlcResultCode.Success || code === BvlcResultCode.RegisterForeignDeviceNak) {
        return registering === undefined ? Effect.void : Deferred.succeed(registering, code)
      }
      if (code === BvlcResultCode.DistributeBroadcastToNetworkNak) {
        // Only a BBMD that had accepted the registration has forgotten it. One that refuses registrations refuses
        // broadcasts too, and is asked again when the retry's pause is over, not on every Who-Is.
        if (foreignState._tag !== "Registered") return Effect.void
        return Deferred.succeed(registerNow, undefined).pipe(
          Effect.andThen(Effect.logDebug("the BBMD refused a broadcast; registering as a foreign device again")),
          Effect.annotateLogs({ bbmd: from })
        )
      }
      return Effect.void
    }
    // tla:foreign-device end

    const onDatagram = (datagram: DatagramSocket.Datagram): Effect.Effect<void> => {
      const bvlc = decodeBvlc(datagram.payload)
      if (!(bvlc instanceof Error) && bvlc.fn === BvlcFunction.Result) {
        return onBvlcResult(bvlc.payload, keyOf(datagram.address))
      }
      const decoded = decodeFrame(datagram.payload)
      if (Result.isFailure(decoded)) {
        return Effect.logDebug("ignored an unreadable BACnet datagram").pipe(
          Effect.annotateLogs({ from: keyOf(datagram.address), error: decoded.failure.message })
        )
      }
      const frame = decoded.success
      if (frame === undefined) return Effect.void
      if (frame.forwardedFrom !== undefined) {
        // Anyone can claim to forward for anyone (Annex J.2.5 has no authentication): only the BBMD, or the device itself.
        const sender = keyOf(datagram.address)
        if (sender !== bbmd && sender !== keyOf(frame.forwardedFrom)) {
          // Once per sender as a warning: a site with a BBMD but no `bacnet.bbmdAddress` loses its remote devices here.
          const firstTime = !untrustedForwarders.has(sender) && untrustedForwarders.size < 64
          if (firstTime) untrustedForwarders.add(sender)
          const log = firstTime
            ? Effect.logWarning("ignored a Forwarded-NPDU from an address that is not the configured BBMD")
            : Effect.logDebug("ignored a Forwarded-NPDU that did not come from the BBMD")
          return log.pipe(
            Effect.annotateLogs({ from: sender, claimed: keyOf(frame.forwardedFrom), bbmdAddress: bbmd ?? "not set" })
          )
        }
        // A BBMD forwards broadcasts (Annex J.4.5). An answer to a request is sent to the gateway itself, so one that
        // comes forwarded for another address is not from the device that was asked.
        if (sender !== keyOf(frame.forwardedFrom) && isAnswer(frame.apdu)) {
          return Effect.logDebug("ignored an answer in a Forwarded-NPDU").pipe(
            Effect.annotateLogs({ from: sender, claimed: keyOf(frame.forwardedFrom), answer: frame.apdu._tag })
          )
        }
      }
      const from = link.own(frame.forwardedFrom ?? datagram.address)
      return from === undefined ? Effect.void : onFrame(frame, from)
    }

    /** An APDU that arrived from `from`, on either data link. */
    const onFrame = (frame: Frame, from: L): Effect.Effect<void> => {
      const apdu = frame.apdu
      switch (apdu._tag) {
        case "UnconfirmedRequest": {
          if (apdu.service === UnconfirmedService.UnconfirmedCovNotification) {
            const notification = decodeCovNotification(apdu.body)
            if (Result.isFailure(notification)) {
              return Effect.logDebug("ignored an unreadable COV notification").pipe(
                Effect.annotateLogs({ from: keyOf(from), error: notification.failure.message })
              )
            }
            const listener = covListeners.get(notification.success.processId)
            listener?.(notification.success, {
              address: from,
              ...(frame.source === undefined ? {} : { network: frame.source })
            })
            return Effect.void
          }
          if (apdu.service !== UnconfirmedService.IAm) return Effect.void
          const iAm = decodeIAm(apdu.body)
          if (Result.isFailure(iAm) || iAm.success.device.objectType !== ObjectType.device) {
            return Effect.logDebug("ignored an unreadable I-Am").pipe(
              Effect.annotateLogs({
                from: keyOf(from),
                error: Result.isFailure(iAm) ? iAm.failure.message : "its object is not a device"
              })
            )
          }
          const { device, ...rest } = iAm.success
          const found: DiscoveredDevice<L> = {
            ...rest,
            instance: device.instance,
            address: from,
            ...(frame.source === undefined ? {} : { network: frame.source })
          }
          for (const listener of iAmListeners) listener(found)
          return Effect.void
        }
        case "ConfirmedRequest":
        case "SegmentAck":
          // The gateway serves no objects of its own, never sends segments and
          // asks for unconfirmed notifications only, so it answers no requests.
          return Effect.void
        // tla:invoke-id begin (InvokeId.tla: Deliver, the match on ID, address and network, and the question)
        case "SimpleAck":
        case "ComplexAck":
        case "Error":
        case "Reject":
        case "Abort": {
          // An Abort from a client ends a transaction in its own invoke ID space, not one of ours.
          if (apdu._tag === "Abort" && !apdu.fromServer) return Effect.void
          const ids = devices.get(deviceKey(from, frame.source))
          const waiting = ids?.pending.get(apdu.invokeId)
          if (ids === undefined || waiting === undefined) return Effect.void
          const mismatch = waiting.mismatch(apdu)
          const previous = ids.previous.get(apdu.invokeId)
          if (mismatch !== undefined && previous !== undefined && previous(apdu) === undefined) {
            // A late or repeated answer to the ID's previous request: this one waits for its own, and its timeout names
            // this reason if that never comes. Anything else is the device's answer, and fails at once if it is wrong.
            waiting.dropped.reason = mismatch
            return Effect.logDebug("dropped a BACnet answer that is not about the question asked").pipe(
              Effect.annotateLogs({ from: keyOf(from), invokeId: apdu.invokeId, answer: apdu._tag, mismatch })
            )
          }
          return Deferred.succeed(waiting.answer, apdu)
        }
        // tla:invoke-id end
      }
    }

    // One bad datagram must not stop the receive loop for every device.
    const handle = (datagram: DatagramSocket.Datagram) =>
      Effect.suspend(() => onDatagram(datagram)).pipe(
        Effect.catchDefect((defect) =>
          Effect.logWarning("dropped a BACnet datagram that could not be handled").pipe(
            Effect.annotateLogs({ from: keyOf(datagram.address), defect: String(defect) })
          )
        )
      )
    if (link._tag === "ip") {
      const socket = link.socket
      const receive = (reader: DatagramSocket.Reader) =>
        Effect.forever(Effect.flatMap(reader.pull, (datagrams) => Effect.forEach(datagrams, handle, { discard: true })))
      const openReader = socket.reader.pipe(
        Effect.tap(() => countConnect("ok")),
        Effect.tapError(() => countConnect("failed"))
      )
      // Open the first reader here so that a port in use fails the client. It
      // gets its own scope, because a failed reader holds the socket until closed.
      const firstScope = yield* Scope.fork(clientScope)
      const firstReader = yield* openReader.pipe(Scope.provide(firstScope), Effect.mapError(socketError))
      yield* receive(firstReader).pipe(
        Effect.ensuring(Scope.close(firstScope, Exit.void)),
        recoverReceiving,
        Effect.andThen(Effect.forever(recoverReceiving(Effect.scoped(Effect.flatMap(openReader, receive))))),
        Effect.forkIn(clientScope)
      )
    } else {
      // BACnet/SC: the NPDUs the hub connector received, from the VMAC that sent them (Annex AB.2.12).
      const received = link.connector.received
      const onNpdu = (npdu: Uint8Array, origin: Uint8Array): Effect.Effect<void> => {
        const vmac = scNodeAddress(origin)
        const from = vmac === undefined ? undefined : link.own(vmac)
        const decoded = decodeNpduFrame(npdu)
        if (from === undefined || Result.isFailure(decoded)) {
          return Effect.logDebug("ignored an unreadable BACnet/SC message").pipe(
            Effect.annotateLogs({
              from: formatVmac(origin),
              error: Result.isFailure(decoded) ? decoded.failure.message : "its origin is not a VMAC"
            })
          )
        }
        return decoded.success === undefined ? Effect.void : onFrame(decoded.success, from)
      }
      yield* Effect.forever(
        Effect.flatMap(Queue.take(received), (message) =>
          Effect.suspend(() => onNpdu(message.npdu, message.origin)).pipe(
            Effect.catchDefect((defect) =>
              Effect.logWarning("dropped a BACnet/SC message that could not be handled").pipe(
                Effect.annotateLogs({ from: formatVmac(message.origin), defect: String(defect) })
              )
            )
          )
        )
      ).pipe(Effect.forkIn(clientScope))
    }

    // tla:invoke-id begin (InvokeId.tla: Candidates, the IDs Acquire may take)
    /** A device's IDs and permits, made on its first request. */
    const deviceOf = (key: string, now: number): DeviceIds => {
      const found = devices.get(key)
      if (found !== undefined) return found
      const made: DeviceIds = {
        pending: new Map(),
        resting: new Map(),
        previous: new Map(),
        next: cursor,
        short: false,
        freed: Deferred.makeUnsafe<void>(),
        permits: Semaphore.makeUnsafe(256),
        active: 0,
        usedAt: now
      }
      devices.set(key, made)
      return made
    }

    /** Rests that ended are dropped. */
    const tidy = (ids: DeviceIds, now: number) => {
      for (const [id, until] of ids.resting) if (until <= now) ids.resting.delete(id)
    }

    /**
     * Once a rest: every device's ended rests dropped, and a device without requests, pending or resting IDs for a whole
     * rest forgotten, so one asked once (in discovery) is not kept for good.
     */
    const tidyAll = (now: number) => {
      if (now - tidied < quarantineMillis) return
      tidied = now
      for (const [key, ids] of devices) {
        tidy(ids, now)
        const idle = ids.active === 0 && ids.pending.size === 0 && ids.resting.size === 0
        if (idle && now - ids.usedAt >= quarantineMillis) devices.delete(key)
      }
    }

    /**
     * A free invoke ID of the device out of quarantine, or undefined when every one is pending or quarantined. A
     * quarantined ID is never taken early: the late answer it waits out would be taken for the answer to the new
     * request.
     */
    const allocateInvokeId = (ids: DeviceIds, now: number): number | undefined => {
      for (let offset = 0; offset < 256; offset++) {
        const id = (ids.next + offset) & 0xff
        if (ids.pending.has(id)) continue
        const until = ids.resting.get(id)
        if (until !== undefined && until > now) continue
        ids.resting.delete(id)
        ids.next = (id + 1) & 0xff
        cursor = (cursor + 1) & 0xff
        return id
      }
      return undefined
    }

    /** When the device's first quarantine of a free ID ends, or undefined when none of its free IDs is quarantined. */
    const quarantineEnds = (ids: DeviceIds): number | undefined => {
      let earliest: number | undefined
      for (const [id, until] of ids.resting) {
        if (!ids.pending.has(id) && (earliest === undefined || until < earliest)) earliest = until
      }
      return earliest
    }
    // tla:invoke-id end

    /** An APDU as this link carries it: a whole BACnet/IP datagram, or the NPDU of a BACnet/SC Encapsulated-NPDU. */
    const frameFor = (apdu: Apdu, route: EncodeOptions = {}) =>
      link._tag === "ip" ? encodeFrame(apdu, route) : encodeNpduFrame(apdu, route)

    /**
     * Write one message to `address`, as long as the link takes: on BACnet/IP a write waits while the socket is being
     * reopened; on BACnet/SC it fails at once while no hub holds the gateway. A confirmed request's attempt bounds it
     * with its own budget, so a blocked write ends as that attempt's timeout and is resent.
     */
    const write = (payload: Uint8Array, address: LinkAddress): Effect.Effect<void, BacnetSocketError> => {
      if (writer !== undefined) {
        if (address._tag === "ScVmac") {
          return Effect.fail(
            new BacnetSocketError({ message: `${address.vmac} is a BACnet/SC address, and this is BACnet/IP` })
          )
        }
        return writer.write({ payload, address }).pipe(Effect.mapError(socketError))
      }
      const vmac = address._tag === "ScVmac" ? vmacBytes(address.vmac) : undefined
      if (link._tag !== "sc" || vmac === undefined) {
        return Effect.fail(
          new BacnetSocketError({ message: `${keyOf(address)} is not a BACnet/SC VMAC, and this is BACnet/SC` })
        )
      }
      return link.connector.send(vmac, payload).pipe(
        Effect.catchTags({
          ScNotConnected: (error) => Effect.fail(new BacnetSocketError({ message: `BACnet/SC: ${error.message}` })),
          ScSendRefused: (error) => Effect.fail(new BacnetSocketError({ message: `BACnet/SC: ${error.message}` }))
        })
      )
    }

    /** `write`, given up after the request timeout: on BACnet/IP while the socket is being reopened. */
    const send = (payload: Uint8Array, address: LinkAddress): Effect.Effect<void, BacnetSocketError> =>
      write(payload, address).pipe(
        Effect.timeoutOrElse({
          duration: requestTimeout,
          orElse: () =>
            Effect.fail(
              new BacnetSocketError({
                message: `could not send: the BACnet/IP port did not open within ${timeoutText}`
              })
            )
        })
      )

    /** A device that sent a segment waits for a SegmentAck; tell it the transaction is over instead (clause 5.4.5). */
    const abortSegmented = (target: DeviceAddress, invokeId: number) =>
      send(
        frameFor(
          { _tag: "Abort", invokeId, reason: AbortReason.SegmentationNotSupported, fromServer: false },
          routedTo(target)
        ),
        target.address
      ).pipe(
        Effect.catch((error) =>
          Effect.logDebug("could not abort a segmented answer").pipe(Effect.annotateLogs({ error: error.message }))
        )
      )

    // tla:invoke-id begin (InvokeId.tla: Start and GiveUp, the deadline counted from the start)
    const noFreeInvokeId = () =>
      Effect.fail(
        new BacnetTimeout({
          message: `too many BACnet requests in flight: this one could not start within ${waitText(Duration.toMillis(requestDeadline))}`
        })
      )

    /**
     * Run `use` holding a permit of each of `semaphores`. Waiting for them
     * counts against the request's deadline, so a gateway with too many
     * requests in flight fails requests as timeouts instead of stalling them.
     * `use` is handed the request's deadline (monotonic milliseconds), so its
     * attempts end by it however late the permits came.
     */
    const withPermits = <A, E>(
      semaphores: ReadonlyArray<Semaphore.Semaphore>,
      use: (deadlineAt: number) => Effect.Effect<A, E>
    ) =>
      Effect.scoped(
        Effect.gen(function* () {
          const started = yield* monotonicMillis
          const deadlineAt = started + Duration.toMillis(requestDeadline)
          yield* Effect.forEach(semaphores, (semaphore) => Semaphore.takeScoped(semaphore, 1), { discard: true }).pipe(
            Effect.timeoutOrElse({
              duration: requestDeadline,
              orElse: () => noFreeInvokeId()
            })
          )
          // A permit that came only as the deadline passed is no better than none: nothing is sent.
          if ((yield* monotonicMillis) >= deadlineAt) return yield* noFreeInvokeId()
          return yield* use(deadlineAt)
        })
      )
    // tla:invoke-id end

    // tla:invoke-id begin (InvokeId.tla: Acquire, Send, Timeout, Answered, Interrupt and Release)
    /**
     * Send one confirmed request, resending it after each timeout, and return
     * the answer. Each attempt waits the request timeout or what is left until
     * `deadlineAt`, whichever is shorter, and none starts after it: one timer
     * per attempt, so the request ends by its deadline with the message of the
     * attempt that ran out. With `once` it is sent once, and that attempt has
     * the whole deadline.
     */
    const exchange = (
      target: DeviceAddress,
      key: string,
      ids: DeviceIds,
      service: number,
      body: Uint8Array,
      mismatch: (apdu: Apdu) => string | undefined,
      after: ReadonlyArray<Semaphore.Semaphore>,
      deadlineAt: number,
      once: boolean
    ) =>
      Effect.gen(function* () {
        // Read before each try: a release between a failed try and the wait resolves this one and takes its place, so
        // a waiter that read it later would sleep on one that nothing resolves. Read here, the wait at worst ends at
        // once and the loop tries again.
        let freed = ids.freed
        let answer = yield* exchangeOnce(target, key, ids, service, body, mismatch, after, deadlineAt, once)
        while (Option.isNone(answer)) {
          // Every ID of the device is pending or quarantined: wait until a request frees one or a quarantine ends,
          // within the deadline.
          const now = yield* monotonicMillis
          if (now >= deadlineAt) return yield* noFreeInvokeId()
          if (!ids.short) {
            ids.short = true
            yield* Effect.logWarning(
              "every BACnet invoke ID of a device is in use or resting; its requests wait for one"
            ).pipe(Effect.annotateLogs({ device: key, resting: ids.resting.size, inFlight: ids.pending.size }))
          }
          yield* Deferred.await(freed).pipe(
            Effect.timeoutOrElse({
              duration: Duration.millis(Math.min(quarantineEnds(ids) ?? deadlineAt, deadlineAt) - now),
              orElse: () => Effect.void
            })
          )
          if ((yield* monotonicMillis) >= deadlineAt) return yield* noFreeInvokeId()
          freed = ids.freed
          answer = yield* exchangeOnce(target, key, ids, service, body, mismatch, after, deadlineAt, once)
        }
        return answer.value
      })

    /** The first request to a device that gets an ID after its shortage says so. */
    const endShortage = (key: string, ids: DeviceIds) =>
      Effect.suspend(() => {
        if (!ids.short) return Effect.void
        ids.short = false
        return Effect.logInfo("BACnet invoke IDs of a device are free again").pipe(Effect.annotateLogs({ device: key }))
      })

    /**
     * One exchange on an invoke ID of the device (`key`), or none when none is free and out of quarantine. The permits
     * of `after` (the COV pool) are taken once the ID is, so a request waiting on its device's IDs holds none of them;
     * one waiting for them holds its ID, which is its own device's and no other's.
     */
    const exchangeOnce = (
      target: DeviceAddress,
      key: string,
      ids: DeviceIds,
      service: number,
      body: Uint8Array,
      mismatch: (apdu: Apdu) => string | undefined,
      after: ReadonlyArray<Semaphore.Semaphore>,
      deadlineAt: number,
      once: boolean
    ) =>
      Effect.acquireUseRelease(
        // Registered uninterruptibly, so an interrupted request never leaves its invoke ID behind.
        Effect.flatMap(monotonicMillis, (now) =>
          Effect.sync(() => {
            tidyAll(now)
            const invokeId = allocateInvokeId(ids, now)
            if (invokeId === undefined) return undefined
            const answer = Deferred.makeUnsafe<Apdu>()
            const dropped = { reason: undefined }
            ids.pending.set(invokeId, { answer, mismatch, dropped })
            return { invokeId, answer, dropped, sends: 0 }
          })
        ),
        (taken) =>
          taken === undefined
            ? Effect.succeedNone
            : endShortage(key, ids).pipe(
                Effect.andThen(
                  Effect.scoped(
                    Effect.gen(function* () {
                      const now = yield* monotonicMillis
                      yield* Effect.forEach(after, (semaphore) => Semaphore.takeScoped(semaphore, 1), {
                        discard: true
                      }).pipe(
                        Effect.timeoutOrElse({
                          duration: Duration.millis(Math.max(0, deadlineAt - now)),
                          orElse: () => noFreeInvokeId()
                        })
                      )
                      // A permit that came only as the deadline passed is no better than none: nothing is sent.
                      if ((yield* monotonicMillis) >= deadlineAt) return yield* noFreeInvokeId()
                      // Timed from here: waiting for an ID or a permit is not the device's latency.
                      return yield* timeRequest(useInvokeId(target, service, body, deadlineAt, taken, once))
                    })
                  )
                ),
                Effect.map(Option.some)
              ),
        (taken) =>
          taken === undefined
            ? Effect.void
            : Effect.flatMap(monotonicMillis, (now) =>
                Effect.sync(() => {
                  ids.pending.delete(taken.invokeId)
                  // Only a request that was sent can have an answer still on its way: one that never sent keeps the
                  // question of the last that did.
                  if (taken.sends > 0) ids.previous.set(taken.invokeId, mismatch)
                  ids.usedAt = now
                  // Sent and not answered, or sent more than once (an answer to another attempt can still be on its
                  // way): the ID rests before it is used again. Otherwise it is free now, and a waiting request hears
                  // it; an answer the network repeats later lands on this device's next request on the ID only after
                  // its other 255, and only if that one asks the same question.
                  if (taken.sends > 0 && (!Deferred.isDoneUnsafe(taken.answer) || taken.sends > 1)) {
                    ids.resting.set(taken.invokeId, now + quarantineMillis)
                  } else {
                    tidy(ids, now)
                    Deferred.doneUnsafe(ids.freed, Exit.void)
                    ids.freed = Deferred.makeUnsafe<void>()
                  }
                })
              )
      )

    /** The attempts of one request on its invoke ID; `taken.sends` counts the ones written, for the release. */
    const useInvokeId = (
      target: DeviceAddress,
      service: number,
      body: Uint8Array,
      deadlineAt: number,
      taken: {
        readonly invokeId: number
        readonly answer: Deferred.Deferred<Apdu>
        readonly dropped: { readonly reason: string | undefined }
        sends: number
      },
      once: boolean
    ) => {
      const { invokeId, answer } = taken
      const attemptMillis = once ? Number.POSITIVE_INFINITY : requestTimeoutMillis
      const payload = frameFor(
        {
          _tag: "ConfirmedRequest",
          invokeId,
          service,
          maxApdu: MAX_APDU_IP,
          segmentedResponseAccepted: false,
          body
        },
        routedTo(target)
      )
      const attempt = Effect.gen(function* () {
        const left = deadlineAt - (yield* monotonicMillis)
        const budget = Math.min(attemptMillis, left)
        const peer = keyOf(target.address)
        const within = waitText(Math.max(0, budget))
        const timedOut = Effect.suspend(() =>
          Effect.fail(new BacnetTimeout({ message: `no reply from ${peer} within ${within}`, peer, within }))
        ).pipe(
          // The detail stays out of the error people read: an attempt cut short by the request's deadline.
          Effect.tapError(() =>
            once || budget === attemptMillis
              ? Effect.void
              : Effect.logDebug("BACnet request attempt got what was left of its deadline").pipe(
                  Effect.annotateLogs({
                    peer,
                    budgetMs: Math.max(0, budget),
                    deadlineMs: Duration.toMillis(requestDeadline),
                    note: "waiting for an invoke ID counts against the deadline"
                  })
                )
          )
        )
        if (budget <= 0) return yield* timedOut
        taken.sends++
        return yield* write(payload, target.address).pipe(
          Effect.andThen(Deferred.await(answer)),
          Effect.timeoutOrElse({ duration: Duration.millis(budget), orElse: () => timedOut })
        )
      })
      // Resent with the same invoke ID, so a late answer to an earlier attempt still counts (clause 5.4.4.1).
      return attempt.pipe(
        Effect.retry({ times: once ? 0 : retries, while: (error) => error._tag === "BacnetTimeout" }),
        // Answers came on the ID, only about another question: the timeout says so, so a device that keeps answering
        // something else is not taken for a silent one in the log, while it still counts as a timeout.
        Effect.catchTag("BacnetTimeout", (error) => {
          const reason = taken.dropped.reason
          return Effect.fail(
            reason === undefined
              ? error
              : new BacnetTimeout({
                  message: `${error.message}; what came on its invoke ID was an earlier request's answer (${reason})`,
                  ...(error.peer === undefined ? {} : { peer: error.peer }),
                  ...(error.within === undefined ? {} : { within: error.within })
                })
          )
        }),
        // The abort is a courtesy to the device: it gets what is left of the deadline, so the request still ends by it.
        Effect.tap((apdu) =>
          apdu._tag === "ComplexAck" && apdu.segment !== undefined
            ? Effect.flatMap(monotonicMillis, (now) =>
                abortSegmented(target, invokeId).pipe(
                  Effect.timeoutOrElse({
                    duration: Duration.millis(Math.max(0, deadlineAt - now)),
                    orElse: () => Effect.void
                  })
                )
              )
            : Effect.void
        )
      )
    }
    // tla:invoke-id end

    // tla:invoke-id begin (InvokeId.tla: a request takes a permit, then an ID, within one deadline)
    /**
     * Encode, send and decode one confirmed request. A body the encoder refuses
     * fails before anything is sent, and is not counted as a request.
     */
    const request = <A>(
      target: DeviceAddress,
      service: number,
      encode: () => Uint8Array,
      decode: (body: Uint8Array) => Result.Result<A, BacnetCodecError>,
      question: {
        /** Permits taken once the request has its invoke ID (the COV pool). */
        readonly pools?: ReadonlyArray<Semaphore.Semaphore>
        /** Why a complex ack's body is not about this request's question, if not; a body that does not decode counts. */
        readonly about?: (body: Uint8Array) => string | undefined
        /** Send it once: a resend would only cost a slow network another message. */
        readonly once?: boolean
      } = {}
    ): Effect.Effect<A, BacnetRequestError> =>
      Effect.flatMap(
        Effect.suspend(() => Effect.fromResult(tryEncode(encode))),
        (body) =>
          Effect.acquireUseRelease(
            // Counted while it runs, so its device's record (and the permits it waits on) is not forgotten meanwhile.
            Effect.flatMap(monotonicMillis, (now) =>
              Effect.sync(() => {
                const key = deviceKey(target.address, target.network)
                const ids = deviceOf(key, now)
                ids.active++
                return { key, ids }
              })
            ),
            ({ key, ids }) =>
              withPermits([ids.permits], (deadlineAt) =>
                exchange(
                  target,
                  key,
                  ids,
                  service,
                  body,
                  answersQuestion(service, question.about),
                  question.pools ?? [],
                  deadlineAt,
                  question.once ?? false
                )
              ),
            ({ ids }) =>
              Effect.flatMap(monotonicMillis, (now) =>
                Effect.sync(() => {
                  ids.active--
                  ids.usedAt = now
                })
              )
          ).pipe(
            Effect.flatMap((answer) => Effect.fromResult(Result.flatMap(interpretAnswer(service, answer), decode))),
            Effect.tap(() => countRequest("ok")),
            Effect.tapError((error) => {
              switch (error._tag) {
                case "BacnetDeviceError":
                  return countRequest("exception")
                case "BacnetCodecError":
                  return countRequest("invalid_response")
                case "BacnetSocketError":
                  return countRequest("connection")
                case "BacnetTimeout":
                  return countRequest("timeout")
              }
            })
          )
      )
    // tla:invoke-id end

    // tla:foreign-device begin (ForeignDevice.tla: Register, Answered, Unanswered and the wait before the next)
    if (foreign !== undefined) {
      const at = keyOf(foreign.bbmd)
      const ttlMillis = foreign.ttlSeconds * 1000
      // The BBMD drops the entry a time-to-live (and 30 s) after it heard the registration. Asked again at half of it,
      // and the answer waited for at most a quarter, the claim to be registered ends before the entry does.
      const renewAfter = Duration.millis(ttlMillis / 2)
      const answerWithin = Duration.millis(Math.min(requestTimeoutMillis, ttlMillis / 4))
      const describe = (state: ForeignDeviceState) =>
        state._tag === "Refused" ? `${state._tag}:${state.code}` : state._tag
      const attempt = Effect.fn("Bacnet.registerForeignDevice")(function* () {
        const answer = Deferred.makeUnsafe<number>()
        registering = answer
        const code = yield* send(encodeRegisterForeignDevice(foreign.ttlSeconds), foreign.bbmd).pipe(
          Effect.andThen(Deferred.await(answer)),
          Effect.timeoutOption(answerWithin),
          Effect.ensuring(
            Effect.sync(() => {
              if (registering === answer) registering = undefined
            })
          )
        )
        return Option.match(code, {
          onNone: (): ForeignDeviceState => ({ _tag: "NoAnswer", bbmd: at }),
          onSome: (result): ForeignDeviceState =>
            result === BvlcResultCode.Success
              ? { _tag: "Registered", bbmd: at, ttlSeconds: foreign.ttlSeconds }
              : { _tag: "Refused", bbmd: at, code: result }
        })
      })
      const report = (before: ForeignDeviceState, now: ForeignDeviceState) => {
        // Transitions only: a registration renewed every few minutes for years says so once.
        if (describe(before) === describe(now)) return Effect.void
        const annotations = { bbmd: at, ttlSeconds: foreign.ttlSeconds }
        switch (now._tag) {
          case "Registered":
            return Effect.log("registered with the BBMD as a foreign device").pipe(Effect.annotateLogs(annotations))
          case "Refused":
            return Effect.logWarning(
              "the BBMD refused the foreign device registration: it takes no foreign devices, or its table is full"
            ).pipe(Effect.annotateLogs({ ...annotations, code: now.code }))
          case "NoAnswer":
            return Effect.logWarning(
              now.error === undefined
                ? "the BBMD did not answer the foreign device registration; is bacnet.bbmdAddress a BBMD, and reachable?"
                : "could not send the foreign device registration to the BBMD"
            ).pipe(Effect.annotateLogs(now.error === undefined ? annotations : { ...annotations, error: now.error }))
          case "Off":
            return Effect.void
        }
      }
      const keepRegistered = Effect.gen(function* () {
        let retryMillis: number = FOREIGN_DEVICE_RETRY.firstMs
        while (true) {
          const now = yield* attempt().pipe(
            Effect.catchTag("BacnetSocketError", (error) =>
              Effect.succeed<ForeignDeviceState>({ _tag: "NoAnswer", bbmd: at, error: error.message })
            )
          )
          const before = foreignState
          foreignState = now
          // Counted like a connection, under the device name `$bacnet-bbmd`: `ok` when a registration is accepted after
          // none was (a renewal is not a new connection), `failed` for each attempt that is not.
          if (now._tag !== "Registered" || before._tag !== "Registered") {
            yield* Metric.update(
              Metric.withAttributes(driverConnects, {
                device: "$bacnet-bbmd",
                outcome: now._tag === "Registered" ? "ok" : "failed"
              }),
              1
            )
          }
          yield* report(before, now)
          // Made after the attempt: a refusal that arrives while one is under way does not cut the next pause short.
          const wake = Deferred.makeUnsafe<void>()
          registerNow = wake
          yield* Deferred.succeed(firstRegistration, undefined)
          const registered = now._tag === "Registered"
          const pause = registered ? renewAfter : Duration.millis(Math.min(retryMillis, ttlMillis / 2))
          retryMillis = registered
            ? FOREIGN_DEVICE_RETRY.firstMs
            : Math.min(FOREIGN_DEVICE_RETRY.maxMs, retryMillis * 2)
          yield* Effect.race(Effect.sleep(pause), Deferred.await(wake))
        }
      })
      yield* keepRegistered.pipe(Effect.forkIn(clientScope))
    }
    // tla:foreign-device end

    /**
     * A broadcast Who-Is: sent as `local` sends it (nothing is broadcast here without one), and, for a foreign device
     * the BBMD has registered, also to the BBMD to pass on to its networks (Distribute-Broadcast-To-Network), once the
     * first registration attempt has ended. A BBMD that has not accepted the registration is sent nothing: it would
     * only refuse. One of the two that cannot be sent does not keep the other from being asked; it fails only when
     * neither went out.
     */
    const alsoThroughBbmd = (whoIs: WhoIs, local: Effect.Effect<void, BacnetSocketError> | undefined) => {
      if (foreign === undefined) return local ?? Effect.void
      const distributed = Deferred.await(firstRegistration).pipe(
        Effect.andThen(
          Effect.suspend(() =>
            foreignState._tag === "Registered"
              ? send(
                  encodeFrame(
                    { _tag: "UnconfirmedRequest", service: UnconfirmedService.WhoIs, body: encodeWhoIs(whoIs) },
                    { distribute: true, destination: GLOBAL_BROADCAST }
                  ),
                  foreign.bbmd
                )
              : Effect.void
          )
        )
      )
      if (local === undefined) return distributed
      return Effect.gen(function* () {
        const [here, there] = yield* Effect.all([Effect.result(local), Effect.result(distributed)])
        if (Result.isFailure(here) && Result.isFailure(there)) return yield* there.failure
        const failed = Result.isFailure(here) ? here.failure : Result.isFailure(there) ? there.failure : undefined
        if (failed !== undefined) {
          yield* Effect.logDebug(
            Result.isFailure(here)
              ? "could not broadcast Who-Is on this network"
              : "could not send Who-Is to the BBMD; it was broadcast on this network"
          ).pipe(Effect.annotateLogs({ error: failed.message }))
        }
      })
    }

    const sendWhoIs = (whoIs: WhoIs, target: DeviceAddress | undefined, broadcast: LinkAddress = defaultBroadcast) =>
      send(
        frameFor(
          { _tag: "UnconfirmedRequest", service: UnconfirmedService.WhoIs, body: encodeWhoIs(whoIs) },
          target === undefined ? { broadcast: true, destination: GLOBAL_BROADCAST } : routedTo(target)
        ),
        target?.address ?? broadcast
      )

    /**
     * Who-Is to `target`, or broadcast to each of `broadcasts` (the client's `broadcastAddress` when there are none).
     * One network that refuses the send (no route to its broadcast now) does not keep the others from being asked:
     * it is logged (not when `repeated`), and the send fails only when every one failed.
     */
    const sendWhoIsToAll = (
      whoIs: WhoIs,
      target: DeviceAddress | undefined,
      broadcasts: ReadonlyArray<NetAddress.InetAddress> | undefined,
      repeated: boolean
    ): Effect.Effect<void, BacnetSocketError> => {
      if (target !== undefined) return sendWhoIs(whoIs, target)
      // BACnet/SC has one broadcast, the hub's: IP broadcast addresses mean nothing there.
      if (link._tag === "sc") return sendWhoIs(whoIs, undefined)
      if (broadcasts !== undefined && broadcasts.length === 0) return alsoThroughBbmd(whoIs, undefined)
      if (broadcasts === undefined || broadcasts.length <= 1) {
        return alsoThroughBbmd(whoIs, sendWhoIs(whoIs, undefined, broadcasts?.[0]))
      }
      const toEach = Effect.gen(function* () {
        const sent = yield* Effect.forEach(broadcasts, (broadcast) =>
          Effect.result(sendWhoIs(whoIs, undefined, broadcast))
        )
        const failures = sent.flatMap((result, index) =>
          Result.isFailure(result) ? [{ error: result.failure, to: broadcasts[index] }] : []
        )
        const [first] = failures
        if (first === undefined) return
        if (failures.length === sent.length) return yield* first.error
        if (repeated) return
        yield* Effect.forEach(
          failures,
          ({ error, to }) =>
            Effect.logWarning("could not send Who-Is to one network's broadcast; the others were asked").pipe(
              Effect.annotateLogs({ to: to === undefined ? "?" : keyOf(to), error: error.message })
            ),
          { discard: true }
        )
      })
      return alsoThroughBbmd(whoIs, toEach)
    }

    /** Run `use` while `listener` sees every I-Am that arrives. */
    const listening = <R, E>(listener: (device: DiscoveredDevice<L>) => void, use: Effect.Effect<R, E>) =>
      Effect.acquireUseRelease(
        Effect.sync(() => iAmListeners.add(listener)),
        () => use,
        () => Effect.sync(() => iAmListeners.delete(listener))
      )

    /** `request`, observed in debug mode (`observed`). */
    const askNow = <A>(...args: Parameters<typeof request<A>>) => observed(args[1], args[0], request(...args))

    /** `askNow`, for a device behind a router when its network has a turn for it (`RouterTurns.ts`). */
    const ask = <A>(...args: Parameters<typeof request<A>>): Effect.Effect<A, BacnetRequestError> => {
      const [target, service, encode, decode, question] = args
      if (target.network === undefined) return askNow(...args)
      const { network, address } = target.network
      const route = `${keyOf(target.address)} network ${network}`
      return routerTurns.inTurn({
        route,
        station: address.join("."),
        attemptMillis: requestTimeoutMillis,
        request: (once) => (once ? askNow(target, service, encode, decode, { ...question, once }) : askNow(...args)),
        heard: (error) => {
          switch (error._tag) {
            case "BacnetDeviceError":
            case "BacnetCodecError":
              return "answered"
            case "BacnetTimeout":
              // Without a `peer` it had no invoke ID in time, and was never sent. A device may leave a subscription
              // unanswered and still answer reads.
              return error.peer === undefined || service === ConfirmedService.SubscribeCov ? "unknown" : "silent"
            case "BacnetSocketError":
            case "BacnetEncodeError":
              return "unknown"
          }
        },
        noTurn: (): BacnetRequestError =>
          new BacnetTimeout({
            message: `not asked: the requests to other devices on ${route} took more than ${Duration.toMinutes(TURN_WITHIN)} min`
          })
      })
    }

    const client: BacnetClient<L> = {
      confirmed: (target, service, body) => ask(target, service, () => body, Result.succeed),
      readProperty: (target, readRequest) =>
        ask(
          target,
          ConfirmedService.ReadProperty,
          () => encodeReadProperty(readRequest),
          (body) => Result.flatMap(decodeReadPropertyAck(body), (ack) => checkReadPropertyAck(readRequest, ack)),
          {
            about: (body) =>
              Result.match(decodeReadPropertyAck(body), {
                onFailure: () => undefined,
                onSuccess: (ack) => mismatchOf(checkReadPropertyAck(readRequest, ack))
              })
          }
        ),
      readPropertyMultiple: (target, specifications) =>
        ask(
          target,
          ConfirmedService.ReadPropertyMultiple,
          () => encodeReadPropertyMultiple(specifications),
          (body) =>
            Result.flatMap(decodeReadPropertyMultipleAck(body), (results) =>
              checkReadPropertyMultipleAck(specifications, results)
            ),
          {
            about: (body) =>
              Result.match(decodeReadPropertyMultipleAck(body), {
                onFailure: () => undefined,
                onSuccess: (results) => mismatchOf(checkReadPropertyMultipleAck(specifications, results))
              })
          }
        ),
      discover: (discoverOptions = {}) =>
        Effect.suspend(() => {
          const found = makeDiscoveryCollector<L>()
          const whoIs: WhoIs = discoverOptions.range === undefined ? {} : { range: discoverOptions.range }
          const target = discoverOptions.target
          const within = Duration.toMillis(Duration.fromInputUnsafe(discoverOptions.within ?? requestTimeout))
          const quiet =
            discoverOptions.quiet === undefined
              ? undefined
              : Duration.toMillis(Duration.fromInputUnsafe(discoverOptions.quiet))
          const atMost = Math.max(
            within,
            Duration.toMillis(Duration.fromInputUnsafe(discoverOptions.atMost ?? "30 seconds"))
          )
          // New devices counted, not answers: one device repeating its I-Am does not keep discovery listening.
          const answers = () => found.devices().length
          // Waited in virtual-time-safe steps of `quiet`: stops on the first step without a new answer, or at `atMost`.
          const settle = (waited: number): Effect.Effect<void> =>
            Effect.suspend(() => {
              if (quiet === undefined || quiet <= 0 || waited >= atMost) return Effect.void
              const before = answers()
              const step = Math.min(quiet, atMost - waited)
              return Effect.sleep(Duration.millis(step)).pipe(
                Effect.andThen(Effect.suspend(() => (answers() === before ? Effect.void : settle(waited + step))))
              )
            })
          const behind = target !== undefined && discoverOptions.everyNetworkBehind === true
          const askAll = (repeated: boolean) =>
            behind
              ? send(
                  frameFor(
                    { _tag: "UnconfirmedRequest", service: UnconfirmedService.WhoIs, body: encodeWhoIs(whoIs) },
                    { destination: GLOBAL_BROADCAST }
                  ),
                  target.address
                )
              : sendWhoIsToAll(whoIs, target, discoverOptions.broadcastAddresses, repeated)
          const halfway = Effect.sleep(Duration.millis(within / 2))
          return listening(
            (device) => {
              // Asked one address: an I-Am from anywhere else answers someone else's Who-Is.
              if (target !== undefined) {
                const fromTarget = behind ? keyOf(device.address) === keyOf(target.address) : sameDevice(device, target)
                if (!fromTarget) return
              }
              if (whoIsMatches(whoIs, device.instance)) found.add(device)
            },
            askAll(false).pipe(
              Effect.andThen(halfway),
              // The first one went out, so a send that fails now does not end the search.
              Effect.andThen(
                Effect.catch(askAll(true), (error) =>
                  Effect.logDebug("could not send the search's second Who-Is").pipe(
                    Effect.annotateLogs({ error: error.message })
                  )
                )
              ),
              Effect.andThen(halfway),
              Effect.andThen(settle(within))
            )
          ).pipe(Effect.map(found.devices), observedDiscovery)
        }),
      // A command does not wait behind the polls of a router's other devices.
      writeProperty: (target, writeRequest) =>
        askNow(
          target,
          ConfirmedService.WriteProperty,
          () => encodeWriteProperty(writeRequest),
          (body) =>
            body.length === 0
              ? Result.succeed(undefined)
              : Result.fail(new BacnetCodecError({ message: "WriteProperty was answered with data, not a simple ack" }))
        ),
      // Neither does a cancellation: it has two seconds when the gateway stops.
      subscribeCov: (target, subscription) =>
        (subscription.confirmed === undefined && subscription.lifetime === undefined ? askNow : ask)(
          target,
          ConfirmedService.SubscribeCov,
          () => encodeSubscribeCov(subscription),
          (body) =>
            body.length === 0
              ? Result.succeed(undefined)
              : Result.fail(new BacnetCodecError({ message: "SubscribeCOV was answered with data, not a simple ack" })),
          { pools: [covRequests] }
        ),
      // Unsigned32 (clause 13.14.1.1), 0 left out so that a missing value never matches. Random, so that a
      // host that cannot see the subscription cannot guess the identifier its notifications must carry.
      newProcessId: Effect.gen(function* () {
        let processId = yield* Random.nextIntBetween(1, 0xff_ff_ff_ff)
        while (issuedProcessIds.has(processId)) processId = yield* Random.nextIntBetween(1, 0xff_ff_ff_ff)
        issuedProcessIds.add(processId)
        return processId
      }),
      foreignDevice: Effect.as(foreign === undefined ? Effect.void : Deferred.await(firstRegistration), undefined).pipe(
        Effect.map(() => foreignState)
      ),
      hubSession: link._tag === "ip" ? Effect.succeed(0) : link.connector.session,
      onCovNotification: (processId, listener) =>
        Effect.acquireRelease(
          Effect.sync(() => covListeners.set(processId, listener)),
          () => Effect.sync(() => covListeners.delete(processId))
        ).pipe(Effect.asVoid),
      locate: (instance, locateOptions = {}) =>
        observedLocate(
          instance,
          Effect.suspend(() => {
            const found = Deferred.makeUnsafe<void>()
            const answers = makeDiscoveryCollector<L>({ maxDevices: 1 })
            const whoIs: WhoIs = { range: { low: instance, high: instance } }
            const attempt = (
              locateOptions.target === undefined
                ? alsoThroughBbmd(whoIs, sendWhoIs(whoIs, undefined))
                : sendWhoIs(whoIs, locateOptions.target)
            ).pipe(
              Effect.andThen(Deferred.await(found)),
              Effect.timeoutOrElse({
                duration: requestTimeout,
                orElse: () =>
                  Effect.fail(
                    new BacnetTimeout({ message: `device ${instance} did not answer Who-Is within ${timeoutText}` })
                  )
              }),
              // Every host that has the instance answers a broadcast: the first one in is no more it than the next.
              Effect.andThen(locateOptions.target === undefined ? Effect.sleep(CONFLICT_WINDOW) : Effect.void),
              Effect.flatMap(() => {
                const [device] = answers.devices()
                return device === undefined
                  ? Effect.die(new Error("an answered Who-Is without a device"))
                  : Effect.succeed(device)
              })
            )
            return listening(
              (device) => {
                const target = locateOptions.target
                const fromTarget = target === undefined || sameDevice(device, target)
                if (device.instance !== instance || !fromTarget) return
                answers.add(device)
                Deferred.doneUnsafe(found, Effect.void)
              },
              attempt.pipe(Effect.retry({ times: retries, while: (error) => error._tag === "BacnetTimeout" }))
            )
          })
        )
    }
    return client
  }).pipe(Effect.withSpan(link._tag === "ip" ? "makeBacnetClient" : "makeBacnetScClient"))
