/**
 * A site's mapping file (object name, key, description) joined to what discovery found, in the layouts such files
 * come in, and the heat pump plant of `simulate bacnet --plant heat-pump` from its mapping to tagged points: every
 * point on its equipment, each tank's points tagged as that tank's.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { tagDevices } from "../src/AutoTag.ts"
import { toCsv } from "../src/Csv.ts"
import { devicesFromPointsList, parseDelimited } from "../src/PointsList.ts"
import { matchMapping, readMapping } from "../src/PointsMatch.ts"
import { HEAT_PUMP_OBJECTS, heatPumpMapping } from "../src/SimulateHeatPump.ts"

/** The heat pump controller's objects as `discover --points-list` writes them, without their descriptions. */
const found = toCsv([
  ["device", "point", "unit", "interval_s", "device_instance", "address", "object_type", "object_instance"],
  ...HEAT_PUMP_OBJECTS.map((object) => [
    "hzg01-heizzentrale",
    object.name,
    object.units === 62
      ? "unit:DEG_C"
      : object.units === 48
        ? "unit:KiloW"
        : object.units === 19
          ? "unit:KiloW-HR"
          : "",
    "10",
    "2001",
    "192.168.0.50",
    object.objectType,
    String(object.instance)
  ]),
  ["hzg01-heizzentrale", "HZG01_SPARE_1", "", "10", "2001", "192.168.0.50", "analog-value", "99"]
])

describe("readMapping", () => {
  it("finds its columns by their header, German or English, below title rows, with any separator", () => {
    const tab = [
      "Datenpunktliste Heizzentrale\tStand 12/2026",
      "",
      "Nr\tAnlagenkennzeichen\tBACnet Objekt\tKlartext\tEinheit",
      "1\t=HZG01+WP01-B11\tHZG01_WP01_VL_T\tVorlauftemperatur\t°C"
    ].join("\n")
    expect(readMapping(tab)).toMatchObject({
      ok: true,
      rows: [{ object: "HZG01_WP01_VL_T", key: "=HZG01+WP01-B11", description: "Vorlauftemperatur", unit: "°C" }],
      columns: { object: "BACnet Objekt", key: "Anlagenkennzeichen", description: "Klartext", unit: "Einheit" }
    })
    const english = 'Object Name,AKS Key,Description\nHZG01_WP01_VL_T,=HZG01+WP01-B11,"Supply temperature, heat pump"\n'
    expect(readMapping(english)).toMatchObject({
      ok: true,
      rows: [{ object: "HZG01_WP01_VL_T", key: "=HZG01+WP01-B11", description: "Supply temperature, heat pump" }]
    })
    expect(readMapping("AKS;Beschreibung\n=A;b\n")).toMatchObject({ ok: false })
    // A title row that names an object is no header; a title line without separators does not decide the separator.
    expect(
      readMapping("Objekt: Schule Nord;;\nObjektname;AKS;Beschreibung\nHZG01_AT_T;=HZG01+AT01-B11;Außentemperatur\n")
    ).toMatchObject({ ok: true, rows: [{ object: "HZG01_AT_T", key: "=HZG01+AT01-B11" }] })
    expect(
      readMapping(
        "Datenpunktliste Heizzentrale\nObjektname,AKS,Beschreibung\nHZG01_AT_T,=HZG01+AT01-B11,Außentemperatur\n"
      )
    ).toMatchObject({
      ok: true,
      rows: [{ object: "HZG01_AT_T", key: "=HZG01+AT01-B11", description: "Außentemperatur" }]
    })
  })
})

