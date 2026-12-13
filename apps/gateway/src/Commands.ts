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
import { type CommandOutcome, commands, type InboundCommand, monotonicMillis } from "@ot-gateway/core"
import type { GatewayConfig, Publisher } from "@ot-gateway/core"
import type { InboundMessage } from "@ot-gateway/mqtt"
import { Deferred, Effect, Metric, Option, Queue } from "effect"

/** Commands received and not yet dispatched. */
const INBOX = 64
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

/** A command on its way to the guard, and who waits for what became of it (a test write from the status page). */
interface Queued {
  readonly command: InboundCommand
  readonly reply?: Deferred.Deferred<Option.Option<CommandOutcome>>
}

export interface CommandRouting {
  /** For the MQTT client: called on its read loop, never blocks. */
  readonly onMessage: (message: InboundMessage) => Effect.Effect<void>
  /**
   * A command from this process (the status page's test write), queued like one from MQTT: what the guard made of
   * it, or none when it was dropped because too many commands wait.
   */
  readonly submit: (command: InboundCommand) => Effect.Effect<Option.Option<CommandOutcome>>
  /** The dispatcher and the per-device workers; runs until interrupted. */
  readonly run: Effect.Effect<void, never, Publisher>
}

export const makeCommandRouting = Effect.fnUntraced(function* (
  config: GatewayConfig,
  handle: (command: InboundCommand) => Effect.Effect<CommandOutcome | undefined, never, Publisher>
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
  const prefix = `${config.site}/${config.building}/`

  const onMessage = (message: InboundMessage) =>
    Effect.gen(function* () {
      const command: InboundCommand = {
        topic: message.topic,
        payload: message.payload,
        retain: message.retain,
        receivedAt: yield* monotonicMillis,
        ...(message.messageExpirySeconds === undefined ? {} : { expirySeconds: message.messageExpirySeconds }),
        ...(message.correlationData === undefined ? {} : { correlationData: message.correlationData })
      }
      yield* inboxDrops(yield* Queue.offer(inbox, { command }))
    })

  /** Whoever waits for a command that was dropped learns it at once. */
  const offer = (queue: Queue.Queue<Queued>, drops: (accepted: boolean) => Effect.Effect<void>, queued: Queued) =>
    Effect.gen(function* () {
      const accepted = yield* Queue.offer(queue, queued)
      yield* drops(accepted)
      if (!accepted && queued.reply !== undefined) yield* Deferred.succeed(queued.reply, Option.none())
    })

  const submit = (command: InboundCommand) =>
    Effect.gen(function* () {
      const reply = yield* Deferred.make<Option.Option<CommandOutcome>>()
      yield* offer(inbox, inboxDrops, { command, reply })
      return yield* Deferred.await(reply)
    })

  const dispatch = Effect.gen(function* () {
    const queued = yield* Queue.take(inbox)
    const { command } = queued
    const deviceId = command.topic.startsWith(prefix) ? command.topic.slice(prefix.length).split("/", 1)[0] : undefined
    const target = (deviceId === undefined ? undefined : queues.get(deviceId)) ?? other
    yield* offer(target.queue, target.drops, queued)
  })
  const worker = (queue: Queue.Queue<Queued>) =>
    Effect.forever(
      Effect.gen(function* () {
        const queued = yield* Queue.take(queue)
        const outcome = yield* handle(queued.command)
        if (queued.reply !== undefined) yield* Deferred.succeed(queued.reply, Option.fromUndefinedOr(outcome))
      })
    )

  const run = Effect.all(
    [Effect.forever(dispatch), worker(other.queue), ...[...queues.values()].map(({ queue }) => worker(queue))],
    { concurrency: "unbounded", discard: true }
  )
  return { onMessage, submit, run } satisfies CommandRouting
})
