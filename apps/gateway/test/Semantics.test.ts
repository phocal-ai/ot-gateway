/**
 * Semantics and equipment in the gateway: the config's Brick classes and Haystack tags held to the pinned
 * vocabularies (a known class, an unknown one, a close miss, a disagreement), as check and doctor report them, the
 * equipment columns of a points list round-tripping through export and import, and equipment suggested from object
 * names, shown and never applied.
 */
import { describe, expect, it } from "@effect/vitest"
import { type GatewayConfig, parseConfig } from "@ot-gateway/core"
import { Effect } from "effect"
import { configSummary, describeConfig } from "../src/Cli.ts"
import { semanticsFindings } from "../src/Doctor.ts"
import { edeToPointsList } from "../src/Ede.ts"
import { defaultConfigPath } from "../src/Import.ts"
import { equipmentPrefix, suggestEquipment } from "../src/EquipmentSuggest.ts"
import { pointCatalog } from "../src/PointCatalog.ts"
import { exportCsv, exportJson, exportPointsList } from "../src/PointsExport.ts"
import { devicesFromPointsList } from "../src/PointsList.ts"
import {
  brickKind,
  closestBrickClass,
  closestHaystackTag,
  frontDecoded,
  semanticsWarnings,
  vocabulary,
  vocabularyVersions
} from "../src/SemanticsCheck.ts"

const config = (devices: ReadonlyArray<unknown>) =>
  parseConfig(JSON.stringify({ site: "s", building: "b", mqtt: { url: "mqtt://broker" }, devices }))

const bacnetPoint = (id: string, instance: number, extra: Record<string, unknown> = {}) => ({
  id,
  name: id,
  objectType: "analog-input",
  instance,
  ...extra
})

/** One controller that runs two air handlers, its points tagged. */
const controller = {
  protocol: "bacnet-ip",
  id: "ahu-controller",
  deviceInstance: 1001,
  address: "10.0.1.30",
  equipment: [
    { id: "ahu1", name: "AHU 1", semantics: { brick: "AHU", haystack: ["ahu", "equip"] } },
    { id: "ahu2", name: "Air handler two" }
  ],
  points: [
    bacnetPoint("ahu1-sat", 1, {
      equip: "ahu1",
      semantics: { brick: "Supply_Air_Temperature_Sensor", haystack: ["discharge", "air", "temp", "sensor"] }
    }),
    bacnetPoint("ahu1-rat", 2, { equip: "ahu1" }),
    bacnetPoint("ahu2-sat", 3, { equip: "ahu2" })
  ]
}

const warningsOf = (devices: ReadonlyArray<unknown>) => Effect.map(config(devices), semanticsWarnings)

