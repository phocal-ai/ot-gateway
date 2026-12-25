/**
 * The Modbus TCP driver: a planned set of block reads over one client.
 *
 * Client failures become `DriverError`s by tag. A device that refuses one
 * block (a Modbus exception) costs only that block's points, and the other
 * blocks still publish; one refused for its addresses is halved until the
 * refused ones stand alone, and costs only their points (`readPlanned`). A
 * refusal is counted every time but logged only when a block starts being
 * refused and when it reads again, since a misconfigured address is refused on
 * every cycle; an address left out meanwhile counts as a point without a value
 * (`ot_gateway_point_read_failures`), not as a refused request. A transient
 * refusal (busy) is retried a couple of times within the read, as the link
 * resends what was not answered (`resends`); a permanent one (illegal
 * function, address or value) is not. The read fails when every block is
 * refused, or on any timeout or connection problem, since the device is
 * unreachable then.
 *
 * A 64-bit integer beyond ±(2^53 - 1) is not a reading: a JSON number cannot
 * hold it exactly, and its last digits would be published wrong without a
 * sign of it. It costs only that point, counted every time and logged when it
 * starts and when the point reads a value that fits again.
 */
import * as NodeSocket from "@effect/platform-node/NodeSocket"
import { DriverError, driverRefusals, makeLogLimit, monotonicMillis, pointReadFailures } from "@ot-gateway/core"
import type { Driver, ModbusDevice, ModbusPoint, Network, Reading, WriteValue } from "@ot-gateway/core"
import { Clock, Duration, Effect, Metric, Schedule } from "effect"
import { makeModbusClient, makeModbusLink } from "./Client.ts"
import type { ModbusClient, ModbusClientError, ModbusLink } from "./Client.ts"
import {
  encodeValue,
  ExceptionCode,
  exceedsSafeInteger,
  exceptionName,
  FunctionCode,
  isGatewayException,
  isTransientException
} from "./Frame.ts"
import type { WriteRequest } from "./Frame.ts"
import { halvesOf, joined, planReads, readAcross, runsOf, valueFromBits, valueFromRegisters } from "./Plan.ts"
import type { PlanOptions, ReadBlock } from "./Plan.ts"

export interface ModbusDriverOptions extends PlanOptions {
  /** Time allowed to open the TCP connection (default 3 s). */
  readonly connectTimeout?: Duration.Input
  /** Time allowed for one request (default 2 s). */
  readonly requestTimeout?: Duration.Input
  /** Connect through this network instead of Node's (a simulation). */
  readonly network?: Pick<Network, "tcp">
}

/** How often a read is sent again when its unit does not answer: a noisy serial line loses one now and then. */
export const RESENDS = 2

/**
 * Retry a block the device is busy with within the same read. The link resends what was not answered, and other
 * failures are left to the pipeline's retry.
 */
const transientRetry = {
  schedule: Schedule.exponential("100 millis").pipe(Schedule.jittered),
  times: 2,
  while: (error: ModbusClientError) =>
    error._tag === "ModbusException" &&
    isTransientException(error.exceptionCode) &&
    !isGatewayException(error.exceptionCode)
}

/** A point whose registers hold a 64-bit integer no number holds exactly, with that integer. */
interface Inexact {
  readonly point: ModbusPoint
  readonly exact: bigint
}

/** What one block's answer gave: its points' values, and the points left out because a number cannot hold theirs. */
interface BlockRead {
  readonly readings: ReadonlyArray<Reading>
  readonly inexact: ReadonlyArray<Inexact>
}

/** What a person reads about a 64-bit value that is left out. */
const inexactMessage = (point: ModbusPoint, exact: bigint) =>
  `the registers read as ${exact} (${point.dataType}, byte order ${point.byteOrder}), beyond what a number holds exactly (2^53): not a counter value, or the wrong byteOrder (ot-gateway probe shows each)`

