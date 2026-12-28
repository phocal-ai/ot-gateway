/**
 * What must hold after a simulated run, whatever faults it went through. Each
 * check returns the violations it found, as sentences a failing test prints.
 */
import { storeBackoffMillis } from "@ot-gateway/buffer"
import { contractMessageOf, decodeContractMessage, healthTopic, topicPrefixOf } from "@ot-gateway/core"
import { Cause, Exit, Schema } from "effect"
import { type CommandKind, faultKinds, RESPONSES, type SimulationRun } from "./Simulation.ts"

/** Messages the drainer may have in flight when a connection breaks (`BufferedPublisher.ts`). */
const IN_FLIGHT = 16

/** Faults after which values in flight may be sent again: anything that breaks the broker connection. */
const reconnectingFaults = new Set([
  "broker-crash",
  "broker-partition",
  "gateway-partition",
  "gateway-restart",
  "gateway-kill"
])

/** Warnings and errors allowed per fault (a device or a connection failing and recovering) and for a quiet run. */
const PROBLEMS_PER_FAULT = 12
const PROBLEMS_BASELINE = 10

/** The parts of a health message the checks read; MQTT payloads are decoded, not trusted. */
const HealthMessage = Schema.fromJsonString(
  Schema.Struct({
    status: Schema.String,
    ts: Schema.optionalKey(Schema.Number),
    devices: Schema.optionalKey(Schema.Record(Schema.String, Schema.Struct({ status: Schema.String })))
  })
)
const decodeHealth = Schema.decodeUnknownSync(HealthMessage)

/** The longest a device may deliver nothing while nothing on its path is failing or recovering. */
const MAX_SILENCE_MS = 5 * 60_000
/** How long after a fault ends its path may still be recovering (reconnect backoff, rediscovery, resubscribing). */
const RECOVERY_MS = 3 * 60_000

const keyOf = (message: { readonly topic: string; readonly payload: string }) => `${message.topic} ${message.payload}`

/** The faults under way at `at`, for a violation's message. */
const activeAt = (run: SimulationRun, at: number) =>
  run.faults
    .filter((fault) => fault.at <= at && at <= fault.at + fault.durationMs + 60_000)
    .map((fault) => `${fault.kind} ${fault.target} ${fault.at}+${fault.durationMs}`)
    .join(", ") || "none"

/** A command result as the gateway publishes it, decoded like any MQTT payload. */
const decodeResult = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ status: Schema.String, reason: Schema.optionalKey(Schema.String) }))
)

/** The reason each kind of bad command must be refused with. */
const expectedReason: Record<Exclude<CommandKind, "valid">, string> = {
  "out-of-range": "out-of-range",
  "wrong-type": "wrong-type",
  "not-writable": "not-writable",
  "unknown-point": "unknown-point",
  "invalid-payload": "invalid-payload",
  retained: "retained"
}

/** Faults after which a command on `device` may go unanswered: anything between the sender and the device. */
const blocksCommand = (kind: string, target: string, device: string) =>
  target === device || kind.startsWith("broker-") || kind.startsWith("gateway-")

/** How long a command may take to be written and answered. */
const COMMAND_DEADLINE_MS = 60_000

/**
 * Write-back (v0.4): nothing unsafe reaches a device, nothing is written
 * twice or without a command, every result is right, and a command sent
 * while its whole path is healthy is written.
 */
