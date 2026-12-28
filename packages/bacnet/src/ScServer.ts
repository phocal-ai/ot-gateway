/**
 * Puts a simulated device on a BACnet/SC hub (Annex AB): every Encapsulated-NPDU that reaches its hub connector is
 * answered by `answer` from Simulator.ts, to the VMAC that sent it. The BACnet/SC counterpart of Server.ts, so the
 * client's BACnet/SC data link is tested without hardware (RULES.md R9.1).
 *
 * I-Am goes back to whoever asked, as Server.ts does. COV subscribers get a notification right after subscribing and
 * whenever a subscribed object changes (clause 13.1), at the VMAC they subscribed from.
 */
import { monotonicMillis } from "@ot-gateway/core"
import { Effect, Queue, Result } from "effect"
import { type Apdu, ConfirmedService } from "./Apdu.ts"
import { formatVmac } from "./BvlcSc.ts"
import type { ObjectId } from "./Encoding.ts"
import { decodeNpduFrame, encodeNpduFrame } from "./Frame.ts"
import type { ScHubConnector } from "./ScHubConnector.ts"
import { decodeSubscribeCov } from "./Services.ts"
import { answer, covNotifications, forgetSubscribers, type SimulatedDevice } from "./Simulator.ts"

/** Answer `device`'s requests on `connector` until the scope closes. */
export const serveSimulatedScDevice = Effect.fn("serveSimulatedScDevice")(function* (
  connector: ScHubConnector,
  device: SimulatedDevice
) {
  /** Subscribers by their VMAC as text, to the VMAC's bytes. */
  const subscribers = new Map<string, Uint8Array>()

  const send = (apdu: Apdu, to: Uint8Array) =>
    connector.send(to, encodeNpduFrame(apdu)).pipe(
      Effect.catchTags({
        ScNotConnected: (error) => warn(error.message),
        ScSendRefused: (error) => warn(error.message)
      })
    )
  const warn = (error: string) =>
    Effect.logWarning("simulated BACnet/SC device could not answer").pipe(
      Effect.annotateLogs({ device: device.instance, error })
    )

  const notify = (object: ObjectId, subscriber?: string) =>
    Effect.flatMap(monotonicMillis, (now) =>
      Effect.forEach(
        covNotifications(device, object, now, subscriber),
        (notification) => {
          const to = subscribers.get(notification.subscriber)
          return to === undefined ? Effect.void : send(notification.apdu, to)
        },
        { discard: true }
      )
    )

  const reply = Effect.fnUntraced(function* (origin: Uint8Array, npdu: Uint8Array) {
    const frame = decodeNpduFrame(npdu)
    if (Result.isFailure(frame) || frame.success === undefined) return
    const { apdu } = frame.success
    const subscriber = formatVmac(origin)
    const response = answer(device, apdu, { subscriber, now: yield* monotonicMillis })
    if (response === undefined) return
    yield* send(response, origin)
    if (
      response._tag === "SimpleAck" &&
      response.service === ConfirmedService.SubscribeCov &&
      apdu._tag === "ConfirmedRequest"
    ) {
      subscribers.set(subscriber, origin)
      forgetSubscribers(device, subscribers)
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
  // A defect in one message is a bug: logged, and the device goes on with the next.
  const goOn = Effect.catchDefect((defect: unknown) =>
    Effect.logError("simulated BACnet/SC device could not handle a message", defect).pipe(
      Effect.annotateLogs({ device: device.instance })
    )
  )
  yield* Effect.forever(Effect.flatMap(Queue.take(changed), (object) => notify(object).pipe(goOn))).pipe(
    Effect.forkScoped
  )
  yield* Effect.forever(
    Effect.flatMap(Queue.take(connector.received), (message) => reply(message.origin, message.npdu).pipe(goOn))
  ).pipe(Effect.forkScoped)
})