/** Read one block and pick its points' values out of the result. */
const readBlock = Effect.fnUntraced(function* (client: ModbusClient, block: ReadBlock) {
  const { address, quantity, points } = block
  switch (block.functionCode) {
    case FunctionCode.ReadCoils:
    case FunctionCode.ReadDiscreteInputs: {
      const bits = yield* client.readBits(block.functionCode, address, quantity)
      const timestamp = yield* Clock.currentTimeMillis
      const read: BlockRead = {
        readings: points.map((point) => ({ pointId: point.id, value: valueFromBits(point, address, bits), timestamp })),
        inexact: []
      }
      return read
    }
    case FunctionCode.ReadHoldingRegisters:
    case FunctionCode.ReadInputRegisters: {
      const registers = yield* client.readRegisters(block.functionCode, address, quantity)
      const timestamp = yield* Clock.currentTimeMillis
      const readings: Array<Reading> = []
      const inexact: Array<Inexact> = []
      for (const point of points) {
        const offset = point.address - address
        const exact =
          point.bit === undefined
            ? exceedsSafeInteger(registers.slice(offset, offset + 4), point.dataType, point.byteOrder)
            : undefined
        if (exact === undefined) {
          readings.push({ pointId: point.id, value: valueFromRegisters(point, address, registers), timestamp })
        } else {
          inexact.push({ point, exact })
          readings.push({ pointId: point.id, value: Number.NaN, timestamp, unusable: inexactMessage(point, exact) })
        }
      }
      const read: BlockRead = { readings, inexact }
      return read
    }
  }
})

/** Log annotations naming a block and its points. */
const blockAnnotations = (block: ReadBlock) => ({
  table: block.table,
  address: block.address,
  quantity: block.quantity,
  points: block.points.map((point) => point.id).join(",")
})

/** A block's name for the limit on its log lines: with a space, which no point id has, so the two never share one. */
const blockKey = (block: ReadBlock) => `${block.table} ${block.address}`

/** How a block the device refused as a whole is read; changed in place as each answer comes, so an interrupt loses none. */
interface Division {
  /** The parts that answered once, asked at every read, also while the device refuses them (`missed`). */
  answered: Array<ReadBlock>
  /** The parts still to ask: the search goes on with them, over several reads if need be. */
  pending: Array<ReadBlock>
  /** Those of `answered` the device refuses now, with since when (monotonic ms) and for how many reads. */
  readonly missed: Map<ReadBlock, { readonly since: number; readonly reads: number }>
  /** The parts left out: down to one address, or with no room to halve them. */
  refused: Array<ReadBlock>
  /** Those of `refused` still to be asked again, once the finding is old. */
  again: Array<ReadBlock>
  reason: string
  /** Refusals in a row, no part answering. */
  fruitless: number
  /** The search found nothing that answers: the block is asked as a whole at every read instead. */
  gaveUp: boolean
  /** The first search came to its end. */
  settled: boolean
  /** Something answers that did not when the parts were last joined, so neighbours may answer as one read. */
  join: boolean
  longestAnswered: number
  shortestRefused: number
  /** When the block is asked as a whole, and what was refused again (monotonic ms). */
  until: number
  waitMs: number
}

/**
 * How long a finding holds: short at first, since a device that is starting refuses addresses it has a moment later,
 * then twice as long each time it is confirmed.
 */
const FIRST_WAIT_MS = 10_000
const LONGEST_WAIT_MS = 600_000

/** Requests one read may spend on searching, over all blocks: enough to find two wrong addresses among 125. */
const SEARCH_REQUESTS = 32

/**
 * Parts all of a device's divided blocks may have together; what would need more is left out. Parts that answer again
 * may go over it by one read's searches, until they are joined.
 */
const MAX_PARTS = 64

/** A length limit below this is left to the config: a wrong guess would cost many short reads. */
const SHORTEST_FOUND = 8

/** Halves, quarters, eighths and sixteenths of a block, and none answered: the device refuses all of it. */
const MAX_FRUITLESS = 30

/**
 * How long a part that answered may be refused before it is halved in its turn: a device that is starting has it back
 * soon, and as it was. Longer when the block's other parts are refused as well.
 */
const PATIENCE_MS = 60_000
const LONG_PATIENCE_MS = 600_000
const PATIENCE_READS = 3

const without = (parts: ReadonlyArray<ReadBlock>, part: ReadBlock) => parts.filter((other) => other !== part)

/** The most points one log line names. */
const NAMED_POINTS = 20

/** One read of the device, over its blocks. */
interface Cycle {
  /** Whether the device itself answered yet, a refusal included. */
  heard: boolean
  requests: number
  /** Requests left for searching. */
  searches: number
}

/** Whether an exception is about the addresses asked, so that others of the block may still be readable. */
const isAddressRefusal = (code: number) =>
  code === ExceptionCode.IllegalDataAddress || code === ExceptionCode.IllegalDataValue