const checkCommands = (run: SimulationRun) => {
  const violations: Array<string> = []
  const results = new Map<number, Array<{ readonly status: string; readonly reason?: string }>>()
  for (const message of run.received) {
    // Commands name a response topic; the gateway must ignore it and answer on …/$set/result only.
    if (message.topic === RESPONSES) violations.push(`a result went to the command's response topic ${RESPONSES}`)
    if (!message.topic.endsWith("/$set/result") || message.correlationData === undefined) continue
    const data = message.correlationData
    const id = new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(0, true)
    results.set(id, [...(results.get(id) ?? []), decodeResult(message.payload)])
  }
  // Writes name their command by value: values are unique per command (`commandSchedule`).
  const commandOf = (device: string, value: number) =>
    run.commands.find((command) => command.device === device && Math.abs(Math.fround(command.value) - value) < 1e-4)
  // Applications per command. BACnet resends a confirmed request whose answer was lost (clause 5.4.4.1),
  // so a device may apply one WriteProperty twice in a row: the same value at the same priority, the same
  // state as once. Back-to-back repeats on one object count as one application; the same write coming back
  // after another one to that object is a replay and counts again. Modbus never resends a write.
  const bacnet = new Set(
    run.config.devices.filter((device) => device.protocol === "bacnet-ip").map((device) => device.id)
  )
  const writesPer = new Map<number, number>()
  const lastOn = new Map<string, number>()
  for (const write of run.deviceWrites) {
    const command = commandOf(write.device, write.value)
    if (command === undefined) {
      violations.push(`${write.device} applied ${write.value} to ${write.target}, which no command asked for`)
      continue
    }
    const object = `${write.device} ${write.target}`
    const retransmission = bacnet.has(write.device) && lastOn.get(object) === command.id
    lastOn.set(object, command.id)
    if (!retransmission) writesPer.set(command.id, (writesPer.get(command.id) ?? 0) + 1)
  }
  let written = 0
  let unanswered = 0
  for (const command of run.commands) {
    const answers = results.get(command.id) ?? []
    const writes = writesPer.get(command.id) ?? 0
    const name = `command ${command.id} (${command.kind}, ${command.device}/${command.point}, at ${command.at})`
    if (answers.length === 0) unanswered++
    if (answers.length > 1 && command.kind !== "retained") violations.push(`${name} got ${answers.length} results`)
    if (command.kind !== "valid") {
      if (writes > 0) violations.push(`${name} reached the device`)
      const reason = expectedReason[command.kind]
      const wrong = answers.find((answer) => answer.status !== "rejected" || answer.reason !== reason)
      if (wrong !== undefined) violations.push(`${name} was answered ${wrong.status} ${wrong.reason ?? ""}`)
      continue
    }
    if (writes > 1) violations.push(`${name} was written ${writes} times (faults then: ${activeAt(run, command.at)})`)
    const status = answers[0]?.status
    if (status === "written") written++
    if (status === "written" && writes !== 1)
      violations.push(`${name} was answered written but applied ${writes} times`)
    // Expired: it waited too long behind a stalled write to its device; the healthy-path check below catches the rest.
    if (status === "rejected" && answers[0]?.reason !== "expired")
      violations.push(`${name} was rejected: ${answers[0]?.reason ?? ""}`)
    const healthy =
      command.delivered &&
      !run.faults.some(
        (fault) =>
          blocksCommand(fault.kind, fault.target, command.device) &&
          fault.at <= command.at + COMMAND_DEADLINE_MS &&
          command.at <= fault.at + fault.durationMs + RECOVERY_MS
      )
    if (healthy && status !== "written") {
      violations.push(`${name} was sent while its path was healthy, but answered ${status ?? "nothing"}`)
    }
  }
  return { violations, summary: { commands: run.commands.length, written, unanswered } }
}

export interface Verdict {
  readonly violations: ReadonlyArray<string>
  readonly summary: Record<string, number>
}

