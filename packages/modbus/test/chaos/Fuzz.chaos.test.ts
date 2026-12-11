/**
 * Chaos: random and mutated frames through the codecs. Bytes off the wire are
 * untrusted, so a decoder may fail with a typed error but never throw or die.
 */
import { describe, expect, it } from "@effect/vitest"
import { fuzzFor, nightly, readCorpus, replayCorpus, type Target } from "@ot-gateway/fuzz"
import type { ModbusPoint } from "@ot-gateway/core"
import { Cause, Effect, Exit } from "effect"
import {
  decodeBitResponse,
  decodeDeviceIdResponse,
  decodeReadResponse,
  decodeRequest,
  encodeRegisterResponse,
  maxReadQuantity,
  planReads,
  pointWidth,
  takeFrame
} from "../../src/index.ts"

/** A deterministic generator, so a failure reproduces. */
const makeRandom = (seed: number) => {
  let state = seed
  const next = () => {
    state = (state * 1103515245 + 12345) & 0x7fffffff
    return state / 0x7fffffff
  }
  const int = (bound: number) => Math.floor(next() * bound)
  const bytes = (length: number) => Uint8Array.from({ length }, () => int(256))
  return { int, bytes }
}

const valid = encodeRegisterResponse(
  { transactionId: 7, unitId: 1, functionCode: 3, address: 0, quantity: 3 },
  [1, 2, 3]
)

/**
 * One frame through the framing and every decoder: a defect or a throw is a problem. Besides fixed expectations,
 * each response decoder also gets the request this frame answers (its unit, function code and byte count), so a
 * valid frame reaches the register and bit decoding behind the header checks.
 */
const check = (frame: Uint8Array): ReadonlyArray<string> => {
  const problems: Array<string> = []
  try {
    takeFrame(frame)
    const unitId = frame[6] ?? 1
    const functionCode = (frame[7] ?? 3) & 0x7f
    const byteCount = frame[8] ?? 0
    const decoders: ReadonlyArray<Effect.Effect<unknown, unknown>> = [
      decodeReadResponse(frame, { unitId, functionCode, quantity: Math.max(1, byteCount >> 1) }),
      decodeBitResponse(frame, { unitId, functionCode, quantity: Math.max(1, byteCount * 8) }),
      decodeReadResponse(frame, { unitId: 1, functionCode: 3, quantity: 3 }),
      decodeReadResponse(frame, { unitId: 1, functionCode: 4, quantity: 125 }),
      decodeBitResponse(frame, { unitId: 1, functionCode: 1, quantity: 8 }),
      decodeBitResponse(frame, { unitId: 1, functionCode: 2, quantity: 2000 }),
      decodeDeviceIdResponse(frame, unitId),
      decodeRequest(frame)
    ]
    for (const decoder of decoders) {
      const exit = Effect.runSyncExit(decoder)
      if (Exit.isFailure(exit) && Cause.hasDies(exit.cause)) problems.push(Cause.pretty(exit.cause))
    }
  } catch (error) {
    problems.push(`threw ${String(error)}`)
  }
  return problems
}

/** Byte-level edits for the nightly run: set, flip, cut, insert, and a wrong MBAP length (bytes 4 and 5). */
const mutateBytes = (random: () => number, input: Uint8Array): Uint8Array => {
  const bytes = [...input]
  const at = Math.floor(random() * (bytes.length + 1))
  switch (Math.floor(random() * 5)) {
    case 0:
      bytes[at] = Math.floor(random() * 256)
      break
    case 1:
      bytes[at] = (bytes[at] ?? 0) ^ (1 << Math.floor(random() * 8))
      break
    case 2:
      bytes.length = at
      break
    case 3:
      bytes.splice(at, 0, ...Array.from({ length: 1 + Math.floor(random() * 8) }, () => Math.floor(random() * 256)))
      break
    default:
      bytes[4] = Math.floor(random() * 256)
      bytes[5] = Math.floor(random() * 256)
  }
  return Uint8Array.from(bytes)
}

const target: Target = { check, seeds: [valid], mutate: mutateBytes, maxRandomLength: 300 }
const corpus = readCorpus(new URL("../corpus/", import.meta.url))

