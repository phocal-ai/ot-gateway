/**
 * Read planning: group a device's points into as few Modbus requests as the
 * protocol allows, and pick each point's value back out of the result.
 *
 * Pure, so the grouping rules are tested without a socket.
 */
import type { ModbusPoint } from "@ot-gateway/core"
import { decodeValue, FunctionCode, maxReadQuantity, registerCount } from "./Frame.ts"
import type { ReadCode } from "./Frame.ts"

export type Table = ModbusPoint["table"]

const functionCodeFor: Record<Table, ReadCode> = {
  coil: FunctionCode.ReadCoils,
  discrete: FunctionCode.ReadDiscreteInputs,
  holding: FunctionCode.ReadHoldingRegisters,
  input: FunctionCode.ReadInputRegisters
}

const isBitTable = (table: Table) => table === "coil" || table === "discrete"

/** Addresses a point occupies: one bit, or one or two registers. */
export const pointWidth = (point: ModbusPoint): number => (isBitTable(point.table) ? 1 : registerCount(point.dataType))

/** One request covering a contiguous run of addresses in one table. */
export interface ReadBlock {
  readonly table: Table
  readonly functionCode: ReadCode
  readonly address: number
  readonly quantity: number
  readonly points: ReadonlyArray<ModbusPoint>
}

export interface PlanOptions {
  /**
   * Unused addresses a block may span to join two points (default 0). Some
   * devices answer "illegal data address" for any unmapped address in a
   * range, so merging across gaps is opt-in.
   */
  readonly maxGap?: number
  /** Most registers in one read (default and at most 125, §6.3); some devices refuse longer reads. */
  readonly maxRegisters?: number
  /** Most coils or discrete inputs in one read (default and at most 2000, §6.1). */
  readonly maxBits?: number
}

/**
 * Group points into read blocks: per table, sorted by address, merging a
 * point into the current block while it fits the gap rule and the quantity
 * limit (the protocol's 125 registers or 2000 bits, or the device's lower one).
 * Several points may read the same address (bits of one register).
 */
export const planReads = (points: ReadonlyArray<ModbusPoint>, options: PlanOptions = {}): ReadonlyArray<ReadBlock> => {
  const maxGap = options.maxGap ?? 0
  const blocks: Array<ReadBlock> = []
  for (const table of ["holding", "input", "coil", "discrete"] as const) {
    const sorted = points.filter((p) => p.table === table).toSorted((a, b) => a.address - b.address)
    const functionCode = functionCodeFor[table]
    const protocolLimit = maxReadQuantity(functionCode)
    const limit = Math.min(protocolLimit, (isBitTable(table) ? options.maxBits : options.maxRegisters) ?? protocolLimit)
    let current: { address: number; end: number; points: Array<ModbusPoint> } | undefined
    for (const point of sorted) {
      const end = point.address + pointWidth(point)
      if (
        current !== undefined &&
        point.address <= current.end + maxGap &&
        Math.max(current.end, end) - current.address <= limit
      ) {
        current.end = Math.max(current.end, end)
        current.points.push(point)
        continue
      }
      if (current !== undefined) {
        blocks.push({
          table,
          functionCode,
          address: current.address,
          quantity: current.end - current.address,
          points: current.points
        })
      }
      current = { address: point.address, end, points: [point] }
    }
    if (current !== undefined) {
      blocks.push({
        table,
        functionCode,
        address: current.address,
        quantity: current.end - current.address,
        points: current.points
      })
    }
  }
  return blocks
}

/** The read for `points`, which are some of `block`'s. */
const partOf = (block: ReadBlock, points: ReadonlyArray<ModbusPoint>): ReadBlock => {
  const address = Math.min(...points.map((point) => point.address))
  const quantity = Math.max(...points.map((point) => point.address + pointWidth(point))) - address
  return { ...block, address, quantity, points }
}

/**
 * The two halves of a block, or undefined when all its points start at one address: that is as small as a read gets.
 * Points sharing an address stay together.
 */
export const halvesOf = (block: ReadBlock): readonly [ReadBlock, ReadBlock] | undefined => {
  const addresses = [...new Set(block.points.map((point) => point.address))].toSorted((a, b) => a - b)
  const middle = addresses[Math.ceil(addresses.length / 2)]
  if (middle === undefined) return undefined
  const lower = block.points.filter((point) => point.address < middle)
  const upper = block.points.filter((point) => point.address >= middle)
  return [partOf(block, lower), partOf(block, upper)]
}

/**
 * A read of at most `quantity` addresses of `block` with points on both sides of `boundary`, or undefined when there
 * is none.
 */
export const readAcross = (block: ReadBlock, boundary: number, quantity: number): ReadBlock | undefined => {
  const from = boundary - Math.floor(quantity / 2)
  const points = block.points.filter(
    (point) => point.address >= from && point.address + pointWidth(point) <= from + quantity
  )
  const below = points.some((point) => point.address < boundary)
  return below && points.some((point) => point.address >= boundary) ? partOf(block, points) : undefined
}

/** Neighbouring `parts` as one read. */
export const joined = (block: ReadBlock, parts: ReadonlyArray<ReadBlock>): ReadBlock =>
  partOf(
    block,
    parts.flatMap((part) => part.points)
  )

/** The parts that could be one read: runs of two or more neighbours with none of the `refused` points between them. */
export const runsOf = (
  parts: ReadonlyArray<ReadBlock>,
  refused: ReadonlyArray<ModbusPoint>
): ReadonlyArray<ReadonlyArray<ReadBlock>> => {
  const runs: Array<Array<ReadBlock>> = []
  for (const part of parts.toSorted((a, b) => a.address - b.address)) {
    const run = runs.at(-1)
    const last = run?.at(-1)
    const apart = refused.some(
      ({ address }) => last !== undefined && address >= last.address && address <= part.address
    )
    if (run === undefined || apart) runs.push([part])
    else run.push(part)
  }
  return runs.filter((run) => run.length > 1)
}

/** The value of `point` inside a register block read starting at `blockAddress`. */
export const valueFromRegisters = (
  point: ModbusPoint,
  blockAddress: number,
  registers: ReadonlyArray<number>
): number | boolean => {
  const offset = point.address - blockAddress
  if (point.bit !== undefined) return (((registers[offset] ?? 0) >> point.bit) & 1) === 1
  return decodeValue(registers.slice(offset, offset + registerCount(point.dataType)), point.dataType, point.byteOrder)
}

/** The value of `point` inside a bit block read starting at `blockAddress`. */
export const valueFromBits = (point: ModbusPoint, blockAddress: number, bits: ReadonlyArray<boolean>): boolean =>
  bits[point.address - blockAddress] === true