export const checkInvariants = (run: SimulationRun, totalMs: number): Verdict => {
  const violations: Array<string> = []
  // Device values only: commands (`…/$set`) and their results share the broker.
  const values = run.received.filter(
    (message) =>
      !message.retain &&
      !message.topic.endsWith("/$set") &&
      !message.topic.endsWith("/$set/result") &&
      message.topic !== RESPONSES
  )

  // A wall clock stepped back makes the gateway stamp a later read of an unchanged value (a point without a deadband
  // publishes every read) with a `ts` it already used, so the same topic and payload is accepted again. Such an
  // acceptance, after a backward step since the key's previous one, counts as a value of its own; any other repeat
  // is one reading published twice, and is left to count as a duplicate (check 3).
  const backSteps = run.faults
    .filter((fault) => fault.kind === "clock-step" && (fault.stepMs ?? 0) < 0)
    .map((fault) => fault.at)
  const steppedBackBetween = (from: number, to: number) => backSteps.some((at) => from <= at && at <= to)
  const acceptedCount = new Map<string, number>()
  const firstAcceptedAt = new Map<string, number>()
  const lastAcceptedAt = new Map<string, number>()
  for (const message of run.accepted) {
    const key = keyOf(message)
    const previous = lastAcceptedAt.get(key)
    if (previous === undefined) {
      acceptedCount.set(key, 1)
      firstAcceptedAt.set(key, message.at)
    } else if (steppedBackBetween(previous, message.at)) {
      acceptedCount.set(key, (acceptedCount.get(key) ?? 0) + 1)
    }
    lastAcceptedAt.set(key, message.at)
  }

  // 1. No value the gateway accepted is lost: it reaches the broker, through every outage and restart, once for each
  // time it was accepted.
  const delivered = new Map<string, number>()
  for (const message of values) delivered.set(keyOf(message), (delivered.get(keyOf(message)) ?? 0) + 1)
  let lost = 0
  let unexplainedLost = 0
  let firstLost = ""
  for (const [key, count] of acceptedCount) {
    const missing = count - (delivered.get(key) ?? 0)
    if (missing <= 0) continue
    lost += missing
    // An outbox over its limit drops its oldest rows, and counts them: those very values may be missing.
    const unexplained = missing - (run.outbox.dropped.get(key) ?? 0)
    if (unexplained <= 0) continue
    unexplainedLost += unexplained
    firstLost ||= key
  }
  if (unexplainedLost > 0) {
    violations.push(
      `${unexplainedLost} accepted value(s) never reached the broker, and no full outbox dropped them, first: ${firstLost}`
    )
  }

  // 2. Per topic, values first arrive in the order they were accepted (resends may repeat older ones later).
  // A value accepted while the disk was full skips the outbox by design (BufferedPublisher.ts: publishing it
  // directly beats losing it), so it may overtake older rows; it carries its own `ts`. So does one accepted in
  // the second after, before the outbox tries the disk again (`storeBackoffMillis`).
  const diskFull = run.faults.filter((fault) => fault.kind === "disk-full")
  const bypassed = new Set(
    run.accepted
      .filter((message) =>
        diskFull.some(
          (fault) => fault.at <= message.at && message.at <= fault.at + fault.durationMs + storeBackoffMillis
        )
      )
      .map(keyOf)
  )
  const acceptedOrder = new Map<string, Map<string, number>>()
  for (const message of run.accepted) {
    const order = acceptedOrder.get(message.topic) ?? new Map<string, number>()
    if (!order.has(message.payload)) order.set(message.payload, order.size)
    acceptedOrder.set(message.topic, order)
  }
  // A key accepted again after a backward clock step (above) has no single place in the order; it is skipped.
  const seen = new Set<string>()
  const lastIndex = new Map<string, number>()
  let outOfOrder = 0
  let firstOutOfOrder = ""
  for (const message of values) {
    const key = keyOf(message)
    if (seen.has(key) || bypassed.has(key) || (acceptedCount.get(key) ?? 0) > 1) continue
    // Delivered, then accepted only after a backward clock step: a publish the gateway saw fail and could not keep
    // (the broker cut off before its acknowledgement while the disk was full) still reached the broker, and the
    // stepped-back clock read the same value again later. That later acceptance is its only place in the order,
    // not where it first arrived, so it is skipped.
    // The step may also come before the arrival: the publish was stamped before it, stayed unanswered through the
    // full disk, and reached the broker after it. So the search starts where that full disk did.
    const fullSince = diskFull
      .filter((fault) => fault.at <= message.at && message.at <= fault.at + fault.durationMs + storeBackoffMillis)
      .reduce((earliest, fault) => Math.min(earliest, fault.at), message.at)
    if (steppedBackBetween(fullSince, firstAcceptedAt.get(key) ?? 0)) continue
    seen.add(key)
    const index = acceptedOrder.get(message.topic)?.get(message.payload)
    if (index === undefined) continue
    if (index < (lastIndex.get(message.topic) ?? -1)) {
      outOfOrder++
      firstOutOfOrder ||= `${keyOf(message)} at ${message.at} (faults then: ${activeAt(run, message.at)})`
    }
    lastIndex.set(message.topic, index)
  }
  if (outOfOrder > 0) violations.push(`${outOfOrder} value(s) arrived before older ones, first: ${firstOutOfOrder}`)

  // 3. Duplicates only from messages in flight when a connection broke.
  // Each acceptance after a backward clock step (above) may be delivered once more.
  const duplicates = [...delivered].reduce(
    (sum, [key, count]) => sum + Math.max(0, count - (acceptedCount.get(key) ?? 1)),
    0
  )
  const breaks = run.faults.filter((fault) => reconnectingFaults.has(fault.kind)).length
  // A restart during a full disk is the exception: the broker's acknowledgements of the rows delivered
  // meanwhile could not be deleted from the outbox, and only memory (`stale`) knew they were done. A restart
  // forgets that, so those rows go out again. That is at-least-once delivery with a disk that cannot record
  // anything; the bound, per such restart, is the values delivered from the start of the full disk to the
  // restart (each restart in one full disk can replay them again). A restart after the disk has room again
  // gets no allowance: the buffer deletes those rows on its way out.
  const replayable = run.faults
    .filter((fault) => fault.kind === "gateway-restart" || fault.kind === "gateway-kill")
    .flatMap((restart) =>
      diskFull
        .filter((fault) => fault.at <= restart.at && restart.at <= fault.at + fault.durationMs)
        .map((fault) => ({ from: fault.at, to: restart.at }))
    )
    .reduce((sum, { from, to }) => sum + values.filter((message) => message.at >= from && message.at <= to).length, 0)
  if (duplicates > IN_FLIGHT * (breaks + 1) + replayable) {
    violations.push(
      `${duplicates} duplicate(s), more than ${IN_FLIGHT} per broken connection (${breaks + 1}) and ${replayable} replayable after a restart during a full disk`
    )
  }

  // 4. The outbox drained.
  if (run.backlog !== 0) violations.push(`${run.backlog} row(s) left in the outbox`)

  // 5. The last health message says online, every device ok, and is current. Times are when the broker got
  // a message, not its `ts`: the gateway's wall clock may have been stepped.
  const topic = healthTopic(topicPrefixOf(run.config), run.config.id)
  const last = run.received
    .filter((message) => message.topic === topic)
    .map((message) => ({ at: message.at, health: decodeHealth(message.payload) }))
    .findLast(({ health }) => health.status === "online")
  if (last === undefined) violations.push("no online health message")
  else {
    const notOk = run.config.devices
      .map((device) => device.id)
      .filter((id) => last.health.devices?.[id]?.status !== "ok")
    if (notOk.length > 0) violations.push(`not ok in the last health message: ${notOk.join(", ")}`)
    if (last.at < totalMs - 3 * run.config.healthIntervalMs) {
      violations.push(`the last health message arrived at ${last.at}, the run ended at ${totalMs}`)
    }
  }

  // 6. Every device delivers values again by the end.
  const recentFrom = totalMs - 5 * 60_000
  for (const device of run.config.devices) {
    const prefix = `${topicPrefixOf(run.config)}/${device.id}/`
    const recent = values.some((message) => message.topic.startsWith(prefix) && message.at >= recentFrom)
    if (!recent) violations.push(`${device.id} delivered nothing in the last 5 minutes`)
  }

  // 6b. No point goes quiet without a reason. Measurements change at least every minute or so, so a silence
  // longer than MAX_SILENCE_MS (or twice the point's usual gap) while nothing on its path (the device, the broker, the gateway's host) failed or
  // was recovering is a stall: a wall-clock step that froze a timer, a lost renewal that nobody noticed.
  const blocking = (device: string) =>
    run.faults.filter(
      (fault) =>
        fault.target === device ||
        fault.kind === "broker-crash" ||
        fault.kind === "broker-partition" ||
        fault.kind === "gateway-partition" ||
        fault.kind === "gateway-restart" ||
        fault.kind === "gateway-kill"
    )
  for (const device of run.config.devices) {
    const prefix = `${topicPrefixOf(run.config)}/${device.id}/`
    const faults = blocking(device.id)
    const byTopic = new Map<string, Array<number>>()
    for (const message of values) {
      if (!message.topic.startsWith(prefix)) continue
      const times = byTopic.get(message.topic) ?? []
      times.push(message.at)
      byTopic.set(message.topic, times)
    }
    let stalls = 0
    let first = ""
    const writable = new Set(device.points.filter((point) => point.writable).map((point) => `${prefix}${point.id}`))
    for (const [pointTopic, times] of byTopic) {
      // A writable point only changes when commanded.
      if (writable.has(pointTopic)) continue
      // A point that only changes every quarter of an hour (a flag) gets a longer leash than a measurement.
      const gaps = times.slice(1).map((time, index) => time - (times[index] ?? time))
      const typical = gaps.toSorted((a, b) => a - b)[Math.floor(gaps.length / 2)] ?? 0
      const limit = Math.max(MAX_SILENCE_MS, 2 * typical)
      for (let index = 1; index < times.length; index++) {
        const from = times[index - 1] ?? 0
        const to = times[index] ?? 0
        if (to - from <= limit) continue
        if (faults.some((fault) => fault.at <= to && from <= fault.at + fault.durationMs + RECOVERY_MS)) continue
        stalls++
        first ||= `${pointTopic} quiet ${Math.round((to - from) / 1000)} s from ${from} (faults then: ${activeAt(run, from)})`
      }
    }
    if (stalls > 0) violations.push(`${device.id}: ${stalls} silence(s) with no fault on its path, first ${first}`)
  }

  // 7. No sockets leak: while running, one connection per Modbus device and the broker; none once stopped.
  const modbus = run.config.devices.filter((device) => device.protocol === "modbus-tcp").length
  if (run.gatewayEnds.running > modbus + 1) {
    violations.push(`the gateway held ${run.gatewayEnds.running} connections, more than ${modbus + 1}`)
  }
  if (run.gatewayEnds.stopped !== 0) violations.push(`${run.gatewayEnds.stopped} connection(s) open after stopping`)
  const bacnet = run.config.devices.filter((device) => device.protocol === "bacnet-ip").length
  if (run.udpEndpointsAfterStop !== bacnet) {
    violations.push(`${run.udpEndpointsAfterStop} UDP endpoint(s) after stopping, expected the ${bacnet} devices'`)
  }

  // 8. The log budget: problems are logged when they start and end, not while they last.
  const budget = PROBLEMS_BASELINE + PROBLEMS_PER_FAULT * run.faults.length
  if (run.problems.length > budget) {
    const counts = new Map<string, number>()
    for (const line of run.problems) counts.set(line, (counts.get(line) ?? 0) + 1)
    const top = [...counts].toSorted((a, b) => b[1] - a[1]).slice(0, 3)
    violations.push(
      `${run.problems.length} warnings and errors for ${run.faults.length} faults (budget ${budget}); most: ${top.map(([line, count]) => `${count}× ${line}`).join("; ")}`
    )
  }

  // 9. Everything the gateway publishes matches the MQTT contract (docs/mqtt-contract.md), field for field: a field
  // without a schema fails here before a consumer sees it. Commands are the senders' (some are invalid on purpose).
  const offContract = new Map<string, number>()
  let firstOffContract = ""
  for (const message of run.received) {
    const kind = contractMessageOf(message.topic, topicPrefixOf(run.config))
    if (kind === undefined || kind === "command") continue
    const decoded = decodeContractMessage(kind, message.payload)
    if (Exit.isSuccess(decoded)) continue
    offContract.set(kind, (offContract.get(kind) ?? 0) + 1)
    if (firstOffContract === "")
      firstOffContract = `${message.topic} ${message.payload}: ${Cause.pretty(decoded.cause)}`
  }
  if (offContract.size > 0) {
    violations.push(
      `messages off the MQTT contract (${[...offContract].map(([kind, count]) => `${count} ${kind}`).join(", ")}), first: ${firstOffContract}`
    )
  }

  const commandCheck = checkCommands(run)
  const { dropped: _dropped, ...outboxSummary } = run.outbox
  violations.push(...commandCheck.violations)

  return {
    violations,
    summary: {
      ...commandCheck.summary,
      ...run.faults.reduce<Record<string, number>>((counts, fault) => {
        counts[fault.kind] = (counts[fault.kind] ?? 0) + 1
        return counts
      }, {}),
      faults: run.faults.length,
      ...outboxSummary,
      lost,
      accepted: run.accepted.length,
      delivered: values.length,
      duplicates,
      problems: run.problems.length,
      datagramsLost: run.datagramsLost
    }
  }
}

