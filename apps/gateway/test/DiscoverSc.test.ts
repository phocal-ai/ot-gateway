/**
 * `discover sc`: the devices on a simulated BACnet/SC hub, found by Who-Is through it, described and drafted at the
 * VMAC each answered from, on the in-memory network under virtual time.
 */
import { describe, expect, it } from "@effect/vitest"
import { makeMemoryNetwork, parseConfig } from "@ot-gateway/core"
import { Effect, Exit, Fiber } from "effect"
import { TestClock } from "effect/testing"
import { discoverScFound, scLeftOutLines, scOverviewLines } from "../src/DiscoverSc.ts"
import { DEVICE_VMAC, room, sc, startImpostor, startSite } from "./support/ScSite.ts"

const configWith = (bacnet: Record<string, unknown>, devices: ReadonlyArray<unknown> = []) =>
  parseConfig(JSON.stringify({ site: "home", building: "pi", mqtt: { url: "mqtt://127.0.0.1" }, bacnet, devices }))

const settle = Effect.gen(function* () {
  for (let i = 0; i < 300; i++) yield* TestClock.adjust("100 millis")
})

describe("discoverScFound", () => {
  it.effect(
    "finds the room through the hub and drafts it with its points, found by Who-Is, not pinned to its VMAC",
    () =>
      Effect.gen(function* () {
        const memory = makeMemoryNetwork()
        yield* startSite(memory)
        const config = yield* configWith({ sc })
        const finding = yield* discoverScFound(config, { wait: 3, network: memory.host("10.0.0.1") }).pipe(
          Effect.forkChild
        )
        yield* settle
        const { drafts, found } = yield* Fiber.join(finding)
        expect(drafts).toHaveLength(1)
        expect(drafts[0]).toMatchObject({ protocol: "bacnet-sc", deviceInstance: 2001 })
        expect(drafts[0]).not.toHaveProperty("vmac")
        expect(drafts[0]?.points.map((point) => [point.objectType, point.instance])).toEqual([
          ["analog-input", 1],
          ["analog-value", 2]
        ])
        expect(found).toEqual([
          { id: drafts[0]?.id, deviceInstance: 2001, name: "room-2001", vmac: DEVICE_VMAC, points: 2, inConfig: false }
        ])
        expect(scOverviewLines(found)[0]).toContain(`device 2001 "room-2001" at VMAC ${DEVICE_VMAC}, 2 points`)
      }).pipe(Effect.scoped)
  )

  it.effect("drafts only the points a configured device does not have yet", () =>
    Effect.gen(function* () {
      const memory = makeMemoryNetwork()
      yield* startSite(memory)
      const configured = room()
      const config = yield* configWith({ sc }, [
        { ...configured, vmac: DEVICE_VMAC, points: configured.points.slice(0, 1) }
      ])
      const finding = yield* discoverScFound(config, { wait: 3, network: memory.host("10.0.0.1") }).pipe(
        Effect.forkChild
      )
      yield* settle
      const { drafts, found } = yield* Fiber.join(finding)
      expect(drafts[0]).toMatchObject({ id: "room", vmac: DEVICE_VMAC })
      expect(drafts[0]?.points.map((point) => point.instance)).toEqual([2])
      expect(found[0]).toMatchObject({ inConfig: true, points: 1 })
    }).pipe(Effect.scoped)
  )

  it.effect("does not read a configured device at another VMAC than its own", () =>
    Effect.gen(function* () {
      const memory = makeMemoryNetwork()
      yield* startSite(memory)
      const config = yield* configWith({ sc }, [{ ...room(), vmac: "02:00:00:00:00:77" }])
      const finding = yield* discoverScFound(config, { wait: 3, network: memory.host("10.0.0.1") }).pipe(
        Effect.forkChild
      )
      yield* settle
      const { drafts, leftOut } = yield* Fiber.join(finding)
      expect(drafts).toEqual([])
      expect(leftOut).toMatchObject([{ deviceInstance: 2001, vmac: DEVICE_VMAC }])
      expect(leftOut[0]?.reason).toContain("02:00:00:00:00:77")
    }).pipe(Effect.scoped)
  )

  it.effect("leaves out a device that answers from two VMACs, and names both", () =>
    Effect.gen(function* () {
      const memory = makeMemoryNetwork()
      yield* startSite(memory)
      yield* startImpostor(memory, "02:00:00:00:00:21")
      const config = yield* configWith({ sc })
      const finding = yield* discoverScFound(config, { wait: 3, network: memory.host("10.0.0.1") }).pipe(
        Effect.forkChild
      )
      yield* settle
      const { drafts, leftOut } = yield* Fiber.join(finding)
      expect(drafts).toEqual([])
      expect(leftOut).toHaveLength(1)
      expect(leftOut[0]?.reason).toContain(DEVICE_VMAC)
      expect(leftOut[0]?.reason).toContain("02:00:00:00:00:21")
      expect(scLeftOutLines(leftOut, [])[0]).toContain("device 2001: answered from VMAC")
    }).pipe(Effect.scoped)
  )

  it("names the devices past the first hundred", () => {
    expect(scLeftOutLines([], [7, 8])).toEqual([
      "2 more devices answered past the first 100 and are not described: 7, 8; add them from a points list or the site's EDE file"
    ])
  })

  it.effect("says what to set when the config has no bacnet.sc", () =>
    Effect.gen(function* () {
      const config = yield* configWith({})
      const exit = yield* Effect.exit(discoverScFound(config, { network: makeMemoryNetwork().host("10.0.0.1") }))
      expect(Exit.isFailure(exit)).toBe(true)
      expect(String(exit)).toContain("the config has no bacnet.sc")
    })
  )

  it.effect("says why when the hub does not answer", () =>
    Effect.gen(function* () {
      const memory = makeMemoryNetwork()
      const config = yield* configWith({ sc })
      const finding = yield* Effect.exit(discoverScFound(config, { network: memory.host("10.0.0.1") })).pipe(
        Effect.forkChild
      )
      yield* settle
      const exit = yield* Fiber.join(finding)
      expect(Exit.isFailure(exit)).toBe(true)
      expect(String(exit)).toContain("the BACnet/SC hub did not take the gateway")
    }).pipe(Effect.scoped)
  )
})
