/** Blocks a device refuses for an address in them: halved until the refused addresses stand alone, under the test clock. */
import { describe, expect, it } from "@effect/vitest"
import type { ModbusDevice } from "@ot-gateway/core"
import { Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
import { ExceptionCode, makeModbusDriverFromClient, ModbusException } from "../src/index.ts"
import type { ModbusClient } from "../src/index.ts"
import { deviceOn, point } from "./chaos/RawDevice.ts"

/** A driver for `count` registers from 0, over a client that refuses a read with a `missing` address in it. */
const setup = (count: number, missing: Set<number>, longest = 125) => {
  const asked: Array<string> = []
  const unused = Effect.die(new Error("not used here"))
  const client: ModbusClient = {
    readRegisters: (functionCode, address, quantity) =>
      Effect.suspend(() => {
        asked.push(`${address}+${quantity}`)
        const addresses = Array.from({ length: quantity }, (_, index) => address + index)
        return quantity > longest || addresses.some((each) => missing.has(each))
          ? Effect.fail(new ModbusException({ functionCode, exceptionCode: ExceptionCode.IllegalDataAddress }))
          : Effect.sleep("10 millis").pipe(Effect.as(addresses))
      }),
    readBits: () => unused,
    write: () => unused,
    readDeviceIdentification: () => unused
  }
  const device: ModbusDevice = deviceOn(
    502,
    Array.from({ length: count }, (_, address) => point(`p${address}`, "holding", address))
  )
  const driver = makeModbusDriverFromClient(device, client)
  /** One read: the ids it gave a value for and the requests it took, or the failure's message. */
  const read = Effect.gen(function* () {
    asked.length = 0
    const fiber = yield* Effect.forkChild(Effect.result(driver.readAll))
    yield* TestClock.adjust("5 seconds")
    const result = yield* Fiber.join(fiber)
    const ids = result._tag === "Success" ? result.success.map((reading) => reading.pointId) : result.failure.message
    return { ids, requests: asked.length }
  })
  return { driver, read, asked }
}

const idsWithout = (count: number, missing: ReadonlySet<number>) =>
  Array.from({ length: count }, (_, address) => address)
    .filter((address) => !missing.has(address))
    .map((address) => `p${address}`)

describe("a block refused for an address in it", () => {
  it.effect("costs only the refused addresses, found in one read and left out of the next", () =>
    Effect.gen(function* () {
      const missing = new Set([7, 60])
      const { read, asked } = setup(100, missing)
      const first = yield* read
      expect(first.ids).toEqual(idsWithout(100, missing))
      expect(first.requests).toBeLessThanOrEqual(1 + 4 * 7)

      const second = yield* read
      expect(second.ids).toEqual(idsWithout(100, missing))
      expect(second.requests).toBeLessThanOrEqual(13)
      expect(asked).not.toContain("7+1")
      expect(asked).not.toContain("0+100")
    })
  )

  it.effect("is read whole again once the device has the address", () =>
    Effect.gen(function* () {
      const missing = new Set([7])
      const { read, asked } = setup(100, missing)
      yield* read
      missing.clear()
      yield* TestClock.adjust("10 minutes")
      expect((yield* read).ids).toEqual(idsWithout(100, missing))
      expect(asked).toEqual(["0+100"])
    })
  )

  it.effect("is asked whole, once a read, when every address is refused, and reads as soon as they answer", () =>
    Effect.gen(function* () {
      const missing = new Set(Array.from({ length: 100 }, (_, address) => address))
      const { read } = setup(100, missing)
      const reads = yield* Effect.forEach(Array.from({ length: 12 }), () => read)
      for (const { ids, requests } of reads) {
        expect(ids).toContain("illegal_data_address")
        expect(requests).toBeLessThanOrEqual(1 + 2 * 16 + 100)
      }
      expect(reads.at(-1)?.requests).toBe(1)
      missing.clear()
      expect((yield* read).ids).toEqual(idsWithout(100, missing))
    })
  )

  it.effect("is read in parts when only its length is refused", () =>
    Effect.gen(function* () {
      const { read } = setup(100, new Set(), 30)
      expect((yield* read).ids).toEqual(idsWithout(100, new Set()))
      expect(yield* read).toEqual({ ids: idsWithout(100, new Set()), requests: 4 })
    })
  )

  it.effect("goes on from where a read cut short stopped", () =>
    Effect.gen(function* () {
      const missing = new Set([99])
      const { driver, read, asked } = setup(100, missing)
      const cut = yield* Effect.forkChild(Effect.timeoutOption(driver.readAll, "15 millis"))
      yield* TestClock.adjust("1 second")
      yield* Fiber.join(cut)
      yield* read
      expect(asked).not.toContain("0+100")
      expect((yield* read).ids).toEqual(idsWithout(100, missing))
    })
  )
})
