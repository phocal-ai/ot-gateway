/**
 * Commands from MQTT to the command guard. The connection's read loop only
 * stamps each one with its arrival time and drops it into the inbox; a
 * dispatcher hands it to its device's own queue, and one worker per device
 * with writable points runs the guard, a command at a time. So a device that
 * stops answering delays only its own commands, never another device's, and
 * the guard refuses a command that waited too long instead of applying it
 * late (`maxAge` in `makeCommandGuard`).
 *
 * The status page's test write (`submit`, PageWrite.ts) takes the same way: into the inbox, through its device's
 * queue and the guard, with the outcome handed back to the request that waits for it.
 *
 * Every queue drops what does not fit. A dropped command is counted in
 * `ot_gateway_commands{outcome="dropped"}` and logged when dropping starts and
 * when it stops, not once per message: a flood must not flood the logs too.
 */
import { type CommandOutcome, commands, type InboundCommand, monotonicMillis, topicPrefixOf } from "@ot-gateway/core"
import type { GatewayConfig, Publisher } from "@ot-gateway/core"
import type { InboundMessage } from "@ot-gateway/mqtt"
import { Deferred, Effect, Metric, Queue } from "effect"

/** Commands received and not yet dispatched. */
const INBOX = 64
/** A command is a small JSON object; past this many characters of payload or bytes of correlation data it is not read. */
const MAX_COMMAND_LENGTH = 1024
/** The longest `device/point/$set`: two ids of at most 64 characters. Past it no point is meant. */
const MAX_LEVELS_LENGTH = 64 + 1 + 64 + "/$set".length
/** Commands waiting for one device; beyond this they are dropped. */
const PER_DEVICE = 16

/** Count a dropped command; log the first of a run of drops, and the end of it. */
const makeDropTracker = (queue: string) => {
  let dropped = 0
  return (accepted: boolean): Effect.Effect<void> =>
    Effect.suspend(() => {
      if (accepted) {
        if (dropped === 0) return Effect.void
        const count = dropped
        dropped = 0
        return Effect.logInfo("taking commands again").pipe(Effect.annotateLogs({ queue, dropped: count }))
      }
      dropped++
      const counted = Metric.update(Metric.withAttributes(commands, { outcome: "dropped", reason: "backlog" }), 1)
      return dropped === 1
        ? Effect.andThen(
            counted,
            Effect.logWarning("too many commands waiting, dropping them").pipe(Effect.annotateLogs({ queue }))
          )
        : counted
    })
}

/**
 * What became of a command from this process: the guard's outcome; `dropped`, too many commands were waiting;
 * or `stopped`, the routing ended (the gateway applies another config, or stops) before the guard had an outcome.
 * `taken` then says whether a worker had it already, so whether a device may have seen it.
 */
export type Submitted =
  | { readonly _tag: "outcome"; readonly outcome: CommandOutcome }
  | { readonly _tag: "dropped" }
  | { readonly _tag: "stopped"; readonly taken: boolean }

/** A command on its way to the guard, and who waits for what became of it (a test write from the status page). */
interface Queued {
  readonly command: InboundCommand
  readonly reply?: Deferred.Deferred<Submitted>
}

export interface CommandRouting {
  /** For the MQTT client: called on its read loop, never blocks. */
  readonly onMessage: (message: InboundMessage) => Effect.Effect<void>
  /**
   * A command from this process (the status page's test write), queued like one from MQTT. It always gets an
   * answer: also when it is dropped, and when the routing is not running or stops while it waits.
   */
  readonly submit: (command: InboundCommand) => Effect.Effect<Submitted>
  /** The dispatcher and the per-device workers; runs until interrupted. */
  readonly run: Effect.Effect<void, never, Publisher>
}