describe("semantics against Brick and Haystack", () => {
  it("reads the front-coded vocabularies back as whole names", () => {
    expect(frontDecoded("0Air_Flow_Sensor 9Setpoint 4Temperature")).toEqual([
      "Air_Flow_Sensor",
      "Air_Flow_Setpoint",
      "Air_Temperature"
    ])
    const points = [...vocabulary().brick.point]
    expect(points.length).toBeGreaterThan(900)
    expect(points.every((name) => /^[A-Z][A-Za-z0-9_]*$/.test(name))).toBe(true)
    expect(vocabulary().brick.equipment).toContain("Air_Handling_Unit")
    expect(vocabularyVersions()).toEqual({ brickVersion: "1.5.0", haystackVersion: "4.0.0" })
  })

  it("knows the classes and tags of the pinned versions, and what part of Brick a class is under", () => {
    expect(brickKind("Supply_Air_Temperature_Sensor")).toBe("point")
    expect(brickKind("AHU")).toBe("equipment")
    expect(brickKind("Room")).toBe("location")
    expect(brickKind("Supply_Air_Temp_Sensor")).toBeUndefined()
    expect(closestBrickClass("Suply_Air_Temperature_Sensor", "point")).toBe("Supply_Air_Temperature_Sensor")
    expect(closestBrickClass("supply air temperature sensor", "point")).toBe("Supply_Air_Temperature_Sensor")
    expect(closestBrickClass("Supply_Air_Temp_Sensor", "point")).toBe("Supply_Air_Temperature_Sensor")
    expect(closestBrickClass("Frobnicator_Widget", "point")).toBeUndefined()
    // A word more is another measurement, not a typo: no CO_Level_Sensor for a tank's level.
    expect(closestBrickClass("Level_Sensor", "point")).toBeUndefined()
    // A slip in a word with a word run together or split is still one.
    expect(closestBrickClass("Zone_Air_Temperatur_Set_Point", "point")).toBe("Zone_Air_Temperature_Setpoint")
    expect(closestBrickClass("SupplyAir_Temperatur_Sensor", "point")).toBe("Supply_Air_Temperature_Sensor")
    expect(closestHaystackTag("Sensor")).toBe("sensor")
    expect(closestHaystackTag("dischage")).toBe("discharge")
    expect(closestHaystackTag("xyzzy")).toBeUndefined()
  })

  it.effect("finds nothing in classes and tags that are all in the vocabularies", () =>
    Effect.gen(function* () {
      expect(yield* warningsOf([controller])).toEqual([])
    })
  )

  it.effect("warns on an unknown class with the one meant, and puts every place of one typo in one warning", () =>
    Effect.gen(function* () {
      const typo = { semantics: { brick: "Suply_Air_Temperature_Sensor" } }
      const warnings = yield* warningsOf([
        {
          ...controller,
          points: [
            bacnetPoint("ahu1-sat", 1, { equip: "ahu1", ...typo }),
            bacnetPoint("ahu2-sat", 3, { equip: "ahu2", ...typo }),
            bacnetPoint("ahu2-x", 4, { equip: "ahu2", semantics: { brick: "Frobnicator_Widget" } })
          ]
        }
      ])
      expect(warnings).toEqual([
        {
          code: "unknown-brick-class",
          value: "Suply_Air_Temperature_Sensor",
          message: "Brick class Suply_Air_Temperature_Sensor is not in Brick 1.5.0",
          hint: "write Supply_Air_Temperature_Sensor, the class of Brick 1.5.0 it most likely means",
          didYouMean: "Supply_Air_Temperature_Sensor",
          paths: [
            "devices.ahu-controller.points.ahu1-sat.semantics.brick",
            "devices.ahu-controller.points.ahu2-sat.semantics.brick"
          ],
          fixes: [
            {
              path: "devices.ahu-controller.points.ahu1-sat.semantics.brick",
              value: "Supply_Air_Temperature_Sensor"
            },
            {
              path: "devices.ahu-controller.points.ahu2-sat.semantics.brick",
              value: "Supply_Air_Temperature_Sensor"
            }
          ]
        },
        expect.objectContaining({ code: "unknown-brick-class", value: "Frobnicator_Widget", fixes: [] })
      ])
      expect(warnings[1]).not.toHaveProperty("didYouMean")
    })
  )

  it.effect("warns on invented tags and conjuncts, on point, device and equipment semantics alike", () =>
    Effect.gen(function* () {
      const warnings = yield* warningsOf([
        {
          ...controller,
          equipment: [{ id: "ahu1", name: "AHU 1", semantics: { haystack: ["ahu", "equipp"] } }],
          points: [bacnetPoint("hot", 1, { equip: "ahu1", semantics: { haystack: ["hot-water", "temp", "sensor"] } })]
        },
        {
          protocol: "simulator",
          id: "pump",
          semantics: { haystack: ["pump", "equip", "flurble"] },
          points: [{ id: "speed", name: "Speed", waveform: "constant", min: 1, max: 1 }]
        }
      ])
      expect(
        warnings.map((warning) => [warning.code, warning.value, warning.paths[0], warning.fixes[0]?.value])
      ).toEqual([
        [
          "unknown-haystack-tag",
          "equipp",
          "devices.ahu-controller.equipment.ahu1.semantics.haystack",
          ["ahu", "equip"]
        ],
        [
          "unknown-haystack-tag",
          "hot-water",
          "devices.ahu-controller.points.hot.semantics.haystack",
          ["hot", "water", "temp", "sensor"]
        ],
        ["unknown-haystack-tag", "flurble", "devices.pump.semantics.haystack", undefined]
      ])
    })
  )

  it.effect("gives every finding on one list the same fix, so applying them in any order corrects them all", () =>
    Effect.gen(function* () {
      const warnings = yield* warningsOf([
        {
          ...controller,
          points: [bacnetPoint("hot", 1, { equip: "ahu1", semantics: { haystack: ["tmep", "snsor", "hot-water"] } })]
        }
      ])
      const fixes = warnings.flatMap((warning) => warning.fixes.map((fix) => fix.value))
      expect(fixes).toHaveLength(3)
      for (const fix of fixes) expect(fix).toEqual(["temp", "sensor", "hot", "water"])
    })
  )

  it.effect("warns where the semantics disagree, and only where that is certain", () =>
    Effect.gen(function* () {
      const warnings = yield* warningsOf([
        {
          ...controller,
          semantics: undefined,
          equipment: [
            { id: "ahu1", name: "AHU 1", semantics: { brick: "Supply_Air_Temperature_Sensor" } },
            { id: "ahu2", name: "AHU 2", semantics: { haystack: ["ahu", "equip", "sensor"] } }
          ],
          points: [
            bacnetPoint("ahu1-sat", 1, {
              equip: "ahu1",
              semantics: { brick: "Supply_Air_Temperature_Sensor", haystack: ["air", "temp", "cmd"] }
            }),
            bacnetPoint("ahu1-unit", 2, { equip: "ahu1", semantics: { brick: "AHU" } }),
            bacnetPoint("ahu1-room", 3, { equip: "ahu1", semantics: { brick: "Room" } }),
            bacnetPoint("ahu2-both", 4, { equip: "ahu2", semantics: { haystack: ["air", "temp", "sensor", "sp"] } }),
            // A class that only resembles a sensor says nothing certain: no disagreement, the class is warned about.
            bacnetPoint("ahu2-fuzzy", 5, { equip: "ahu2", semantics: { brick: "Fuzzy_Sensor", haystack: ["cmd"] } })
          ]
        }
      ])
      expect(
        warnings.filter((warning) => warning.code === "semantics-disagree").map((warning) => warning.value)
      ).toEqual([
        "Supply_Air_Temperature_Sensor",
        "sensor",
        "Supply_Air_Temperature_Sensor + cmd",
        "AHU",
        "Room",
        "sensor + sp"
      ])
      const sensorAndCommand = warnings.find((warning) => warning.value === "Supply_Air_Temperature_Sensor + cmd")
      expect(sensorAndCommand?.paths).toEqual(["devices.ahu-controller.points.ahu1-sat.semantics.haystack"])
      expect(warnings.find((warning) => warning.value === "Fuzzy_Sensor")?.code).toBe("unknown-brick-class")
    })
  )

  it.effect("names a deprecated class's replacement", () =>
    Effect.gen(function* () {
      const [warning] = yield* warningsOf([
        {
          ...controller,
          equipment: undefined,
          points: [bacnetPoint("av", 1, { semantics: { brick: "Chilled_Water_Discharge_Flow_Sensor" } })]
        }
      ])
      expect(warning).toMatchObject({ code: "deprecated-brick-class", didYouMean: "Leaving_Chilled_Water_Flow_Sensor" })
    })
  )
})