/** A driver over an existing client. `makeModbusDriver` builds the client; tests can pass their own. */
export const makeModbusDriverFromClient = (
  device: ModbusDevice,
  client: ModbusClient,
  options: PlanOptions = {}
): Driver => {
  /** The longest reads the device takes, as configured or, once it refused one for its length, as found. */
  const longest = { registers: device.maxRegistersPerRead, bits: device.maxBitsPerRead }
  const plan = () => planReads(device.points, { maxRegisters: longest.registers, maxBits: longest.bits, ...options })
  let blocks = plan()
  /** `longest` changed since `blocks` were planned. */
  let replan = false
  const fail = (reason: DriverError["reason"], message: string) =>
    Effect.fail(new DriverError({ device: device.id, reason, message }))

  /** A block or point that keeps changing back and forth writes a few lines an hour, not one a cycle. */
  const logLimit = makeLogLimit()

  /** What the device refuses right now, per planned block; logged when it changes. */
  const refusedNow = new Map<ReadBlock, string>()

  /** `refused`: the points without a value; none when the block only had to be read in smaller parts. */
  const recordRefusal = Effect.fnUntraced(function* (
    block: ReadBlock,
    reason: string,
    refused: ReadonlyArray<ModbusPoint>
  ) {
    const ids = refused.map((point) => point.id)
    const state = `${reason} ${ids.join(",")}`
    if (refusedNow.get(block) === state) return
    refusedNow.set(block, state)
    const more = ids.length - NAMED_POINTS
    const points = `${ids.slice(0, NAMED_POINTS).join(",")}${more > 0 ? ` and ${more} more` : ""}`
    yield* logLimit.changed(
      blockKey(block),
      (ids.length === 0
        ? Effect.logInfo("device refused a read as a whole, but not in smaller parts; reading those")
        : Effect.logWarning("device refused a read; counting further refusals without logging them")
      ).pipe(Effect.annotateLogs({ ...blockAnnotations(block), reason, ...(ids.length === 0 ? {} : { points }) }))
    )
  })

  const recordAnswer = (block: ReadBlock) =>
    refusedNow.delete(block)
      ? logLimit.changed(
          blockKey(block),
          Effect.logInfo("device answers a block it refused before").pipe(Effect.annotateLogs(blockAnnotations(block)))
        )
      : Effect.void

  /** How the blocks refused as a whole are read meanwhile. */
  const divisions = new Map<ReadBlock, Division>()
  let turn = 0

  /** The points whose last value was a 64-bit integer beyond what a number holds exactly. */
  const inexactPoints = new Set<string>()

  /** Counts each value left out, and logs a point when it starts and when it reads a value that fits again. */
  const reportInexact = Effect.fnUntraced(function* (block: ReadBlock, read: BlockRead) {
    if (read.inexact.length > 0) {
      yield* Metric.update(Metric.withAttributes(pointReadFailures, { reason: "not_exact" }), read.inexact.length)
    }
    for (const { point, exact } of read.inexact) {
      if (inexactPoints.has(point.id)) continue
      inexactPoints.add(point.id)
      yield* logLimit.changed(
        point.id,
        Effect.logWarning(
          "64-bit value is beyond what a number holds exactly (2^53), not publishing it; is the byte order right?"
        ).pipe(
          Effect.annotateLogs({
            point: point.id,
            table: block.table,
            address: point.address,
            dataType: point.dataType,
            byteOrder: point.byteOrder,
            raw: exact.toString()
          })
        )
      )
    }
    if (inexactPoints.size === 0) return
    for (const reading of read.readings) {
      if (reading.unusable !== undefined || !inexactPoints.delete(reading.pointId)) continue
      yield* logLimit.changed(
        reading.pointId,
        Effect.logInfo("point reads a value a number holds exactly again").pipe(
          Effect.annotateLogs({ point: reading.pointId })
        )
      )
    }
  })

  /** How many more parts the divided blocks may have. */
  const room = () =>
    [...divisions.values()].reduce((left, { answered, pending }) => left - answered.length - pending.length, MAX_PARTS)

  /** Every part of `block` answers, and nothing longer: the device limits the length of a read. */
  const shorten = Effect.fnUntraced(function* (block: ReadBlock, quantity: number) {
    const kind = block.table === "coil" || block.table === "discrete" ? "bits" : "registers"
    if ((longest[kind] ?? Number.POSITIVE_INFINITY) <= quantity) return
    longest[kind] = quantity
    replan = true
    yield* Effect.logWarning(
      `device refuses reads this long; reading at most ${quantity} ${kind} at once from now on (${kind === "bits" ? "maxBitsPerRead" : "maxRegistersPerRead"} sets it)`
    ).pipe(Effect.annotateLogs({ table: block.table, address: block.address, quantity: block.quantity }))
  })

  /**
   * Read one planned block. One refused for its addresses is halved until the refused ones stand alone, so one wrong
   * address costs its own points only. What was found holds for `waitMs`: until then the refused addresses are left
   * out, then the block is asked as a whole, and they are when it is refused again. A part that answered
   * once is asked at every read, whatever the device says for a while. A block refused only for its length shortens
   * every later read instead (`shorten`).
   */
  const readPlanned = Effect.fnUntraced(function* (block: ReadBlock, cycle: Cycle) {
    /** The part's readings, or why the device refused it. */
    const ask = (part: ReadBlock) =>
      Effect.suspend(() => {
        cycle.requests++
        return readBlock(client, part)
      }).pipe(
        Effect.retry(transientRetry),
        Effect.tap((read) => reportInexact(part, read)),
        Effect.map((read) => ({ readings: read.readings })),
        Effect.catchTag("ModbusException", (error) => {
          const reason = exceptionName(error.exceptionCode)
          const refused = { reason, byAddress: isAddressRefusal(error.exceptionCode) }
          return Metric.update(Metric.withAttributes(driverRefusals, { exception: reason }), 1).pipe(
            Effect.andThen(
              // The gateway said that the unit does not answer: its other blocks would only take the line again.
              isGatewayException(error.exceptionCode) && !cycle.heard
                ? fail("protocol", `device refused every read (${reason})`)
                : Effect.succeed(refused)
            )
          )
        }),
        Effect.tap(() => Effect.sync(() => (cycle.heard = true)))
      )

    const now = yield* monotonicMillis
    let division = divisions.get(block)
    const due = division === undefined || now >= division.until
    if (division === undefined || due || division.gaveUp) {
      const whole = yield* ask(block)
      if ("readings" in whole) {
        divisions.delete(block)
        yield* recordAnswer(block)
        return whole
      }
      const waitMs = division === undefined ? FIRST_WAIT_MS : Math.min(division.waitMs * 2, LONGEST_WAIT_MS)
      const halves = halvesOf(block)
      if (division !== undefined && !division.gaveUp) {
        // What was found is kept, so asking for the rest again costs no value. Busy says nothing: due at the next read.
        if (whole.byAddress) {
          if (division.again.length === 0) {
            division.again = division.refused.toSorted((a, b) => b.points.length - a.points.length)
          }
          division.waitMs = waitMs
          division.until = now + waitMs
        }
      } else if (whole.byAddress && due && halves !== undefined && room() >= 2) {
        division = {
          answered: [],
          missed: new Map(),
          pending: [...halves],
          refused: [],
          again: [],
          reason: whole.reason,
          fruitless: 0,
          gaveUp: false,
          settled: false,
          join: true,
          longestAnswered: 0,
          shortestRefused: block.quantity,
          until: now + waitMs,
          waitMs
        }
        divisions.set(block, division)
      } else {
        yield* recordRefusal(block, whole.reason, block.points)
        return whole
      }
    }

    const found = division
    const readings: Array<Reading> = []
    let busy: { readonly reason: string; readonly points: ReadonlyArray<ModbusPoint> } | undefined

    for (const part of found.answered) {
      const answer = yield* ask(part)
      if ("readings" in answer) {
        readings.push(...answer.readings)
        found.missed.delete(part)
      } else if (answer.byAddress) {
        const before = found.missed.get(part)
        found.missed.set(part, { since: before?.since ?? now, reads: (before?.reads ?? 0) + 1 })
      } else busy = { reason: answer.reason, points: part.points }
    }
    const patience = readings.length > 0 ? PATIENCE_MS : LONG_PATIENCE_MS
    for (const [part, { since, reads }] of found.missed) {
      if (reads < PATIENCE_READS || now - since < patience) continue
      found.missed.delete(part)
      found.answered = without(found.answered, part)
      found.waitMs = FIRST_WAIT_MS
      found.until = Math.min(found.until, now + FIRST_WAIT_MS)
      const halves = halvesOf(part)
      if (halves !== undefined && room() >= 2) found.pending.push(...halves)
      else found.refused.push(part)
    }

    for (
      let part = found.again[0];
      part !== undefined && cycle.searches > 0 && room() > -SEARCH_REQUESTS;
      part = found.again[0]
    ) {
      cycle.searches--
      const answer = yield* ask(part)
      if (!("readings" in answer) && !answer.byAddress) {
        busy = { reason: answer.reason, points: part.points }
        break
      }
      found.again.shift()
      const halves = "readings" in answer ? undefined : halvesOf(part)
      if ("readings" in answer) {
        readings.push(...answer.readings)
        found.join = true
        found.waitMs = FIRST_WAIT_MS
        found.until = Math.min(found.until, now + FIRST_WAIT_MS)
        // Also with no room left: joined below, it makes room.
        found.answered.push(part)
        found.fruitless = 0
      } else if (halves !== undefined && room() >= 2) found.pending.push(...halves)
      else continue
      found.refused = without(found.refused, part)
    }

    const hopeless = () => found.answered.length === 0 && found.fruitless >= MAX_FRUITLESS
    for (
      let part = found.pending[0];
      part !== undefined && cycle.searches > 0 && !hopeless();
      part = found.pending[0]
    ) {
      cycle.searches--
      const answer = yield* ask(part)
      if (!("readings" in answer) && !answer.byAddress) {
        busy = { reason: answer.reason, points: part.points }
        break
      }
      found.pending.shift()
      if ("readings" in answer) {
        readings.push(...answer.readings)
        found.answered.push(part)
        found.fruitless = 0
        found.join = true
        found.longestAnswered = Math.max(found.longestAnswered, part.quantity)
        continue
      }
      found.fruitless++
      found.shortestRefused = Math.min(found.shortestRefused, part.quantity)
      const halves = halvesOf(part)
      if (halves !== undefined && room() >= 2) found.pending.push(...halves)
      else found.refused.push(part)
    }

    if (busy !== undefined) yield* recordRefusal(block, busy.reason, busy.points)
    else if (hopeless() || found.answered.length + found.pending.length === 0) {
      Object.assign(found, { gaveUp: true, pending: [], refused: [], again: [] })
      yield* recordRefusal(block, found.reason, block.points)
    } else if (found.pending.length === 0 && (found.again.length === 0 || room() < 1)) {
      const lengthOnly =
        !found.settled &&
        found.refused.length + found.missed.size === 0 &&
        found.shortestRefused > found.longestAnswered &&
        found.longestAnswered >= SHORTEST_FOUND
      found.settled = true
      // Asked once more: a device that has just started may answer the whole block by now.
      const whole = lengthOnly ? yield* ask(block) : undefined
      const middle = halvesOf(block)?.[1].address ?? block.address
      const across =
        whole !== undefined && "byAddress" in whole && whole.byAddress
          ? readAcross(block, middle, found.longestAnswered)
          : undefined
      if (whole !== undefined && "readings" in whole) divisions.delete(block)
      // No longer than a part that answered: refused, there is a boundary that no read may cross.
      else if (across !== undefined && "readings" in (yield* ask(across))) yield* shorten(block, found.longestAnswered)
      else {
        const refused = [...found.refused, ...found.missed.keys()].flatMap((part) => part.points)
        yield* recordRefusal(block, found.reason, refused)
        // The parts have been read above, so a run that is refused as one read costs a request and no value.
        const runs =
          found.join && refused.length > 0
            ? [
                ...runsOf(
                  found.answered.filter((part) => !found.missed.has(part)),
                  refused
                )
              ]
            : []
        let progress = cycle.searches === 0
        for (let run = runs.shift(); run !== undefined && cycle.searches > 0; run = runs.shift()) {
          cycle.searches--
          const parts = new Set(run)
          const one = joined(block, run)
          if ("readings" in (yield* ask(one))) {
            found.answered = [...found.answered.filter((part) => !parts.has(part)), one]
            progress = true
          } else {
            const half = Math.ceil(run.length / 2)
            runs.push(...[run.slice(0, half), run.slice(half)].filter((each) => each.length > 1))
          }
        }
        // On at the next read when the requests ran out, unless they were all in vain.
        found.join = progress && cycle.searches === 0
      }
    }
    return readings.length === 0 ? { reason: busy?.reason ?? found.reason } : { readings }
  })

  /** Read the wanted blocks; a block is read as a whole, so every point in it comes along. */
  const readBlocks = (isWanted: (block: ReadBlock) => boolean) =>
    Effect.gen(function* () {
      if (replan) {
        blocks = plan()
        divisions.clear()
        refusedNow.clear()
        replan = false
      }
      const inOrder = blocks.filter(isWanted)
      // While something is searched, each read starts at another block, so none takes the search's requests for good.
      const first = divisions.size === 0 ? 0 : turn++ % Math.max(1, inOrder.length)
      const wanted = [...inOrder.slice(first), ...inOrder.slice(0, first)]
      const readings: Array<Reading> = []
      const refusals: Array<string> = []
      const cycle: Cycle = { heard: false, requests: 0, searches: SEARCH_REQUESTS }
      for (const block of wanted) {
        const read = yield* readPlanned(block, cycle)
        const got = "readings" in read ? read.readings : []
        readings.push(...got)
        if ("reason" in read) refusals.push(read.reason)
        // A value that is there but unusable is a reading too, counted by `reportInexact`.
        const missing = block.points.length - got.length
        if (missing > 0) yield* Metric.update(Metric.withAttributes(pointReadFailures, { reason: "refused" }), missing)
      }
      yield* logLimit.settle
      yield* Effect.annotateCurrentSpan({
        "ot_gateway.requests": cycle.requests,
        "ot_gateway.refused": refusals.length
      })
      // Only every block refused is the device refusing: a few blocks due at this tick are counted and logged above.
      if (wanted.length === blocks.length && wanted.length > 0 && refusals.length === wanted.length) {
        return yield* new DriverError({
          device: device.id,
          reason: "protocol",
          message: `device refused every read (${[...new Set(refusals)].join(", ")})`
        })
      }
      return readings
    }).pipe(
      Effect.catchTags({
        ModbusTimeout: (error) => fail("timeout", error.message),
        ModbusConnectionError: (error) => fail("connection", error.message),
        ModbusFrameError: (error) => fail("invalid-response", error.message)
      })
    )

  return {
    deviceId: device.id,
    points: device.points,
    retriesTimeouts: true,
    readAll: readBlocks(() => true),
    readPoints: (pointIds) => readBlocks((block) => block.points.some((point) => pointIds.has(point.id))),
    write: (pointId, value, notAfter) =>
      Effect.gen(function* () {
        const point = device.points.find((candidate) => candidate.id === pointId)
        if (point === undefined) return yield* fail("configuration", `no point ${pointId}`)
        const request = writeRequestFor(point, value)
        if (typeof request === "string") return yield* fail("configuration", `${pointId}: ${request}`)
        yield* client.write(request, notAfter)
      }).pipe(
        Effect.catchTags({
          ModbusException: (error) =>
            fail("protocol", `device refused the write: ${exceptionName(error.exceptionCode)}`),
          ModbusTimeout: (error) => fail("timeout", error.message),
          ModbusConnectionError: (error) => fail("connection", error.message),
          ModbusFrameError: (error) => fail("invalid-response", error.message)
        })
      )
  }
}