export const makeCommandRouting = Effect.fnUntraced(function* (
  config: GatewayConfig,
  handle: (
    command: InboundCommand,
    decided?: (outcome: CommandOutcome) => Effect.Effect<void>
  ) => Effect.Effect<void, never, Publisher>
) {
  const inbox = yield* Queue.dropping<Queued>(INBOX)
  const inboxDrops = makeDropTracker("inbox")
  // A queue per device with something to write; everything else is refused at once, so one queue serves it.
  const writable = config.devices.filter((device) => device.points.some((point) => point.writable))
  const queues = new Map<
    string,
    { readonly queue: Queue.Queue<Queued>; readonly drops: ReturnType<typeof makeDropTracker> }
  >()
  for (const device of writable) {
    queues.set(device.id, {
      queue: yield* Queue.dropping<Queued>(PER_DEVICE),
      drops: makeDropTracker(device.id)
    })
  }
  const other = { queue: yield* Queue.dropping<Queued>(PER_DEVICE), drops: makeDropTracker("other") }
  const prefix = `${topicPrefixOf(config)}/`
  const writableTopics = new Set(
    writable.flatMap((device) =>
      device.points.filter((point) => point.writable).map((point) => `${prefix}${device.id}/${point.id}/$set`)
    )
  )

  const onMessage = (message: InboundMessage) =>
    Effect.gen(function* () {
      // Bounded before it waits, as only the number of commands that wait is: a topic that names no point is dropped,
      // and a payload longer than any command is replaced by a word that is none, so its sender still gets the guard's
      // answer. Not by its first characters: a slice would keep the whole text in memory.
      if (message.topic.length > prefix.length + MAX_LEVELS_LENGTH) return yield* inboxDrops(false)
      const tooLong =
        message.payload.length > MAX_COMMAND_LENGTH ||
        (message.correlationData !== undefined && message.correlationData.length > MAX_COMMAND_LENGTH)
      const command: InboundCommand = {
        topic: message.topic,
        payload: tooLong ? "too-long" : message.payload,
        retain: message.retain,
        receivedAt: yield* monotonicMillis,
        ...(message.messageExpirySeconds === undefined ? {} : { expirySeconds: message.messageExpirySeconds }),
        ...(message.correlationData === undefined || tooLong ? {} : { correlationData: message.correlationData })
      }
      yield* inboxDrops(yield* Queue.offer(inbox, { command }))
    })

  // Who waits for an answer, and whether a worker has taken their command: told when the routing stops.
  const waiting = new Map<Deferred.Deferred<Submitted>, { taken: boolean }>()
  let runs = false
  const answer = (reply: Deferred.Deferred<Submitted>, submitted: Submitted) =>
    Effect.suspend(() => {
      waiting.delete(reply)
      return Deferred.succeed(reply, submitted)
    })

  /** Whoever waits for a command that was dropped learns it at once. */
  const offer = (queue: Queue.Queue<Queued>, drops: (accepted: boolean) => Effect.Effect<void>, queued: Queued) =>
    Effect.gen(function* () {
      const accepted = yield* Queue.offer(queue, queued)
      yield* drops(accepted)
      if (!accepted && queued.reply !== undefined) yield* answer(queued.reply, { _tag: "dropped" })
    })

  const submit = (command: InboundCommand) =>
    Effect.gen(function* () {
      // Nobody reads the queues of a routing that is not running: its config was replaced, or has not started.
      if (!runs) return { _tag: "stopped", taken: false } satisfies Submitted
      const reply = yield* Deferred.make<Submitted>()
      waiting.set(reply, { taken: false })
      yield* offer(inbox, inboxDrops, { command, reply })
      return yield* Deferred.await(reply)
    })

  const dispatch = Effect.gen(function* () {
    const queued = yield* Queue.take(inbox)
    const { command } = queued
    const deviceId = command.topic.startsWith(prefix) ? command.topic.slice(prefix.length).split("/", 1)[0] : undefined
    // Only what may be written waits with the device's writes: the rest is refused, and must not crowd them out.
    const target =
      (deviceId === undefined || !writableTopics.has(command.topic) ? undefined : queues.get(deviceId)) ?? other
    yield* offer(target.queue, target.drops, queued)
  })
  const worker = (queue: Queue.Queue<Queued>) =>
    Effect.forever(
      Effect.gen(function* () {
        const { command, reply } = yield* Queue.take(queue)
        if (reply === undefined) return yield* handle(command)
        const state = waiting.get(reply)
        if (state !== undefined) state.taken = true
        // Answered as soon as the guard has decided, before the result goes to the broker.
        yield* handle(command, (outcome) => answer(reply, { _tag: "outcome", outcome }))
      })
    )

  const run = Effect.suspend(() => {
    runs = true
    return Effect.all(
      [Effect.forever(dispatch), worker(other.queue), ...[...queues.values()].map(({ queue }) => worker(queue))],
      { concurrency: "unbounded", discard: true }
    )
  }).pipe(
    // Stopped for another config, or by a defect: whoever still waits learns it now, not at their own deadline.
    Effect.ensuring(
      Effect.suspend(() => {
        runs = false
        const left = [...waiting]
        waiting.clear()
        return Effect.forEach(left, ([reply, { taken }]) => Deferred.succeed(reply, { _tag: "stopped", taken }), {
          discard: true
        })
      })
    )
  )
  return { onMessage, submit, run } satisfies CommandRouting
})