describe("chaos: corpus and nightly fuzz", () => {
  it("replays the corpus: spec examples and every input that once broke a decoder", () => {
    expect(corpus.length).toBeGreaterThan(0)
    expect(replayCorpus(target, corpus)).toEqual([])
  })

  // The nightly run (.github/workflows/fuzz.yml): FUZZ_SECONDS of mutations with a fresh seed.
  it.skipIf(nightly.seconds <= 0)(
    "survives the nightly run",
    () => {
      const report = fuzzFor(target, corpus, { ...nightly, label: "modbus" })
      console.log(`modbus: ${report.inputs} inputs, seed ${report.seed}`)
      expect(report.problems).toEqual([])
    },
    (nightly.seconds + 60) * 1000
  )
})

describe("chaos: codec fuzz", () => {
  it("no decoder throws or dies on random and mutated frames", () => {
    const random = makeRandom(12345)
    const mutate = (frame: Uint8Array): Uint8Array => {
      const out = Uint8Array.from(frame)
      switch (random.int(4)) {
        case 0:
          out[random.int(out.length)] = random.int(256)
          return out
        case 1:
          return out.subarray(0, random.int(out.length))
        case 2:
          return Uint8Array.from([...out, ...random.bytes(random.int(300))])
        default:
          new DataView(out.buffer).setUint16(4, random.int(65536))
          return out
      }
    }
    const defects: Array<string> = []
    for (let i = 0; i < 20_000; i++) {
      const frame = i % 2 === 0 ? random.bytes(random.int(300)) : mutate(valid)
      try {
        takeFrame(frame)
        const decoders: ReadonlyArray<Effect.Effect<unknown, unknown>> = [
          decodeReadResponse(frame, { unitId: 1, functionCode: 3, quantity: random.int(130) }),
          decodeBitResponse(frame, { unitId: 1, functionCode: 1, quantity: random.int(2100) }),
          decodeRequest(frame)
        ]
        for (const decoder of decoders) {
          const exit = Effect.runSyncExit(decoder)
          if (Exit.isFailure(exit) && Cause.hasDies(exit.cause)) defects.push(Cause.pretty(exit.cause))
        }
      } catch (error) {
        defects.push(String(error))
      }
    }
    expect(defects).toEqual([])
    // 20,000 frames through every decoder: CPU-bound, so give it room when `pnpm check` runs the simulation beside it.
  }, 60_000)
})

describe("chaos: planner fuzz", () => {
  const dataTypes = ["int16", "uint16", "int32", "uint32", "float32", "int64", "uint64", "float64", "bool"] as const
  const tables = ["holding", "input", "coil", "discrete"] as const

  it("plans legal requests for any valid point set, including the top of the address range", () => {
    const random = makeRandom(4242)
    const problems = new Set<string>()
    for (let trial = 0; trial < 3000; trial++) {
      const base = random.int(2) === 0 ? 65535 - random.int(300) : random.int(400)
      const points = Array.from({ length: 1 + random.int(200) }, (_, i): ModbusPoint => {
        const shape = {
          table: tables[random.int(tables.length)] ?? "holding",
          dataType: dataTypes[random.int(dataTypes.length)] ?? "uint16"
        }
        // The config schema keeps every point inside the address range.
        const width = pointWidth({ id: "w", name: "w", writable: false, address: 0, byteOrder: "ABCD", ...shape })
        const address = Math.min(65536 - width, Math.max(0, base + random.int(300) - 150))
        return { id: `p${i}`, name: `p${i}`, writable: false, address, byteOrder: "ABCD" as const, ...shape }
      })
      const blocks = planReads(points, { maxGap: random.int(3) === 0 ? random.int(20) : 0 })
      const planned = new Set<ModbusPoint>()
      for (const block of blocks) {
        if (block.quantity < 1 || block.quantity > maxReadQuantity(block.functionCode)) problems.add("quantity")
        if (block.address + block.quantity > 65536) problems.add("block runs past address 65535")
        for (const point of block.points) {
          planned.add(point)
          if (point.address < block.address || point.address + pointWidth(point) > block.address + block.quantity) {
            problems.add("point outside its block")
          }
        }
      }
      if (planned.size !== points.length) problems.add("point not planned")
    }
    expect([...problems]).toEqual([])
  })
})