/**
 * Integer ranges of the register types; floats take any finite number. A
 * 64-bit integer is written exactly up to ±2^53, as far as a number reaches.
 */
const integerRange = {
  int16: [-32_768, 32_767],
  uint16: [0, 65_535],
  int32: [-(2 ** 31), 2 ** 31 - 1],
  uint32: [0, 2 ** 32 - 1],
  int64: [Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER],
  uint64: [0, Number.MAX_SAFE_INTEGER]
} as const

/**
 * The request that writes `value` to `point`, or why it cannot: a coil takes
 * FC 05; a one-register holding value FC 06; a 32-bit one FC 16, so both
 * halves change together. Integers must be whole and fit their type: a
 * truncated or wrapped value would be a different command than the one given.
 */
export const writeRequestFor = (point: ModbusPoint, value: WriteValue): WriteRequest | string => {
  if (value === null) return "Modbus has nothing to release; write a value"
  if (point.bit !== undefined) return "a bit of a register cannot be written"
  if (point.table === "coil") {
    if (typeof value !== "boolean") return "a coil takes true or false"
    return { functionCode: FunctionCode.WriteSingleCoil, address: point.address, value }
  }
  if (point.table !== "holding")
    return `${point.table} ${point.table === "input" ? "registers" : "inputs"} are read-only`
  if (point.dataType === "bool") {
    if (typeof value !== "boolean") return "a bool register takes true or false"
    return { functionCode: FunctionCode.WriteSingleRegister, address: point.address, value: value ? 1 : 0 }
  }
  if (typeof value !== "number" || !Number.isFinite(value)) return `a ${point.dataType} takes a finite number`
  if (point.dataType !== "float32" && point.dataType !== "float64") {
    const [minimum, maximum] = integerRange[point.dataType]
    if (!Number.isInteger(value)) return `${value} is not a whole number, as a ${point.dataType} needs`
    if (value < minimum || value > maximum) return `${value} does not fit a ${point.dataType}`
  }
  const registers = encodeValue(value, point.dataType, point.byteOrder)
  const [first] = registers
  return registers.length === 1 && first !== undefined
    ? { functionCode: FunctionCode.WriteSingleRegister, address: point.address, value: first }
    : { functionCode: FunctionCode.WriteMultipleRegisters, address: point.address, values: registers }
}

