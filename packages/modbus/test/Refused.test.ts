/** Blocks a device refuses for an address in them: halved until the refused addresses stand alone, under the test clock. */
import { describe, expect, it } from "@effect/vitest"
import type { ModbusDevice } from "@ot-gateway/core"
import { type Duration, Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
import { ExceptionCode, makeModbusDriverFromClient, ModbusException } from "../src/index.ts"
import type { ModbusClient } from "../src/index.ts"
import { deviceOn, point } from "./chaos/RawDevice.ts"

const byNumber = (a: string, b: string) => Number(a.slice(1)) - Number(b.slice(1))

/** A driver for `count` registers from 0, over a client that refuses a read with a `missing` address in it. */
const setup = (
  count: number,
  missing: Set<number>,
  longest = 125,
  /** No read may go from below one of these addresses to it or above. */
  boundaries: ReadonlyArray<number> = [],
  pause: Duration.Input = "5 seconds"
) => {
  const asked: Array<string> = []
  /** Addresses the device is too busy to read. */
  const busy = new Set<number>()
  const unused = Effect.die(new Error("not used here"))
  const client: ModbusClient = {
    readRegisters: (functionCode, address, quantity) =>
      Effect.suspend(() => {
        asked.push(`${address}+${quantity}`)
        const addresses = Array.from({ length: quantity }, (_, index) => address + index)
        const crosses = boundaries.some((each) => address < each && each < address + quantity)
        return crosses || quantity > longest || addresses.some((each) => missing.has(each))
          ? Effect.fail(new ModbusException({ functionCode, exceptionCode: ExceptionCode.IllegalDataAddress }))
          : addresses.some((each) => busy.has(each))
            ? Effect.fail(new ModbusException({ functionCode, exceptionCode: ExceptionCode.ServerDeviceBusy }))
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
    yield* TestClock.adjust(pause)
    // A long read may have given way to the clock before its next request.
    while (fiber.pollUnsafe() === undefined) yield* TestClock.adjust("1 second")
    const result = yield* Fiber.join(fiber)
    const ids =
      result._tag === "Success"
        ? result.success.map((reading) => reading.pointId).toSorted(byNumber)
        : result.failure.message
    return { ids, requests: asked.length }
  })
  return { driver, read, asked, busy }
}

/** Whole numbers below a limit, the same for the same seed. */
const numbersFrom = (seed: number) => {
  let state = seed
  return (below: number) => {
    state = (state * 48_271) % 2_147_483_647
    return state % below
  }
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
      expect(second.requests).toBe(3)
      expect(asked).not.toContain("7+1")
      expect(asked).not.toContain("0+100")
    })
  )

  it.effect("is read whole again within ten minutes of the device having the address", () =>
    Effect.gen(function* () {
      const missing = new Set([7])
      const { read, asked } = setup(100, missing)
      for (let hour = 0; hour < 12; hour++) {
        yield* read
        yield* TestClock.adjust("5 minutes")
      }
      missing.clear()
      yield* TestClock.adjust("10 minutes")
      expect((yield* read).ids).toEqual(idsWithout(100, missing))
      expect(asked).toEqual(["0+100"])
    })
  )

  it.effect("is asked whole at every read when every address is refused, and searched ever more seldom", () =>
    Effect.gen(function* () {
      const missing = new Set(Array.from({ length: 100 }, (_, address) => address))
      const { read } = setup(100, missing)
      const reads = yield* Effect.forEach(Array.from({ length: 720 }), () => read)
      for (const { ids } of reads) expect(ids).toContain("illegal_data_address")
      expect(Math.max(...reads.map(({ requests }) => requests))).toBe(33)
      // An hour at 5 s: searched at 0, 10, 30, 70, 150, 310 and 630 s, then every ten minutes.
      expect(reads.filter(({ requests }) => requests > 1).length).toBeLessThanOrEqual(70)
      // It has started: the next read has everything.
      missing.clear()
      expect(yield* read).toEqual({ ids: idsWithout(100, missing), requests: 1 })
    })
  )

  it.effect("has every value within seconds when only part of the addresses was refused while the device started", () =>
    Effect.gen(function* () {
      const missing = new Set(Array.from({ length: 50 }, (_, index) => 50 + index))
      const { read } = setup(100, missing)
      yield* read
      missing.clear()
      yield* read
      yield* read
      expect(yield* read).toEqual({ ids: idsWithout(100, missing), requests: 1 })
    })
  )

  it.effect("never takes more than 97 requests a read, wherever the wrong addresses are", () =>
    Effect.gen(function* () {
      for (const every of [2, 9, 30]) {
        const missing = new Set(Array.from({ length: 125 }, (_, address) => address).filter((a) => a % every === 1))
        const { read } = setup(125, missing)
        for (let i = 0; i < 40; i++) expect((yield* read).requests).toBeLessThanOrEqual(1 + 32 + 64)
      }
    })
  )

  it.effect("reads a device that takes only short reads in parts, whatever it refused while it started", () =>
    Effect.gen(function* () {
      for (const longest of [60, 16]) {
        for (const starting of [0, 3]) {
          const missing = new Set<number>()
          const { read } = setup(625, missing, longest)
          for (let block = 0; block < 5; block++) for (let i = 85; i < 125; i++) missing.add(125 * block + i)
          for (let i = 0; i < starting; i++) yield* read
          missing.clear()
          for (let i = 0; i < 40; i++) yield* read
          const { ids, requests } = yield* read
          expect(ids, `${longest} after ${starting}`).toEqual(idsWithout(625, missing))
          expect(requests).toBeLessThanOrEqual(5 + Math.ceil(625 / longest) * 3)
        }
      }
    })
  )

  it.effect("reads the good ones of a block with many wrong addresses, spread evenly", () =>
    Effect.gen(function* () {
      for (const every of [4, 6, 7, 8]) {
        const missing = new Set(Array.from({ length: 125 }, (_, address) => address).filter((a) => a % every === 1))
        const { read } = setup(125, missing)
        for (let i = 0; i < 20; i++) yield* read
        expect((yield* read).ids, `one in ${every}`).toEqual(idsWithout(125, missing))
      }
    })
  )

  it.effect("goes on with the rest of a block while one address answers with another exception", () =>
    Effect.gen(function* () {
      const missing = new Set([10])
      const { read, busy } = setup(125, missing)
      busy.add(90)
      for (let i = 0; i < 5; i++) yield* read
      const { ids, requests } = yield* read
      expect(ids).toEqual(idsWithout(63, missing))
      expect(requests).toBeLessThanOrEqual(8)
    })
  )

  it.effect("costs no other value once found, in several blocks, however often the finding is checked", () =>
    Effect.gen(function* () {
      const missing = new Set([7, 60, 90, 200, 300, 450])
      const { read } = setup(500, missing)
      for (let i = 0; i < 4; i++) yield* read
      for (let i = 0; i < 90; i++) {
        const { ids, requests } = yield* read
        expect(ids).toEqual(idsWithout(500, missing))
        expect(requests).toBeLessThanOrEqual(4 + 32 + 64)
      }
    })
  )

  it.effect("reads each side of a boundary no read may cross, without shorter reads elsewhere", () =>
    Effect.gen(function* () {
      // Both in the middle of their block.
      const { read } = setup(375, new Set(), 125, [63, 188])
      yield* read
      yield* read
      const reads = yield* Effect.forEach(Array.from({ length: 100 }), () => read)
      for (const { ids } of reads) expect(ids).toEqual(idsWithout(375, new Set()))
      expect(reads.filter(({ requests }) => requests === 5).length).toBeGreaterThan(80)
    })
  )

  it.effect("is read as before once a longer refusal is over, in as few requests", () =>
    Effect.gen(function* () {
      const missing = new Set([7])
      const { read } = setup(100, missing)
      for (let i = 0; i < 400; i++) yield* read
      for (let address = 50; address < 100; address++) missing.add(address)
      for (let i = 0; i < 8; i++) yield* read
      missing.clear()
      missing.add(7)
      // Refused for 40 s, and asked again no later than that after it.
      for (let i = 0; i < 10; i++) yield* read
      const reads = yield* Effect.forEach(Array.from({ length: 6 }), () => read)
      for (const { ids } of reads) expect(ids).toEqual(idsWithout(100, missing))
      expect(Math.min(...reads.map(({ requests }) => requests))).toBe(2)
    })
  )

  it.effect("loses no other value while refusals come and go, in five blocks with little room left", () =>
    Effect.gen(function* () {
      const wrong = Array.from({ length: 13 }, (_, index) => 25 + 50 * index)
      const missing = new Set(wrong)
      const { read } = setup(625, missing)
      for (let i = 0; i < 60; i++) yield* read
      expect((yield* read).ids).toEqual(idsWithout(625, missing))
      // One address appears for good.
      missing.delete(25)
      yield* TestClock.adjust("10 minutes")
      for (let i = 0; i < 3; i++) expect((yield* read).ids).toEqual(idsWithout(625, missing))
      // Ten more are refused for one read, as while the device starts.
      const more = Array.from({ length: 10 }, (_, index) => 10 + 60 * index)
      for (const address of more) missing.add(address)
      yield* read
      for (const address of more) missing.delete(address)
      for (let i = 0; i < 3; i++) yield* read
      const reads = yield* Effect.forEach(Array.from({ length: 60 }), () => read)
      for (const { ids } of reads) expect(ids).toEqual(idsWithout(625, missing))
      expect(Math.min(...reads.map(({ requests }) => requests))).toBeLessThanOrEqual(5 + 12)
    })
  )

  it.effect("has every value at the first read after a time in which part of every block was refused", () =>
    Effect.gen(function* () {
      for (const pause of ["5 seconds", "1 minute"] as const) {
        for (const reach of [1, 60]) {
          for (const length of [1, 8]) {
            const wrong = Array.from({ length: 5 }, (_, index) => 60 + 125 * index)
            const missing = new Set(wrong)
            const { read } = setup(625, missing, 125, [], pause)
            for (let i = 0; i < 12; i++) yield* read
            expect((yield* read).ids).toEqual(idsWithout(625, missing))
            for (const address of wrong) for (let i = -reach; i <= reach; i++) missing.add(address + i)
            for (let i = 0; i < length; i++) yield* read
            missing.clear()
            for (const address of wrong) missing.add(address)
            for (let i = 0; i < 4; i++) expect((yield* read).ids).toEqual(idsWithout(625, missing))
          }
        }
      }
    })
  )

  it.effect("comes back from half an hour of refusals in twenty blocks, though its parts fill the room", () =>
    Effect.gen(function* () {
      const wrong = Array.from({ length: 20 }, (_, index) => 60 + 125 * index)
      const missing = new Set(wrong.flatMap((address) => Array.from({ length: 61 }, (_, i) => address - 30 + i)))
      const { read } = setup(2500, missing, 125, [], "1 minute")
      for (let i = 0; i < 30; i++) yield* read
      missing.clear()
      for (const address of wrong) missing.add(address)
      for (let i = 0; i < 25; i++) yield* read
      expect((yield* read).ids).toEqual(idsWithout(2500, missing))
    })
  )

  it.effect("finds new wrong addresses in every part it kept within ten minutes", () =>
    Effect.gen(function* () {
      const missing = new Set([50])
      const { read } = setup(100, missing)
      for (let i = 0; i < 20; i++) yield* read
      expect((yield* read).ids).toEqual(idsWithout(100, missing))
      missing.add(20).add(70)
      for (let i = 0; i < 124; i++) yield* read
      for (let i = 0; i < 4; i++) expect((yield* read).ids).toEqual(idsWithout(100, missing))
    })
  )

  it.effect("leaves a later block its search when the device is read seldom", () =>
    Effect.gen(function* () {
      const missing = new Set([200, ...Array.from({ length: 34 }, (_, index) => index * 3)])
      const { read } = setup(250, missing, 125, [], "10 minutes")
      for (let i = 0; i < 6; i++) yield* read
      const { ids } = yield* read
      for (const address of [125, 199, 201, 249]) expect(ids).toContain(`p${address}`)
    })
  )

  it.effect("is back within seconds after a restart that refused more for a moment, however old the finding is", () =>
    Effect.gen(function* () {
      for (const more of [3, 50, 99]) {
        const missing = new Set([7])
        const { read } = setup(100, missing)
        for (let i = 0; i < 400; i++) yield* read
        for (let i = 0; i < more; i++) missing.add(99 - i)
        yield* read
        missing.clear()
        missing.add(7)
        for (let i = 0; i < 5; i++) yield* read
        expect((yield* read).ids).toEqual(idsWithout(100, missing))
      }
    })
  )

  it.effect("keeps the parts it found while the device is busy with one of them", () =>
    Effect.gen(function* () {
      const missing = new Set([7])
      const { read, busy } = setup(100, missing)
      yield* read
      busy.add(60)
      expect((yield* read).ids).toEqual(idsWithout(7, new Set()))
      busy.clear()
      expect((yield* read).ids).toEqual(idsWithout(100, missing))
    })
  )

  it.effect("asks the other refused addresses again while one of them answers with another exception", () =>
    Effect.gen(function* () {
      const missing = new Set([7, 60])
      const { read, busy } = setup(100, missing)
      for (let i = 0; i < 20; i++) yield* read
      missing.delete(7)
      busy.add(7)
      for (let i = 0; i < 20; i++) yield* read
      for (let address = 80; address < 100; address++) missing.add(address)
      for (let i = 0; i < 24; i++) yield* read
      for (let address = 80; address < 100; address++) missing.delete(address)
      for (let i = 0; i < 130; i++) yield* read
      expect((yield* read).ids).toEqual(idsWithout(100, new Set([7, 60])))
    })
  )

  it.effect("gets through more wrong addresses than one read may ask for, on a device read every ten minutes", () =>
    Effect.gen(function* () {
      const missing = new Set(Array.from({ length: 40 }, (_, index) => 41 + index).filter((address) => address !== 77))
      const { read } = setup(125, missing, 125, [], "10 minutes")
      for (let i = 0; i < 12; i++) yield* read
      expect((yield* read).ids).toEqual(idsWithout(125, missing))
      missing.delete(80)
      for (let i = 0; i < 4; i++) yield* read
      expect((yield* read).ids).toEqual(idsWithout(125, missing))
    })
  )

  it.effect("waits once, not at every part, for a device that is busy", () =>
    Effect.gen(function* () {
      const { read, busy } = setup(625, new Set(), 16)
      for (let i = 0; i < 20; i++) yield* read
      const { requests } = yield* read
      for (let address = 0; address < 625; address++) busy.add(address)
      expect((yield* read).requests).toBeLessThanOrEqual(requests + 10)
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

  it.effect("ends with every readable value, whatever the device refuses and when", () =>
    Effect.gen(function* () {
      for (let seed = 1; seed <= 3; seed++) {
        const random = numbersFrom(seed)
        const count = [100, 250, 625][random(3)] ?? 100
        const wrong = Array.from({ length: random(8) }, () => random(count))
        const boundaries = Array.from({ length: random(3) }, () => random(count))
        const missing = new Set(wrong)
        const { read } = setup(
          count,
          missing,
          [125, 125, 60, 20][random(4)],
          boundaries,
          random(2) === 0 ? "5 seconds" : "1 minute"
        )
        const bound = 3 * Math.ceil(count / 125) + 32 + 64
        for (let i = 0; i < 60; i++) {
          // Some addresses are refused for a few reads now and then.
          if (i < 30 && random(4) === 0) {
            const from = random(count)
            for (let address = from; address < from + random(60); address++) missing.add(address)
          }
          if (i === 30 || random(3) === 0) {
            missing.clear()
            for (const address of wrong) missing.add(address)
          }
          const { ids, requests } = yield* read
          // A string is the read that failed: every part it asked was refused.
          if (typeof ids !== "string") expect(new Set(ids).size).toBe(ids.length)
          expect(requests, `seed ${seed}`).toBeLessThanOrEqual(bound)
        }
        yield* TestClock.adjust("10 minutes")
        for (let i = 0; i < 4; i++) yield* read
        for (let i = 0; i < 4; i++) expect((yield* read).ids, `seed ${seed}`).toEqual(idsWithout(count, missing))
      }
    })
  )
})
