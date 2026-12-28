/**
 * Puts a simulated device on the network: every datagram that arrives on
 * `socket` is answered by `answer` from Simulator.ts. Used by tests and the
 * bench, so the client runs against real UDP without hardware.
 *
 * I-Am goes back to whoever asked, not to the broadcast address. A real device
 * usually broadcasts it, which the client also handles; answering directly
 * lets several simulators share one host on different ports.
 *
 * A request addressed to a device on another network (an NPDU destination
 * with a MAC address) is answered as that device behind a router would: with
 * the destination as the answer's source. With `behindRouter` the device is
 * on one network at one MAC address only: it answers what is addressed there
 * and broadcasts that reach its network, always with that source, and nothing
 * else, as a router with one MS/TP controller behind it does.
 *
 * With `bbmd` the device is also a BBMD that takes foreign devices (Annex
 * J.5): it answers Register-Foreign-Device, keeps each registration for its
 * time-to-live and 30 seconds, and passes a registered device's
 * Distribute-Broadcast-To-Network on as a Forwarded-NPDU to the devices of
 * its subnet (`bbmd.subnet`) and to the other foreign devices, after
 * answering it itself. A broadcast from its subnet goes to every foreign
 * device. A Forwarded-NPDU is answered to the address it names, not to the
 * BBMD that passed it on.
 *
 * COV subscribers get a notification right after subscribing and then
 * whenever a subscribed object changes (clause 13.1), at the address and
 * through the routing they subscribed from. Subscription lifetimes run on the
 * monotonic clock, so a stepped wall clock (a Pi without a real-time clock)
 * neither ends nor prolongs them.
 */
import { describeDatagramSocketError, monotonicMillis } from "@ot-gateway/core"
import { Deferred, Effect, Queue, Result } from "effect"
import * as NetAddress from "effect/net/NetAddress"
import type * as DatagramSocket from "effect/socket/DatagramSocket"
import { type Apdu, ConfirmedService } from "./Apdu.ts"
import {
  BvlcFunction,
  BvlcResultCode,
  decodeBvlc,
  decodeRegisterForeignDevice,
  encodeBvlc,
  encodeBvlcResult,
  encodeForwardedNpdu,
  FOREIGN_DEVICE_GRACE_SECONDS
} from "./Bvlc.ts"
import type { ObjectId } from "./Encoding.ts"
import { decodeFrame, type EncodeOptions, encodeFrame } from "./Frame.ts"
import type { NetworkAddress } from "./Npdu.ts"
import { decodeSubscribeCov } from "./Services.ts"
import { answer, covNotifications, forgetSubscribers, type SimulatedDevice } from "./Simulator.ts"

/** Where to reach a requester again, and how to route to it. */
interface Peer {
  readonly address: NetAddress.InetAddress
  readonly routing: EncodeOptions
}

/** A simulated device's BBMD function. */
export interface SimulatedBbmd {
  /** Whether Register-Foreign-Device is accepted (default true); a BBMD that takes none answers with a NAK. */
  readonly acceptForeignDevices?: boolean
  /** The other devices of the BBMD's subnet, which get what a foreign device asks it to broadcast. */
  readonly subnet?: ReadonlyArray<NetAddress.InetAddress>
  /** The foreign devices registered now, by address (`ip:port`), with when each runs out (monotonic ms). */
  readonly foreignDevices?: Map<string, { readonly address: NetAddress.InetAddress; readonly expiresAt: number }>
}

export interface ServeOptions {
  /** The device sits behind a router, on this network at this MAC address, and answers nothing addressed elsewhere. */
  readonly behindRouter?: NetworkAddress
  /** The device is also a BBMD that takes foreign devices. */
  readonly bbmd?: SimulatedBbmd
}

const sameBytes = (left: Uint8Array, right: Uint8Array) =>
  left.length === right.length && left.every((byte, index) => byte === right[index])

/** Foreign devices a BBMD takes at once; more are answered with a NAK, as a full table is (Annex J.5.2). */
export const MAX_FOREIGN_DEVICES = 128

/** Every network, in an NPDU destination (clause 6.2.2). */
const EVERY_NETWORK = 0xffff