const withTypo = (): Effect.Effect<GatewayConfig, unknown> =>
  config([
    {
      ...controller,
      points: [bacnetPoint("ahu1-sat", 1, { equip: "ahu1", semantics: { brick: "Suply_Air_Temperature_Sensor" } })]
    }
  ])

describe("semantics in check and doctor", () => {
  it.effect("warns in check and its --json, and passes without a warning when all is known", () =>
    Effect.gen(function* () {
      const decoded = yield* withTypo()
      const text = describeConfig(decoded)
      expect(text).toContain(
        "! semantics  Brick class Suply_Air_Temperature_Sensor is not in Brick 1.5.0; did you mean Supply_Air_Temperature_Sensor? (devices.ahu-controller.points.ahu1-sat.semantics.brick)"
      )
      expect(text).toContain("Config ok, 2 warnings.")
      const summary = configSummary(decoded)
      expect(summary.semantics).toHaveLength(1)
      expect(summary.semantics[0]?.code).toBe("unknown-brick-class")
      expect(summary.warnings.some((warning) => warning.includes("Suply_Air_Temperature_Sensor"))).toBe(true)
      expect(describeConfig(yield* config([controller]))).toContain(
        "✓ semantics  2 places tagged, all in Brick 1.5.0, Haystack 4.0.0"
      )
    })
  )

  it.effect("is a doctor warning whose next command writes the class meant", () =>
    Effect.gen(function* () {
      const findings = semanticsFindings(yield* withTypo(), "ot-gateway", defaultConfigPath)
      expect(findings).toEqual([
        expect.objectContaining({
          check: "semantics",
          status: "warn",
          code: "unknown-brick-class",
          didYouMean: "Supply_Air_Temperature_Sensor",
          next: "ot-gateway config set devices.ahu-controller.points.ahu1-sat.semantics.brick Supply_Air_Temperature_Sensor"
        })
      ])
      expect(
        semanticsFindings(
          yield* config([{ ...controller, equipment: undefined, points: [bacnetPoint("x", 1)] }]),
          "ot-gateway",
          "ot-gateway.json"
        )
      ).toEqual([])
    })
  )
})

