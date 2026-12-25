/**
 * The Modbus TCP driver: a planned set of block reads over one client.
 *
 * Client failures become `DriverError`s by tag. A device that refuses one
 * block (a Modbus exception) costs only that block's points, and the other
 * blocks still publish; one refused for its addresses is halved until the
 * refused ones stand alone, and costs only their points. A refusal is counted
 * every time but logged only when a block starts being refused and when it
 * reads again, since a misconfigured address is refused on every cycle. A
 * transient refusal (busy) is retried a couple of times within the read, as
 * the link resends what was not answered (`resends`); a permanent one (illegal function, address or value) is not. The read
 * fails when every block is refused, or on any timeout or connection
 * problem, since the device is unreachable then.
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
import { halvesOf, planReads, valueFromBits, valueFromRegisters } from "./Plan.ts"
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

/** How a block the device refused as a whole is read. */
interface Division {
  /** The parts to ask, none when the device refused every address. */
  readonly parts: ReadonlyArray<ReadBlock>
  /** The points whose address the device refused on its own: not asked. */
  readonly refused: ReadonlyArray<ModbusPoint>
  readonly reason: string
  /** When the block is asked as a whole again (monotonic ms). */
  readonly until: number
}

/** A wrong address may be right after a change on the device; finding it again costs a dozen requests or so. */
const ASK_WHOLE_AGAIN_MS = 600_000

/** Halvings in one read of one block, two requests each; what is left goes on in the next read. */
const MAX_HALVINGS = 16

/** Whether an exception is about the addresses asked, so that others of the block may still be readable. */
const isAddressRefusal = (code: number) =>
  code === ExceptionCode.IllegalDataAddress || code === ExceptionCode.IllegalDataValue

/** A driver over an existing client. `makeModbusDriver` builds the client; tests can pass their own. */
export const makeModbusDriverFromClient = (
  device: ModbusDevice,
  client: ModbusClient,
  options: PlanOptions = {}
): Driver => {
  const blocks = planReads(device.points, {
    maxRegisters: device.maxRegistersPerRead,
    maxBits: device.maxBitsPerRead,
    ...options
  })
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
    if (refused.length > 0) {
      yield* Metric.update(Metric.withAttributes(pointReadFailures, { reason: "refused" }), refused.length)
    }
    const points = refused.map((point) => point.id).join(",")
    const state = `${reason} ${points}`
    if (refusedNow.get(block) === state) return
    refusedNow.set(block, state)
    yield* logLimit.changed(
      blockKey(block),
      (refused.length === 0
        ? Effect.logInfo("device refused a read as a whole, but not in smaller parts; reading those")
        : Effect.logWarning("device refused a read; counting further refusals without logging them")
      ).pipe(Effect.annotateLogs({ reason, ...blockAnnotations(block), ...(refused.length === 0 ? {} : { points }) }))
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

  /**
   * Read one planned block. One refused for its addresses is halved until the refused ones stand alone, so one wrong
   * address costs its own points only. What was found is kept: the next reads leave the refused addresses out, until
   * the block is asked as a whole again after `ASK_WHOLE_AGAIN_MS`. A block refused address by address is asked as a
   * whole meanwhile, one request a read.
   */
  const readPlanned = Effect.fnUntraced(function* (block: ReadBlock, seen: { heard: boolean }) {
    /** The part's readings, or why the device refused it. */
    const ask = (part: ReadBlock) =>
      readBlock(client, part).pipe(
        Effect.retry(transientRetry),
        Effect.tap((read) => reportInexact(part, read)),
        Effect.map((read) => ({ readings: read.readings })),
        Effect.catchTag("ModbusException", (error) => {
          const reason = exceptionName(error.exceptionCode)
          const refused = { reason, byAddress: isAddressRefusal(error.exceptionCode) }
          return Metric.update(Metric.withAttributes(driverRefusals, { exception: reason }), 1).pipe(
            Effect.andThen(
              // The gateway said that the unit does not answer: its other blocks would only take the line again.
              isGatewayException(error.exceptionCode) && !seen.heard
                ? fail("protocol", `device refused every read (${reason})`)
                : Effect.succeed(refused)
            )
          )
        }),
        Effect.tap(() => Effect.sync(() => (seen.heard = true)))
      )

    const now = yield* monotonicMillis
    const kept = divisions.get(block)
    const division = kept !== undefined && now < kept.until ? kept : undefined
    let reason = division?.reason ?? ""
    let toAsk: Array<ReadBlock> = [...(division?.parts ?? [])]
    const refused = [...(division?.refused ?? [])]
    if (toAsk.length === 0) {
      const whole = yield* ask(block)
      if ("readings" in whole) {
        divisions.delete(block)
        yield* recordAnswer(block)
        return whole
      }
      const halves = whole.byAddress && division === undefined ? halvesOf(block) : undefined
      if (halves === undefined) {
        yield* recordRefusal(block, whole.reason, block.points)
        return whole
      }
      reason = whole.reason
      toAsk = [...halves]
    }
    const until = division?.until ?? now + ASK_WHOLE_AGAIN_MS
    const readings: Array<Reading> = []
    /** The parts for the next read: those that answered, and those there was no room to halve further in this one. */
    const parts: Array<ReadBlock> = []
    const failedNow: Array<ModbusPoint> = []
    let halvings = 0
    let searching = false
    for (let part = toAsk.shift(); part !== undefined; part = toAsk.shift()) {
      const answer = yield* ask(part)
      if ("readings" in answer) {
        readings.push(...answer.readings)
        parts.push(part)
      } else {
        reason = answer.reason
        const halves = answer.byAddress ? halvesOf(part) : undefined
        if (!answer.byAddress) {
          failedNow.push(...part.points)
          parts.push(part)
        } else if (halves === undefined) {
          refused.push(...part.points)
        } else if (halvings < MAX_HALVINGS) {
          halvings++
          toAsk.unshift(...halves)
        } else {
          searching = true
          parts.push(...halves)
        }
      }
      // Kept after every answer: a read cut short by the cycle's deadline goes on from here the next time.
      divisions.set(block, { parts: [...parts, ...toAsk], refused: [...refused], reason, until })
    }
    if (!searching) {
      yield* recordRefusal(block, reason, parts.length === 0 ? block.points : [...refused, ...failedNow])
    }
    return readings.length === 0 ? { reason } : { readings }
  })

  /** Read `wanted` blocks; a block is read as a whole, so every point in it comes along. */
  const readBlocks = (wanted: ReadonlyArray<ReadBlock>) =>
    Effect.gen(function* () {
      const readings: Array<Reading> = []
      const refusals: Array<string> = []
      const seen = { heard: false }
      for (const block of wanted) {
        const read = yield* readPlanned(block, seen)
        if ("readings" in read) readings.push(...read.readings)
        else refusals.push(read.reason)
      }
      yield* logLimit.settle
      yield* Effect.annotateCurrentSpan({ "ot_gateway.requests": wanted.length, "ot_gateway.refused": refusals.length })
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
    readAll: readBlocks(blocks),
    readPoints: (pointIds) =>
      readBlocks(blocks.filter((block) => block.points.some((point) => pointIds.has(point.id)))),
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
