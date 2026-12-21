import { describe, expect, it } from "@effect/vitest"
import { Effect, Exit } from "effect"
import { equipOfPoints, parseConfig } from "../src/index.ts"

/** One BACnet controller that runs two air handlers, as a config file writes it; `points` replace its points. */
const configWith = (device: Record<string, unknown>) =>
  JSON.stringify({
    site: "site-1",
    building: "building-a",
    mqtt: { url: "mqtt://localhost:1883" },
    devices: [
      {
        protocol: "bacnet-ip",
        id: "ahu-controller",
        deviceInstance: 1001,
        points: [
          { id: "ahu1-sat", name: "AHU 1 supply air", objectType: "analog-input", instance: 1, equip: "ahu1" },
          { id: "ahu2-sat", name: "AHU 2 supply air", objectType: "analog-input", instance: 2, equip: "ahu2" }
        ],
        equipment: [
          { id: "ahu1", name: "AHU 1", semantics: { brick: "AHU", haystack: ["ahu", "equip"] } },
          { id: "ahu2", name: "AHU 2" }
        ],
        ...device
      }
    ]
  })

/** The messages of a config that does not decode, each with its path. */
const issuesOf = (text: string) =>
  Effect.gen(function* () {
    const exit = yield* Effect.exit(parseConfig(text))
    if (Exit.isSuccess(exit)) return []
    const error = yield* Effect.flip(parseConfig(text))
    return [error.message]
  })

describe("equipment", () => {
  it.effect("puts each point in one piece of its device's equipment", () =>
    Effect.gen(function* () {
      const config = yield* parseConfig(configWith({}))
      const [device] = config.devices
      if (device === undefined) return expect.unreachable()
      expect(device.equipment?.map((piece) => piece.id)).toEqual(["ahu1", "ahu2"])
      const equip = equipOfPoints(device)
      expect(equip.get("ahu1-sat")).toEqual({
        id: "ahu1",
        name: "AHU 1",
        semantics: { brick: "AHU", haystack: ["ahu", "equip"] }
      })
      expect(equip.get("ahu2-sat")).toEqual({ id: "ahu2", name: "AHU 2" })
    })
  )

  it.effect("makes a device without equipment its points' equipment, with its own semantics", () =>
    Effect.gen(function* () {
      const config = yield* parseConfig(
        configWith({
          equipment: undefined,
          semantics: { brick: "Packaged_Heat_Pump", haystack: ["heatPump", "equip"] },
          points: [{ id: "flow-temp", name: "Flow temperature", objectType: "analog-input", instance: 1 }]
        })
      )
      const [device] = config.devices
      if (device === undefined) return expect.unreachable()
      expect(equipOfPoints(device).get("flow-temp")).toEqual({
        id: "ahu-controller",
        name: "ahu-controller",
        semantics: { brick: "Packaged_Heat_Pump", haystack: ["heatPump", "equip"] }
      })
    })
  )

  it.effect("names a point of a device with equipment that names none, or one it does not have", () =>
    Effect.gen(function* () {
      const [missing] = yield* issuesOf(
        configWith({
          points: [
            { id: "ahu1-sat", name: "AHU 1 supply air", objectType: "analog-input", instance: 1, equip: "ahu1" },
            { id: "outside", name: "Outside air", objectType: "analog-input", instance: 3 }
          ]
        })
      )
      expect(missing).toContain('["points"][1]["equip"]')
      expect(missing).toContain("every point names one of it (ahu1, ahu2)")
      const [unknown] = yield* issuesOf(
        configWith({
          points: [{ id: "ahu3-sat", name: "AHU 3", objectType: "analog-input", instance: 5, equip: "ahu3" }]
        })
      )
      expect(unknown).toContain('"ahu3" is not in the device\'s equipment (ahu1, ahu2)')
    })
  )

  it.effect("refuses equip on a device without equipment, duplicate equipment ids and an empty list", () =>
    Effect.gen(function* () {
      const [without] = yield* issuesOf(configWith({ equipment: undefined }))
      expect(without).toContain('names equipment "ahu1", but the device has no equipment list')
      const [duplicate] = yield* issuesOf(
        configWith({
          equipment: [
            { id: "ahu1", name: "AHU 1" },
            { id: "ahu1", name: "AHU 1 again" },
            { id: "ahu2", name: "AHU 2" }
          ]
        })
      )
      expect(duplicate).toContain('duplicate equipment id "ahu1"')
      expect(yield* issuesOf(configWith({ equipment: [] }))).toHaveLength(1)
    })
  )
})