/**
 * Build the driver for a `modbus-tcp` device. The TCP connection opens on the
 * first read and closes with the scope.
 */
export const makeModbusDriver = Effect.fn("makeModbusDriver")(function* (
  device: ModbusDevice,
  options: ModbusDriverOptions = {}
) {
  const target = { host: device.host, port: device.port, openTimeout: options.connectTimeout ?? "3 seconds" }
  const socket = yield* options.network ? options.network.tcp(target) : NodeSocket.makeNet(target)
  const client = yield* makeModbusClient(socket, {
    unitId: device.unitId,
    endpoint: endpointText(device),
    requestGap: Duration.millis(device.requestGapMs),
    resends: RESENDS,
    ...(options.requestTimeout === undefined ? {} : { requestTimeout: options.requestTimeout })
  })
  return makeModbusDriverFromClient(device, client, options)
})

/** Where a device is reached. Devices with the same endpoint share one connection. */
export const endpointOf = (device: Pick<ModbusDevice, "host" | "port">): string =>
  `${device.host.toLowerCase()}:${device.port}`

/** `host:port` as an error message names it, an IPv6 host in brackets: `[fd00::5]:502`. */
export const endpointText = (device: Pick<ModbusDevice, "host" | "port">): string =>
  device.host.includes(":") ? `[${device.host}]:${device.port}` : `${device.host}:${device.port}`