/** A run this long gets everywhere, whatever its seed. The nightly runs last a week. */
const LONG_RUN_MS = 3 * 86_400_000

/**
 * What this run never got to, as sentences. No violation says little when no fault struck, no row waited in the
 * outbox or no command was written. A short run may miss some of it by chance, so only one of three days or more is
 * held to all of it.
 */
export const checkCoverage = (run: SimulationRun, totalMs: number): ReadonlyArray<string> => {
  const { summary } = checkInvariants(run, totalMs)
  const wanted = [
    "accepted",
    "delivered",
    ...(totalMs < LONG_RUN_MS
      ? []
      : [
          ...faultKinds,
          "written",
          "stored",
          "duplicates",
          "datagramsLost",
          "strikes",
          "killedWithRows",
          "walsLeft",
          "deletesFailed",
          ...(run.config.buffer !== undefined && run.config.buffer.maxRows < 1_000 ? ["overflowed"] : [])
        ])
  ]
  const missing = wanted.filter((what) => (summary[what] ?? 0) === 0).map((what) => `the run never got to: ${what}`)
  const refused = Object.keys(expectedReason).filter((kind) => !run.commands.some((command) => command.kind === kind))
  return totalMs < LONG_RUN_MS ? missing : [...missing, ...refused.map((kind) => `the run sent no ${kind} command`)]
}