describe("equipment in the points list and the catalog", () => {
  it.effect("round-trips a device's equipment and a device's own semantics through export and import", () =>
    Effect.gen(function* () {
      const heatPump = {
        protocol: "modbus-tcp",
        id: "heat-pump-1",
        host: "10.0.1.40",
        semantics: { brick: "Packaged_Heat_Pump", haystack: ["heatPump", "equip"] },
        points: [{ id: "flow-temp", name: "Flow temp", table: "input", address: 0, dataType: "int16" }]
      }
      // Without point semantics, which a list has no column for.
      const untagged = {
        ...controller,
        points: [
          bacnetPoint("ahu1-sat", 1, { equip: "ahu1" }),
          bacnetPoint("ahu1-rat", 2, { equip: "ahu1" }),
          bacnetPoint("ahu2-sat", 3, { equip: "ahu2" })
        ]
      }
      const decoded = yield* config([untagged, heatPump])
      const list = exportPointsList(decoded)
      expect(list.notCarried).toEqual([])
      expect(list.columns).toEqual(expect.arrayContaining(["equip", "equip_name", "equip_brick", "equip_haystack"]))
      const csv = exportCsv(list)
      expect(csv).toContain("ahu1,AHU 1,AHU,ahu equip")
      expect(csv).toContain("ahu2,Air handler two")
      for (const text of [csv, exportJson(list)]) {
        const again = yield* config(yield* devicesFromPointsList(text))
        expect(again.devices).toEqual(decoded.devices)
      }
    })
  )

  it.effect("names the rows of a device with equipment that name none, by line and column", () =>
    Effect.gen(function* () {
      const list = [
        "device,point,equip,equip_brick,device_instance,object_type,object_instance",
        "AHU controller,AHU1.SAT,AHU1,AHU,1001,analog-input,1",
        "AHU controller,Outside air,,,1001,analog-input,2"
      ].join("\n")
      const error = yield* Effect.flip(devicesFromPointsList(list))
      expect(error.issues).toEqual([
        expect.objectContaining({ line: 3, column: "equip", message: expect.stringContaining("every point names one") })
      ])
    })
  )

  it.effect("gives each point its equipment in the catalog the status page groups by", () =>
    Effect.gen(function* () {
      const catalog = pointCatalog(yield* config([controller]))
      expect(catalog.points.map((point) => point.equip)).toEqual([
        { id: "ahu1", name: "AHU 1", brick: "AHU", haystack: ["ahu", "equip"] },
        { id: "ahu1", name: "AHU 1", brick: "AHU", haystack: ["ahu", "equip"] },
        { id: "ahu2", name: "Air handler two" }
      ])
    })
  )
})

describe("equipment suggested from object names", () => {
  it("takes the part before the last separator, and suggests only two prefixes or more", () => {
    expect(equipmentPrefix("AHU1.SAT")).toBe("AHU1")
    expect(equipmentPrefix("Bldg/AHU2/RAT")).toBe("Bldg/AHU2")
    expect(equipmentPrefix("Supply_Air_Temp")).toBeUndefined()
    expect(suggestEquipment("ctl", ["AHU1.SAT", "AHU1.RAT", "AHU2.SAT", "Outside air"])).toEqual({
      device: "ctl",
      equipment: [
        { id: "ahu-1", name: "AHU1", points: ["AHU1.SAT", "AHU1.RAT"] },
        { id: "ahu-2", name: "AHU2", points: ["AHU2.SAT"] }
      ],
      ungrouped: ["Outside air"]
    })
    expect(suggestEquipment("ctl", ["AHU1.SAT", "AHU1.RAT"])).toBeUndefined()
  })

  it.effect("names the suggestion of an EDE file, and writes the equip column only when asked", () =>
    Effect.gen(function* () {
      const header =
        "# keyname;device obj.-instance;object-name;object-type;object-instance;description;present-value-default;min-present-value;max-present-value;settable;supports COV;hi-limit;low-limit;state-text-reference;unit-code"
      const ede = [
        "PROJECT_NAME;Test",
        "VERSION_OF_LAYOUT;2.2",
        header,
        "Controller;1001;Controller;8;1001;;;;;;;;;;",
        "AHU1.SAT;1001;AHU1.SAT;0;1;;;;;;;;;;62",
        "AHU1.RAT;1001;AHU1.RAT;0;2;;;;;;;;;;62",
        "AHU2.SAT;1001;AHU2.SAT;0;3;;;;;;;;;;62",
        "Outside;1001;Outside;0;4;;;;;;;;;;62"
      ].join("\n")
      const shown = yield* edeToPointsList(ede)
      expect(shown.equipment.map((suggestion) => suggestion.equipment.map((piece) => piece.id))).toEqual([
        ["ahu-1", "ahu-2"]
      ])
      expect(shown.list.split("\n")[0]).not.toContain("equip")
      const written = yield* edeToPointsList(ede, { equipment: true })
      const [device] = yield* devicesFromPointsList(written.list)
      expect(device?.equipment?.map((piece) => piece.id)).toEqual(["ahu-1", "ahu-2", "controller"])
      expect(device?.points.map((point) => point.equip)).toEqual(["ahu-1", "ahu-1", "ahu-2", "controller"])
    })
  )
})
