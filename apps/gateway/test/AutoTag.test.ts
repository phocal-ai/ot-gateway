/**
 * Brick and Haystack from a point's own words, unit and type: the classes and tags building lists in English and
 * German name for certain, only classes and tags the pinned vocabularies have, and nothing where the words disagree.
 * Then `points tag` on a config file, and `import` of a list without the columns.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { describe, expect, it } from "@effect/vitest"
import { parseConfig } from "@ot-gateway/core"
import { Effect, FileSystem, type Scope } from "effect"
import { describeTagging, suggestSemantics, type TagInput, tagDevices } from "../src/AutoTag.ts"
import { importPointsList } from "../src/Import.ts"
import { exportPointsList } from "../src/PointsExport.ts"
import { formatPointsTag, tagConfigPoints } from "../src/PointsTag.ts"
import { findInVocabulary, vocabulary } from "../src/SemanticsCheck.ts"

const cases: ReadonlyArray<readonly [TagInput, string | undefined, ReadonlyArray<string> | undefined]> = [
  // English abbreviations and words
  [
    { name: "AHU1.SAT", unit: "unit:DEG_C", objectType: "analog-input" },
    "Supply_Air_Temperature_Sensor",
    ["point", "sensor", "temp", "air", "discharge"]
  ],
  [
    { name: "Return air temperature", unit: "°C", objectType: "analog-input" },
    "Return_Air_Temperature_Sensor",
    ["point", "sensor", "temp", "air", "return"]
  ],
  [
    { name: "Room temperature setpoint", unit: "unit:DEG_C", objectType: "analog-value" },
    "Target_Zone_Air_Temperature_Setpoint",
    ["point", "sp", "temp", "air", "zone"]
  ],
  [
    { name: "OAT", unit: "unit:DEG_C", objectType: "analog-input" },
    "Outside_Air_Temperature_Sensor",
    ["point", "sensor", "temp", "air", "outside"]
  ],
  // German, as GLT lists write it: compounds, Sollwert and Istwert, Vorlauf and Rücklauf
  [
    { name: "RLT01 Zuluft Temperatur Istwert", unit: "°C", objectType: "analog-value" },
    "Supply_Air_Temperature_Sensor",
    ["point", "sensor", "temp", "air", "discharge"]
  ],
  [
    { name: "Zulufttemperatur Sollwert", unit: "unit:DEG_C", objectType: "analog-value" },
    "Supply_Air_Temperature_Setpoint",
    ["point", "sp", "temp", "air", "discharge"]
  ],
  [
    { name: "Raumtemperatur", unit: "unit:DEG_C", objectType: "analog-input" },
    "Zone_Air_Temperature_Sensor",
    ["point", "sensor", "temp", "air", "zone"]
  ],
  [
    { name: "HK1 Vorlauftemperatur", unit: "unit:DEG_C", objectType: "analog-input" },
    "Leaving_Hot_Water_Temperature_Sensor",
    ["point", "sensor", "temp", "water", "hot"]
  ],
  [
    { name: "Rücklauf Temp", unit: "unit:DEG_C", objectType: "analog-input" },
    "Entering_Water_Temperature_Sensor",
    ["point", "sensor", "temp", "water"]
  ],
  [
    { name: "Raumfeuchte", unit: "unit:PERCENT_RH", objectType: "analog-input" },
    "Zone_Air_Humidity_Sensor",
    ["point", "sensor", "humidity", "air", "zone"]
  ],
  [
    { name: "CO2 Raum", unit: "unit:PPM", objectType: "analog-input" },
    "Zone_CO2_Level_Sensor",
    ["point", "sensor", "co2", "air", "zone"]
  ],
  [
    { name: "Filter Differenzdruck", unit: "Pa", objectType: "analog-input" },
    "Filter_Differential_Pressure_Sensor",
    ["point", "sensor", "pressure"]
  ],
  // States and commands
  [{ name: "Zuluftventilator Betrieb", objectType: "binary-input" }, "Fan_Status", ["point", "sensor", "fan", "run"]],
  // Fault_Status is no alarm class: the gateway raises no alarm events from it until a person sets alarm on or off.
  [{ name: "Sammelstörung", objectType: "binary-input" }, "Fault_Status", undefined],
  [{ name: "Pumpe HK1", objectType: "binary-output" }, "Pump_Command", ["point", "cmd", "pump", "run"]],
  [{ name: "Freigabe Anlage", objectType: "binary-output" }, "Enable_Command", ["point", "cmd", "enable"]],
  [
    { name: "Heizventil Stellsignal", unit: "%", objectType: "analog-output" },
    "Valve_Position_Command",
    ["point", "cmd", "valve"]
  ],
  [
    { name: "Ventilator Drehzahl", unit: "%", objectType: "analog-output" },
    "Fan_Speed_Command",
    ["point", "cmd", "fan", "speed"]
  ],
  // Meters on Modbus: a reading whatever its table
  [
    { name: "Wirkleistung", unit: "kW", table: "holding", dataType: "float32" },
    "Electric_Power_Sensor",
    ["point", "sensor", "power", "elec"]
  ],
  [
    { name: "Spannung L1", unit: "V", table: "holding", dataType: "float32" },
    "Voltage_Sensor",
    ["point", "sensor", "volt", "elec"]
  ],
  [
    { name: "WMZ Leistung", unit: "kW", objectType: "analog-input" },
    "Thermal_Power_Sensor",
    ["point", "sensor", "power"]
  ],
  // A heat pump draws electric power: Waermepumpe says nothing thermal
  [
    { name: "Wärmepumpe Leistung", unit: "kW", objectType: "analog-input" },
    "Power_Sensor",
    ["point", "sensor", "power"]
  ],
  // A value with no word for its kind: Haystack says what is certain, Brick nothing
  [
    { name: "Room temperature", unit: "unit:DEG_C", objectType: "analog-value" },
    undefined,
    ["point", "temp", "air", "zone"]
  ]
]

// A heat pump plant: the heat pump, a heating buffer tank feeding floor heating, a domestic hot water tank, as a
// mapping file with plant keys (AKS) and descriptions names them.
const heatPump: ReadonlyArray<readonly [TagInput, string | undefined, ReadonlyArray<string> | undefined]> = [
  [
    { name: "WP01 Vorlauftemperatur Istwert", unit: "°C", objectType: "analog-input" },
    "Leaving_Water_Temperature_Sensor",
    ["point", "sensor", "temp", "water"]
  ],
  [
    { name: "=HZG01+WP01-B11", description: "Vorlauf T MW", unit: "°C", objectType: "analog-input" },
    "Leaving_Water_Temperature_Sensor",
    ["point", "sensor", "temp", "water"]
  ],
  [
    { name: "WP01 Ruecklauftemperatur", unit: "°C", objectType: "analog-input" },
    "Entering_Water_Temperature_Sensor",
    ["point", "sensor", "temp", "water"]
  ],
  [{ name: "WP01 Betriebsmeldung", objectType: "binary-input" }, "Run_Status", ["point", "sensor", "run"]],
  [{ name: "Heat Pump Run", objectType: "binary-input" }, "Run_Status", ["point", "sensor", "run"]],
  [
    { name: "WP01 Verdichter Betrieb", objectType: "binary-input" },
    "Run_Status",
    ["point", "sensor", "compressor", "run"]
  ],
  [
    { name: "WP01 Leistungsaufnahme elektrisch", unit: "kW", objectType: "analog-input" },
    "Electric_Power_Sensor",
    ["point", "sensor", "power", "elec"]
  ],
  [
    { name: "WP01 Heizleistung", unit: "kW", objectType: "analog-input" },
    "Thermal_Power_Sensor",
    ["point", "sensor", "power"]
  ],
  [
    { name: "Wärmezähler Wärmemenge", unit: "kWh", objectType: "analog-input" },
    "Thermal_Energy_Usage_Sensor",
    ["point", "sensor", "energy"]
  ],
  [
    { name: "Stromzähler WP", unit: "kWh", objectType: "analog-input" },
    "Electric_Energy_Sensor",
    ["point", "sensor", "energy", "elec"]
  ],
  [
    { name: "WP01 Quelle Eintritt", description: "Wasser", unit: "°C", objectType: "analog-input" },
    "Entering_Water_Temperature_Sensor",
    ["point", "sensor", "temp", "water", "entering"]
  ],
  [
    { name: "Pufferspeicher Heizung Temperatur oben", unit: "°C", objectType: "analog-input" },
    "Heating_Hot_Water_Temperature_Sensor",
    ["point", "sensor", "temp", "water", "hot"]
  ],
  [
    { name: "Pufferspeicher Temperatur Mitte", unit: "°C", objectType: "analog-input" },
    "Water_Temperature_Sensor",
    ["point", "sensor", "temp", "water"]
  ],
  [
    { name: "Warmwasserspeicher Temperatur oben", unit: "°C", objectType: "analog-input" },
    "Domestic_Hot_Water_Temperature_Sensor",
    ["point", "sensor", "temp", "water", "hot", "domestic"]
  ],
  // SP02 is the plant key's second tank, not a setpoint.
  [
    { name: "=HZG01+SP02-B12", description: "Warmwasserspeicher T oben", unit: "°C", objectType: "analog-input" },
    "Domestic_Hot_Water_Temperature_Sensor",
    ["point", "sensor", "temp", "water", "hot", "domestic"]
  ],
  [
    { name: "TWW Speicher Temperatur Sollwert", unit: "°C", objectType: "analog-value" },
    "Domestic_Hot_Water_Temperature_Setpoint",
    ["point", "sp", "temp", "water", "hot", "domestic"]
  ],
  [{ name: "TWW Ladepumpe", objectType: "binary-output" }, "Pump_Command", ["point", "cmd", "pump", "run"]],
  [
    { name: "Fußbodenheizung Vorlauftemperatur", unit: "°C", objectType: "analog-input" },
    "Leaving_Hot_Water_Temperature_Sensor",
    ["point", "sensor", "temp", "water", "hot"]
  ],
  [
    { name: "FBH Rücklauf Temperatur", unit: "°C", objectType: "analog-input" },
    "Entering_Hot_Water_Temperature_Sensor",
    ["point", "sensor", "temp", "water", "hot"]
  ],
  [
    { name: "HK1 Mischer Stellsignal", unit: "%", objectType: "analog-output" },
    "Valve_Position_Command",
    ["point", "cmd", "valve"]
  ],
  [{ name: "HK1 Heizkreispumpe Ein/Aus", objectType: "binary-output" }, "Pump_Command", ["point", "cmd", "pump", "run"]]
]

describe("suggestSemantics", () => {
  it.each([...cases, ...heatPump])("%o", (input, brick, haystack) => {
    const suggestion = suggestSemantics(input)
    expect(suggestion?.brick).toBe(brick)
    expect(suggestion?.haystack).toEqual(haystack)
  })

  it("writes only classes and tags the pinned vocabularies have, and no deprecated class", () => {
    const { brick, brickReplacement, tags } = vocabulary()
    const suggestions = [...cases, ...heatPump].map(([input]) => suggestSemantics(input))
    const classes = suggestions.flatMap((each) => (each?.brick === undefined ? [] : [each.brick]))
    expect(classes.filter((name) => !brick.point.has(name))).toEqual([])
    expect(classes.filter((name) => brickReplacement.has(name))).toEqual([])
    expect(suggestions.flatMap((each) => each?.haystack ?? []).filter((tag) => !tags.has(tag))).toEqual([])
  })

  it("says nothing where the words say too little or disagree", () => {
    // No quantity, no state: a name alone.
    expect(suggestSemantics({ name: "BV-1", objectType: "binary-value" })).toBeUndefined()
    expect(suggestSemantics({ name: "Heating", objectType: "binary-value" })).toBeUndefined()
    // An operating mode, a temperature difference, a damper's contact, ventilation that is no valve.
    expect(suggestSemantics({ name: "WP01 Betriebsart", objectType: "multi-state-value" })).toBeUndefined()
    expect(suggestSemantics({ name: "Betriebsart", objectType: "binary-value" })).toBeUndefined()
    expect(suggestSemantics({ name: "Spreizung WP", unit: "K", objectType: "analog-input" })).toBeUndefined()
    expect(
      suggestSemantics({ name: "Raumtemperatur Abweichung", unit: "°C", objectType: "analog-value" })
    ).toBeUndefined()
    expect(suggestSemantics({ name: "Brandschutzklappe Zu", objectType: "binary-input" })).toBeUndefined()
    expect(suggestSemantics({ name: "Ventil Auf", objectType: "binary-output" })).toBeUndefined()
    expect(suggestSemantics({ name: "Ventilation Enable", objectType: "binary-output" })?.haystack).toEqual([
      "point",
      "cmd",
      "enable"
    ])
    // A state word on a number: two readings, neither certain.
    expect(
      suggestSemantics({ name: "Betriebsdruck Heizung", unit: "unit:BAR", objectType: "analog-input" })
    ).toBeUndefined()
    expect(suggestSemantics({ name: "Fehlerstrom", unit: "unit:MilliA", objectType: "analog-input" })).toBeUndefined()
    expect(
      suggestSemantics({ name: "Freigabetemperatur Wärmepumpe", unit: "unit:DEG_C", objectType: "analog-value" })
    ).toBeUndefined()
    // Hours as discovery writes them; ppm without CO2 in the name; a district heating network is no electricity.
    expect(suggestSemantics({ name: "Pumpe Betrieb", unit: "unit:HR", objectType: "analog-value" })).toBeUndefined()
    for (const objectType of ["analog-value", "large-analog-value", "integer-value", "positive-integer-value"]) {
      expect(suggestSemantics({ name: "Pumpe Betrieb", objectType })).toBeUndefined()
    }
    expect(suggestSemantics({ name: "Luftqualität VOC", unit: "unit:PPM", objectType: "analog-input" })).toBeUndefined()
    expect(
      suggestSemantics({ name: "Fernwärmenetz Leistung", unit: "unit:KiloW", objectType: "analog-input" })
    ).toMatchObject({
      brick: "Power_Sensor"
    })
    expect(
      suggestSemantics({ name: "Volumenstrom Heizkreis", unit: "unit:M3-PER-HR", objectType: "analog-input" })?.haystack
    ).not.toContain("elec")
    // Operating hours are a number about the state, not the state.
    expect(suggestSemantics({ name: "Betriebsstunden Pumpe", unit: "h", objectType: "analog-value" })).toBeUndefined()
    // An alarm's polarity (active when on, or off for a normally-closed contact) is a person's to set.
    expect(suggestSemantics({ name: "Frostschutz Alarm", objectType: "binary-input" })).toBeUndefined()
    // A % is no temperature: the word and the unit disagree.
    expect(suggestSemantics({ name: "Temperature", unit: "unit:PERCENT", objectType: "analog-input" })).toBeUndefined()
    // Supply and return in one name: the temperature is certain, where it is not.
    expect(suggestSemantics({ name: "Zuluft Abluft Temp", unit: "unit:DEG_C", objectType: "analog-input" })).toEqual(
      expect.objectContaining({ brick: "Air_Temperature_Sensor", haystack: ["point", "sensor", "temp", "air"] })
    )
  })

  it("says what it worked a point out from", () => {
    expect(suggestSemantics({ name: "AHU1.SAT", unit: "unit:DEG_C", objectType: "analog-input" })?.because).toEqual([
      "unit:DEG_C",
      "sat",
      "analog-input"
    ])
  })
})

describe("tagDevices", () => {
  it("tags the points without semantics and keeps what a person wrote", () => {
    const tagging = tagDevices([
      {
        id: "ahu-1",
        points: [
          { id: "sat", name: "AHU1.SAT", unit: "unit:DEG_C", objectType: "analog-input" },
          { id: "rat", name: "AHU1.RAT", unit: "unit:DEG_C", objectType: "analog-input", semantics: { brick: "Mine" } },
          { id: "x", name: "BV-1", objectType: "binary-value" }
        ]
      }
    ])
    expect(tagging.devices[0]?.points.map((point) => point.semantics)).toEqual([
      { brick: "Supply_Air_Temperature_Sensor", haystack: ["point", "sensor", "temp", "air", "discharge"] },
      { brick: "Mine" },
      undefined
    ])
    expect(tagging.tagged.map((each) => `${each.device}/${each.point}`)).toEqual(["ahu-1/sat"])
    expect(tagging.untagged).toEqual([{ device: "ahu-1", point: "x" }])
    expect(describeTagging(tagging)).toBe(
      "Brick and Haystack: tagged 1 of 2 untagged points from their names, units and object types; 1 say too little and stay untagged"
    )
    expect(describeTagging({ tagged: [], untagged: [] })).toBeUndefined()
  })
})

const run = <A, E>(effect: Effect.Effect<A, E, NodeServices.NodeServices | Scope.Scope>) =>
  effect.pipe(Effect.scoped, Effect.provide(NodeServices.layer))

const configWith = (devices: ReadonlyArray<unknown>) =>
  `${JSON.stringify({ site: "s", building: "b", mqtt: { url: "mqtt://localhost:1883" }, devices }, null, 2)}\n`

const ahu = {
  protocol: "bacnet-ip",
  id: "ahu",
  deviceInstance: 2001,
  points: [
    { id: "sat", name: "Zulufttemperatur", unit: "unit:DEG_C", objectType: "analog-input", instance: 1 },
    { id: "mode", name: "Mode", objectType: "multi-state-value", instance: 2 },
    {
      id: "rat",
      name: "Return air",
      unit: "unit:DEG_C",
      objectType: "analog-input",
      instance: 3,
      semantics: { brick: "Return_Air_Temperature_Sensor" }
    }
  ]
}

describe("points tag", () => {
  it.effect("writes semantics into the untagged points, keeps the rest, and a dry run writes nothing", () =>
    run(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = `${yield* fs.makeTempDirectoryScoped()}/ot-gateway.json`
        yield* fs.writeFileString(path, configWith([ahu]))
        const dry = yield* tagConfigPoints(path, { dryRun: true })
        expect(dry.tagged.map((each) => each.point)).toEqual(["sat"])
        expect(dry.untagged).toEqual([{ device: "ahu", point: "mode" }])
        expect(yield* fs.readFileString(path)).toBe(configWith([ahu]))
        const report = yield* tagConfigPoints(path, { dryRun: false })
        expect(report.changed).toBe(true)
        expect(report.backup).toBe(`${path}.bak`)
        const written = yield* fs.readFileString(path)
        expect(JSON.parse(written)).toMatchObject({ site: "s", building: "b" })
        const points = (yield* parseConfig(written)).devices[0]?.points
        expect(points?.map((point) => point.semantics)).toEqual([
          { brick: "Supply_Air_Temperature_Sensor", haystack: ["point", "sensor", "temp", "air", "discharge"] },
          undefined,
          { brick: "Return_Air_Temperature_Sensor" }
        ])
        expect(formatPointsTag(report).split("\n").slice(0, 2)).toEqual([
          `tagged 1 point of ${path}:`,
          "  ahu/sat  Supply_Air_Temperature_Sensor  [point sensor temp air discharge]  from unit:DEG_C, temperatur, analog-input, zuluft, luft"
        ])
        // Again: nothing left to tag, nothing written.
        expect((yield* tagConfigPoints(path, { dryRun: false })).changed).toBe(false)
      })
    )
  )
})

describe("import", () => {
  it.effect("tags the points of a list without brick and haystack, and leaves a list's own as they are", () =>
    run(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const folder = yield* fs.makeTempDirectoryScoped()
        const path = `${folder}/ot-gateway.json`
        yield* fs.writeFileString(path, configWith([]))
        const list = [
          "device,point,unit,brick,device_instance,object_type,object_instance",
          "AHU,Raumtemperatur,°C,,2001,analog-input,1",
          "AHU,Aussentemperatur,°C,Outside_Air_Temperature_Sensor,2001,analog-input,2",
          // - keeps a point untagged, through export and import again and points tag.
          "AHU,Zulufttemperatur,°C,-,2001,analog-input,3"
        ].join("\n")
        yield* fs.writeFileString(`${folder}/points.csv`, list)
        const result = yield* importPointsList(`${folder}/points.csv`, path, { dryRun: false })
        expect(result.tagging.tagged.map((each) => each.point)).toEqual(["raumtemperatur"])
        const points = result.config?.devices[0]?.points
        expect(points?.map((point) => point.semantics)).toEqual([
          { brick: "Zone_Air_Temperature_Sensor", haystack: ["point", "sensor", "temp", "air", "zone"] },
          { brick: "Outside_Air_Temperature_Sensor" },
          {}
        ])
        const again = yield* tagConfigPoints(path, { dryRun: true, command: "points tag" })
        expect(again.tagged).toEqual([])
        const config = result.config
        expect(config).toBeDefined()
        const exported = config === undefined ? [] : exportPointsList(config).rows
        expect(exported.find((row) => row["point"] === "zulufttemperatur")).toMatchObject({ brick: "-" })
      })
    )
  )
})

describe("findInVocabulary", () => {
  it("finds the classes holding every word and the tags holding one, deprecated classes left out", () => {
    const found = findInVocabulary(["domestic hot water", "temperature"])
    expect(found.points).toContain("Domestic_Hot_Water_Temperature_Sensor")
    expect(found.points.every((name) => name.includes("Domestic_Hot_Water"))).toBe(true)
    expect(findInVocabulary(["tank"]).equipment).toContain("Thermal_Energy_Storage_Tank")
    expect(findInVocabulary(["radiant"]).tags).toContain("radiantFloor")
    expect(findInVocabulary(["supply", "water", "temperature", "sensor"]).points).not.toContain(
      "Supply_Water_Temperature_Sensor"
    )
    expect(findInVocabulary(["temperature", "setpoint", "command", "electric"]).tags).toEqual(
      expect.arrayContaining(["temp", "sp", "cmd", "elec"])
    )
    expect(findInVocabulary([]).points).toEqual([])
  })
})
