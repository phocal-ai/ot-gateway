/** Commands from MQTT on their way to the guard: what waits where, and how large a waiting command may be. */
import { describe, expect, it } from "@effect/vitest"
import { type InboundCommand, makeMemoryPublisher, parseConfig } from "@ot-gateway/core"
import { Deferred, Effect } from "effect"
import { makeCommandRouting } from "../src/Commands.ts"

const config = parseConfig(
  JSON.stringify({
    site: "s",
    building: "b",
    mqtt: { url: "mqtt://broker" },
    devices: [
      {
        protocol: "modbus-tcp",
        id: "pump",
        host: "10.0.1.1",
        points: [
          { id: "enable", name: "Enable", table: "coil", address: 0, dataType: "bool", writable: true },
          { id: "power", name: "Power", table: "input", address: 0, dataType: "float32" }
        ]
      }
    ]
  })
)

/** The routing running, with the commands its guard got; the guard takes none before `open`. */
const setup = Effect.gen(function* () {
  const handled: Array<InboundCommand> = []
  const open = yield* Deferred.make<void>()
  const { layer } = yield* makeMemoryPublisher
  const routing = yield* makeCommandRouting(yield* config, (command) =>
    Effect.andThen(
      Deferred.await(open),
      Effect.sync(() => void handled.push(command))
    )
  )
  yield* routing.run.pipe(Effect.provide(layer), Effect.forkScoped)
  const send = (levels: string, payload = '{"value":true}', correlationData?: Uint8Array) =>
    routing
      .onMessage({
        topic: `v1/s/b/${levels}`,
        payload,
        retain: false,
        ...(correlationData === undefined ? {} : { correlationData })
      })
      .pipe(Effect.andThen(Effect.yieldNow), Effect.andThen(Effect.yieldNow))
  return { handled, send, open: Deferred.succeed(open, undefined) }
})

const settle = Effect.repeat(Effect.yieldNow, { times: 200 })

describe("command routing", () => {
  it.effect("keeps room for a device's writes, however many commands name its other or no points", () =>
    Effect.gen(function* () {
      const { handled, send, open } = yield* setup
      for (let index = 0; index < 40; index++) {
        yield* send("pump/power/$set")
        yield* send(`pump/made-up-${index}/$set`)
      }
      yield* send("pump/enable/$set")
      yield* open
      yield* settle
      expect(handled.filter((command) => command.topic === "v1/s/b/pump/enable/$set")).toHaveLength(1)
    }).pipe(Effect.scoped)
  )

  it.effect("cuts a payload no command needs so that it stays none, and drops a topic that names no point", () =>
    Effect.gen(function* () {
      const { handled, send, open } = yield* setup
      yield* send("pump/enable/$set", `{"value":true}${" ".repeat(1_000_000)}`)
      yield* send("pump/enable/$set", '{"value":true}', new Uint8Array(60_000))
      yield* send(`pump/${"x".repeat(5_000)}/$set`)
      yield* open
      yield* settle
      expect(handled).toHaveLength(2)
      for (const command of handled) {
        expect(command.payload.length).toBeLessThan(300)
        expect(command.payload.endsWith("…")).toBe(true)
        expect(command.correlationData).toBeUndefined()
      }
    }).pipe(Effect.scoped)
  )
})