export type ModbusLinksOptions = Pick<ModbusDriverOptions, "connectTimeout" | "requestTimeout" | "network">

/**
 * One link per endpoint among `devices`, by `endpointOf`, for as long as the
 * scope lasts; each connects on its first request. Devices behind one Modbus
 * TCP gateway share its link, and with it one request at a time and the
 * largest `requestGapMs` among them: the gap protects the gateway's serial
 * bus, whichever device the request is for.
 */
export const makeModbusLinks = Effect.fn("makeModbusLinks")(function* (
  devices: ReadonlyArray<ModbusDevice>,
  options: ModbusLinksOptions = {}
) {
  const groups = new Map<string, Array<ModbusDevice>>()
  for (const device of devices) {
    const key = endpointOf(device)
    groups.set(key, [...(groups.get(key) ?? []), device])
  }
  const links = new Map<string, ModbusLink>()
  for (const [key, group] of groups) {
    const [first] = group
    if (first === undefined) continue
    const target = { host: first.host, port: first.port, openTimeout: options.connectTimeout ?? "3 seconds" }
    const socket = yield* options.network ? options.network.tcp(target) : NodeSocket.makeNet(target)
    const gap = Math.max(...group.map((device) => device.requestGapMs))
    links.set(
      key,
      yield* makeModbusLink(socket, {
        endpoint: endpointText(first),
        requestGap: Duration.millis(gap),
        resends: RESENDS,
        ...(options.requestTimeout === undefined ? {} : { requestTimeout: options.requestTimeout })
      })
    )
    if (group.length > 1) {
      yield* Effect.logInfo("devices share one connection").pipe(
        Effect.annotateLogs({
          endpoint: key,
          devices: group.map((device) => `${device.id} (unit ${device.unitId})`).join(", "),
          requestGapMs: gap
        })
      )
    }
  }
  const shared: ReadonlyMap<string, ModbusLink> = links
  return shared
})