describe("matchMapping", () => {
  it("keeps the mapped objects with the key as the point, names what it left out and what it did not find", () => {
    const mapping = [
      "BACnet-Objektname;AKS;Beschreibung",
      "HZG01_WP01_VL_T;=HZG01+WP01-B11;Vorlauftemperatur Wärmepumpe",
      // Spelled otherwise than the device does: not found, with the object most like it.
      "HZG01_WP01_RL_TT;=HZG01+WP01-B12;Rücklauftemperatur Wärmepumpe",
      // Case and spaces do not matter; a row without a key keeps the object name.
      " hzg01_at_t ;;Außentemperatur"
    ].join("\n")
    const match = matchMapping(found, mapping)
    expect(match.ok).toBe(true)
    if (!match.ok) return
    expect(match.matched).toBe(2)
    expect(match.missing).toEqual([{ object: "HZG01_WP01_RL_TT", didYouMean: "HZG01_WP01_RL_T" }])
    expect(match.unmapped).toContain("HZG01_SPARE_1")
    const rows = parseDelimited(match.list)
    expect(rows[0]).toEqual([
      "device",
      "point",
      "name",
      "description",
      "unit",
      "interval_s",
      "device_instance",
      "address",
      "object_type",
      "object_instance"
    ])
    expect(rows.slice(1).map((row) => [row[1], row[3], row[9]])).toEqual([
      ["=HZG01+WP01-B11", "Vorlauftemperatur Wärmepumpe", "1"],
      ["HZG01_AT_T", "Außentemperatur", "15"]
    ])
  })

  it("offers a renamed object for a name not found: by the same description, or by spelling, each one once", () => {
    const withText = toCsv([
      ["device", "point", "description", "device_instance", "object_type", "object_instance"],
      ["plant", "HZG01_WP01_QA_T", "Wärmequelle Austritt Temperatur", "2001", "analog-input", "4"],
      ["plant", "TEMP_99", "Außentemperatur Nord", "2001", "analog-input", "5"],
      ["plant", "HZG01_WP01_VL_T", "Vorlauf", "2001", "analog-input", "1"]
    ])
    const mapping = [
      "Objekt-Name,AKS-Nr.,Text",
      // Renamed on site, a longer name: three letters off, within a sixth of it.
      "HZG01_WP01_QA_TEMP,=HZG01+WP01-B14,Wärmequelle Austritt",
      // As far from the same object, and shorter: nothing offered, rather than a wrong one.
      "HZG01_WP01_HD_P,=HZG01+WP01-B21,Hochdruck Kältekreis",
      // Nothing alike in the name, the same text as the device's.
      "HZG01_AT_T,=HZG01+AT01-B11,Außentemperatur  nord"
    ].join("\n")
    const match = matchMapping(withText, mapping)
    expect(match.ok).toBe(true)
    if (!match.ok) return
    expect(match.missing).toEqual([
      { object: "HZG01_WP01_QA_TEMP", didYouMean: "HZG01_WP01_QA_T" },
      { object: "HZG01_WP01_HD_P" },
      { object: "HZG01_AT_T", didYouMean: "TEMP_99" }
    ])
  })

  it("finds an object whose name discover wrote without its device's name in front, or as its id", () => {
    const shortened = toCsv([
      ["device", "point", "device_instance", "object_type", "object_instance"],
      ["heizzentrale", "Vorlauf T", "2001", "analog-input", "1"],
      ["heizzentrale", "hk1-vorlauf-t", "2001", "analog-input", "2"]
    ])
    const match = matchMapping(
      shortened,
      "Objektname;AKS\nHeizzentrale Vorlauf T;=A-B11\nHeizzentrale HK1 Vorlauf T;=A-B12\n"
    )
    expect(match).toMatchObject({ ok: true, matched: 2, missing: [] })
    if (!match.ok) return
    expect(
      parseDelimited(match.list)
        .slice(1)
        .map((row) => [row[1], row[6]])
    ).toEqual([
      ["=A-B11", "1"],
      ["=A-B12", "2"]
    ])
  })

  it("leaves out a name another device has as the mapping writes it, when the row's own device has it shortened", () => {
    const both = toCsv([
      ["device", "point", "device_instance", "object_type", "object_instance"],
      ["heizzentrale", "Vorlauf T", "2001", "analog-input", "1"],
      ["x", "Heizzentrale Vorlauf T", "9999", "analog-input", "1"]
    ])
    const mapping = "Objektname;AKS\nHeizzentrale Vorlauf T;=A-B11\n"
    expect(matchMapping(both, mapping)).toMatchObject({ ok: true, matched: 0, ambiguous: ["Heizzentrale Vorlauf T"] })
  })

  it("matches a shortened name only on the device the mapping's name starts with", () => {
    const other = toCsv([
      ["device", "point", "device_instance", "object_type", "object_instance"],
      ["lueftung", "Vorlauf T", "2002", "analog-input", "1"]
    ])
    const mapping = "Objektname;AKS\nHeizzentrale Vorlauf T;=A-B11\n"
    expect(matchMapping(other, mapping)).toMatchObject({
      ok: true,
      matched: 0,
      missing: [{ object: "Heizzentrale Vorlauf T", didYouMean: "Vorlauf T" }]
    })
    // Two devices of one name: discover writes the second with its instance behind the name.
    const second = matchMapping(other.replace("lueftung", "heizzentrale-2002"), mapping)
    expect(second).toMatchObject({ ok: true, matched: 1 })
  })

  it("leaves out an object name that two devices have: which one is the person's to say", () => {
    const twice = `${found}hzg02,HZG01_WP01_VL_T,unit:DEG_C,10,2002,192.168.0.51,analog-input,1\n`
    const match = matchMapping(twice, "Objektname;AKS\nHZG01_WP01_VL_T;=X\n")
    expect(match).toMatchObject({ ok: true, matched: 0, ambiguous: ["HZG01_WP01_VL_T"] })
  })

  it.effect("turns the heat pump plant's mapping into tagged points, each on its equipment", () =>
    Effect.gen(function* () {
      const match = matchMapping(found, heatPumpMapping())
      expect(match).toMatchObject({ ok: true, matched: HEAT_PUMP_OBJECTS.length, missing: [] })
      if (!match.ok) return
      const tagging = tagDevices(yield* devicesFromPointsList(match.list))
      const [device] = tagging.devices
      expect(device?.equipment?.map((piece) => [piece.id, piece.semantics?.brick])).toEqual([
        ["warmepumpe", undefined],
        ["pufferspeicher-heizung", "Thermal_Energy_Storage_Tank"],
        ["fussbodenheizung", "Radiant_Panel"],
        ["warmwasserspeicher", "Hot_Water_Storage_Tank"],
        ["heizzentrale", undefined]
      ])
      const byKey = new Map(device?.points.map((point) => [point.name, point]))
      const pointOf = (key: string) => {
        const point = byKey.get(key)
        return [point?.equip, point?.semantics?.brick]
      }
      // The heating buffer's and the hot water tank's temperatures, each on its tank, as that tank's.
      expect(pointOf("=HZG01+SP01-B11")).toEqual(["pufferspeicher-heizung", "Heating_Hot_Water_Temperature_Sensor"])
      expect(pointOf("=HZG01+SP02-B11")).toEqual(["warmwasserspeicher", "Domestic_Hot_Water_Temperature_Sensor"])
      expect(pointOf("=HZG01+SP02-R01")).toEqual(["warmwasserspeicher", "Domestic_Hot_Water_Temperature_Setpoint"])
      expect(pointOf("=HZG01+HK01-B11")).toEqual(["fussbodenheizung", "Leaving_Hot_Water_Temperature_Sensor"])
      expect(pointOf("=HZG01+WP01-P01")).toEqual(["warmepumpe", "Electric_Power_Sensor"])
      expect(pointOf("=HZG01+WP01-P02")).toEqual(["warmepumpe", "Thermal_Power_Sensor"])
      // An operating mode and operating hours stay untagged.
      expect(tagging.untagged.map((each) => each.point).toSorted()).toEqual(["hzg01-wp01-c01", "hzg01-wp01-k02"])
    }).pipe(Effect.provide(NodeServices.layer))
  )
})