/**
 * Serve `device` on `socket` until the surrounding scope closes. Returns the
 * bound address, so a test can bind port 0 and learn the port. When the socket
 * fails later the device stops answering and logs it; `stopped`, if given,
 * fails with that error, so a caller whose only job is the device can end.
 */
export const serveSimulatedDevice = Effect.fn("serveSimulatedDevice")(function* (
  socket: DatagramSocket.DatagramSocket,
  device: SimulatedDevice,
  stopped?: Deferred.Deferred<never, DatagramSocket.DatagramSocketError>,
  options: ServeOptions = {}
) {
  const reader = yield* socket.reader
  const writer = yield* socket.writer
  const peers = new Map<string, Peer>()
  const { behindRouter: placed, bbmd } = options
  const foreignDevices = bbmd?.foreignDevices ?? new Map()

  const sendRaw = (payload: Uint8Array, address: NetAddress.InetAddress) =>
    writer
      .write({ payload, address })
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("simulated BBMD could not send").pipe(
            Effect.annotateLogs({ device: device.instance, error: describeDatagramSocketError(error) })
          )
        )
      )

  /** What the BBMD does with a datagram; `true` when the device itself must not answer it. */
  const asBbmd = Effect.fnUntraced(function* (datagram: DatagramSocket.Datagram) {
    if (bbmd === undefined) return false
    const bvlc = decodeBvlc(datagram.payload)
    if (bvlc instanceof Error) return false
    const from = NetAddress.formatInet(datagram.address)
    const now = yield* monotonicMillis
    for (const [key, entry] of foreignDevices) if (entry.expiresAt <= now) foreignDevices.delete(key)
    const origin = () => {
      // BACnet/IP is IPv4 (Annex J): four address bytes.
      const ip = Uint8Array.from(NetAddress.formatHost(datagram.address).split(".").map(Number))
      return { ip, port: datagram.address.port }
    }
    switch (bvlc.fn) {
      case BvlcFunction.RegisterForeignDevice: {
        const ttl = decodeRegisterForeignDevice(bvlc.payload)
        const full = !foreignDevices.has(from) && foreignDevices.size >= MAX_FOREIGN_DEVICES
        if (typeof ttl !== "number" || bbmd.acceptForeignDevices === false || full) {
          yield* sendRaw(encodeBvlcResult(BvlcResultCode.RegisterForeignDeviceNak), datagram.address)
          return true
        }
        foreignDevices.set(from, {
          address: datagram.address,
          expiresAt: now + (ttl + FOREIGN_DEVICE_GRACE_SECONDS) * 1000
        })
        yield* sendRaw(encodeBvlcResult(BvlcResultCode.Success), datagram.address)
        return true
      }
      case BvlcFunction.DistributeBroadcastToNetwork: {
        if (!foreignDevices.has(from)) {
          yield* sendRaw(encodeBvlcResult(BvlcResultCode.DistributeBroadcastToNetworkNak), datagram.address)
          return true
        }
        const forwarded = encodeForwardedNpdu(origin(), bvlc.payload)
        const others = [...foreignDevices].flatMap(([key, entry]) => (key === from ? [] : [entry.address]))
        yield* Effect.forEach([...(bbmd.subnet ?? []), ...others], (to) => sendRaw(forwarded, to), { discard: true })
        // The BBMD's own device hears the broadcast too.
        return false
      }
      case BvlcFunction.OriginalBroadcastNpdu: {
        const forwarded = encodeForwardedNpdu(origin(), bvlc.payload)
        yield* Effect.forEach(foreignDevices.values(), (entry) => sendRaw(forwarded, entry.address), {
          discard: true
        })
        return false
      }
      default:
        return false
    }
  })

  const send = (apdu: Apdu, peer: Peer) =>
    writer
      .write({ payload: encodeFrame(apdu, peer.routing), address: peer.address })
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("simulated BACnet device could not answer").pipe(
            Effect.annotateLogs({ device: device.instance, error: describeDatagramSocketError(error) })
          )
        )
      )

  const notify = (object: ObjectId, subscriber?: string) =>
    Effect.flatMap(monotonicMillis, (now) =>
      Effect.forEach(
        covNotifications(device, object, now, subscriber),
        (notification) => {
          const peer = peers.get(notification.subscriber)
          return peer === undefined ? Effect.void : send(notification.apdu, peer)
        },
        { discard: true }
      )
    )

  const reply = Effect.fnUntraced(function* (datagram: DatagramSocket.Datagram) {
    if (yield* asBbmd(datagram)) return
    // A broadcast handed to a BBMD to pass on reads as that broadcast would.
    const bvlc = decodeBvlc(datagram.payload)
    const payload =
      !(bvlc instanceof Error) && bvlc.fn === BvlcFunction.DistributeBroadcastToNetwork
        ? encodeBvlc(BvlcFunction.OriginalBroadcastNpdu, bvlc.payload)
        : datagram.payload
    const frame = decodeFrame(payload)
    if (Result.isFailure(frame) || frame.success === undefined) return
    const { apdu, source, destination, forwardedFrom } = frame.success
    if (placed !== undefined) {
      // Behind a router only what is routed to its network arrives: to its MAC address, or a broadcast there.
      if (destination === undefined) return
      if (destination.network !== EVERY_NETWORK && destination.network !== placed.network) return
      if (destination.address.length > 0 && !sameBytes(destination.address, placed.address)) return
    }
    const behindRouter = destination !== undefined && destination.address.length > 0
    // What a BBMD passed on is answered to the device that sent it (Annex J.2.5).
    const requester = forwardedFrom ?? datagram.address
    const peer: Peer = {
      address: requester,
      routing: {
        ...(source === undefined ? {} : { destination: source }),
        ...(placed !== undefined ? { source: placed } : behindRouter ? { source: destination } : {})
      }
    }
    const subscriber =
      source === undefined
        ? NetAddress.formatInet(requester)
        : `${NetAddress.formatInet(requester)}/${source.network}:${source.address.join(".")}`
    const now = yield* monotonicMillis
    const response = answer(device, apdu, { subscriber, now })
    if (response === undefined) return
    yield* send(response, peer)
    if (
      response._tag === "SimpleAck" &&
      response.service === ConfirmedService.SubscribeCov &&
      apdu._tag === "ConfirmedRequest"
    ) {
      // Only subscribers are remembered, so other requesters cost nothing.
      peers.set(subscriber, peer)
      forgetSubscribers(device, peers)
      const subscription = decodeSubscribeCov(apdu.body)
      if (Result.isSuccess(subscription)) yield* notify(subscription.success.object, subscriber)
    }
  })

  // Changes are made synchronously (by a test or the bench); they are sent from here.
  const changed = yield* Queue.unbounded<ObjectId>()
  const listener = (object: ObjectId) => {
    Queue.offerUnsafe(changed, object)
  }
  yield* Effect.acquireRelease(
    Effect.sync(() => device.onChange.add(listener)),
    () => Effect.sync(() => device.onChange.delete(listener))
  )
  // A defect in one datagram is a bug: logged, and the device goes on with the next.
  const goOn = Effect.catchDefect((defect: unknown) =>
    Effect.logError("simulated BACnet device could not handle a message", defect).pipe(
      Effect.annotateLogs({ device: device.instance })
    )
  )
  yield* Effect.forever(Effect.flatMap(Queue.take(changed), (object) => notify(object).pipe(goOn))).pipe(
    Effect.forkScoped
  )

  yield* Effect.forever(
    Effect.flatMap(reader.pull, (datagrams) =>
      Effect.forEach(datagrams, (datagram) => reply(datagram).pipe(goOn), { discard: true })
    )
  ).pipe(
    Effect.catch((error) =>
      Effect.logWarning("simulated BACnet device stopped").pipe(
        Effect.annotateLogs({ device: device.instance, error: describeDatagramSocketError(error) }),
        Effect.andThen(stopped === undefined ? Effect.void : Deferred.fail(stopped, error))
      )
    ),
    Effect.forkScoped
  )
  const address: NetAddress.InetAddress = reader.address
  return address
})
