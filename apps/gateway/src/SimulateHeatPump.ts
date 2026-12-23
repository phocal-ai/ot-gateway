/**
 * A simulated heat pump plant controller, `ot-gateway simulate bacnet --plant heat-pump`: a brine heat pump, a
 * buffer tank for the heating that feeds a floor heating circuit, and a domestic hot water tank, as one BACnet
 * controller of a building's automation names them: object names in a plant-key style (`HZG01_WP01_VL_T`) and German
 * descriptions. It is there to rehearse a site where only a mapping file says what each object is
 * (`points match`, then `import`, which tags the points), so its objects carry what such a site's would, no more.
 *
 * The values hold still apart from a slow swing of the temperatures and the meters counting up, enough for a
 * gateway to see values change.
 */
import { setPresentValue, type SimulatedDevice, type SimulatedObjectConfig } from "@ot-gateway/bacnet"
import { monotonicMillis } from "@ot-gateway/core"
import { Console, Effect, Schedule } from "effect"

/** BACnetEngineeringUnits (ASHRAE 135, clause 21). */
const DEGREES_CELSIUS = 62
const KILOWATTS = 48
const KILOWATT_HOURS = 19
const PERCENT = 98
const HOURS = 71

export interface PlantObject extends SimulatedObjectConfig {
  /** The site's key for the point, as a mapping file gives it (AKS style). */
  readonly key: string
  /** The equipment, as a mapping file names it. */
  readonly equip: string
}

const analog = (
  objectType: "analog-input" | "analog-value" | "analog-output",
  instance: number,
  name: string,
  key: string,
  description: string,
  equip: string,
  value: number,
  units: number
): PlantObject => ({
  objectType,
  instance,
  name,
  key,
  description,
  equip,
  presentValue: { type: "real", value },
  units
})

const binary = (
  objectType: "binary-input" | "binary-value" | "binary-output",
  instance: number,
  name: string,
  key: string,
  description: string,
  equip: string,
  on: boolean
): PlantObject => ({
  objectType,
  instance,
  name,
  key,
  description,
  equip,
  presentValue: { type: "enumerated", value: on ? 1 : 0 }
})

const HP = "Wärmepumpe"
const BUFFER = "Pufferspeicher Heizung"
const FLOOR = "Fußbodenheizung"
const DHW = "Warmwasserspeicher"
const PLANT = "Heizzentrale"

/** The plant's objects, in the order a mapping file would list them. */
export const HEAT_PUMP_OBJECTS: ReadonlyArray<PlantObject> = [
  analog(
    "analog-input",
    1,
    "HZG01_WP01_VL_T",
    "=HZG01+WP01-B11",
    "Vorlauftemperatur Wärmepumpe",
    HP,
    38.5,
    DEGREES_CELSIUS
  ),
  analog(
    "analog-input",
    2,
    "HZG01_WP01_RL_T",
    "=HZG01+WP01-B12",
    "Rücklauftemperatur Wärmepumpe",
    HP,
    33,
    DEGREES_CELSIUS
  ),
  analog(
    "analog-input",
    3,
    "HZG01_WP01_QE_T",
    "=HZG01+WP01-B13",
    "Wärmequelle Eintritt Temperatur Wasser",
    HP,
    9.2,
    DEGREES_CELSIUS
  ),
  analog(
    "analog-input",
    4,
    "HZG01_WP01_QA_T",
    "=HZG01+WP01-B14",
    "Wärmequelle Austritt Temperatur Wasser",
    HP,
    5.8,
    DEGREES_CELSIUS
  ),
  analog(
    "analog-input",
    5,
    "HZG01_WP01_PEL",
    "=HZG01+WP01-P01",
    "Leistungsaufnahme elektrisch Wärmepumpe",
    HP,
    3.2,
    KILOWATTS
  ),
  analog("analog-input", 6, "HZG01_WP01_PTH", "=HZG01+WP01-P02", "Heizleistung Wärmepumpe", HP, 12.8, KILOWATTS),
  analog(
    "analog-input",
    7,
    "HZG01_WMZ01_E",
    "=HZG01+WMZ01-P01",
    "Wärmemenge Wärmezähler Wärmepumpe",
    HP,
    48_211,
    KILOWATT_HOURS
  ),
  analog(
    "analog-input",
    8,
    "HZG01_EZ01_E",
    "=HZG01+EZ01-P01",
    "Stromzähler Wärmepumpe Energie",
    HP,
    12_950,
    KILOWATT_HOURS
  ),
  binary("binary-input", 1, "HZG01_WP01_BM", "=HZG01+WP01-S01", "Betriebsmeldung Wärmepumpe", HP, true),
  binary("binary-input", 2, "HZG01_WP01_SM", "=HZG01+WP01-S02", "Sammelstörung Wärmepumpe", HP, false),
  binary("binary-input", 3, "HZG01_WP01_VD_BM", "=HZG01+WP01-S03", "Verdichter Betrieb", HP, true),
  binary("binary-output", 1, "HZG01_WP01_FG", "=HZG01+WP01-K01", "Freigabe Wärmepumpe", HP, true),
  {
    objectType: "multi-state-value",
    instance: 1,
    name: "HZG01_WP01_BA",
    key: "=HZG01+WP01-K02",
    description: "Betriebsart Wärmepumpe",
    equip: HP,
    presentValue: { type: "unsigned", value: 2 },
    stateText: ["Aus", "Heizen", "Warmwasser"]
  },
  analog("analog-value", 1, "HZG01_WP01_BS", "=HZG01+WP01-C01", "Betriebsstunden Verdichter", HP, 15_234, HOURS),
  analog(
    "analog-input",
    9,
    "HZG01_SP01_T_O",
    "=HZG01+SP01-B11",
    "Pufferspeicher Heizung Temperatur oben",
    BUFFER,
    40.1,
    DEGREES_CELSIUS
  ),
  analog(
    "analog-input",
    10,
    "HZG01_SP01_T_U",
    "=HZG01+SP01-B12",
    "Pufferspeicher Heizung Temperatur unten",
    BUFFER,
    34.2,
    DEGREES_CELSIUS
  ),
  analog(
    "analog-input",
    11,
    "HZG01_HK01_VL_T",
    "=HZG01+HK01-B11",
    "Fußbodenheizung Vorlauftemperatur",
    FLOOR,
    32.5,
    DEGREES_CELSIUS
  ),
  analog(
    "analog-input",
    12,
    "HZG01_HK01_RL_T",
    "=HZG01+HK01-B12",
    "Fußbodenheizung Rücklauftemperatur",
    FLOOR,
    27.8,
    DEGREES_CELSIUS
  ),
  analog(
    "analog-value",
    2,
    "HZG01_HK01_VL_SW",
    "=HZG01+HK01-R01",
    "Fußbodenheizung Vorlauf Sollwert",
    FLOOR,
    33,
    DEGREES_CELSIUS
  ),
  analog(
    "analog-output",
    1,
    "HZG01_HK01_MV_Y",
    "=HZG01+HK01-M01",
    "Mischventil Fußbodenheizung Stellsignal",
    FLOOR,
    45,
    PERCENT
  ),
  binary(
    "binary-output",
    2,
    "HZG01_HK01_PU_SB",
    "=HZG01+HK01-M02",
    "Heizkreispumpe Fußbodenheizung Ein/Aus",
    FLOOR,
    true
  ),
  analog(
    "analog-input",
    13,
    "HZG01_SP02_T_O",
    "=HZG01+SP02-B11",
    "Warmwasserspeicher Temperatur oben",
    DHW,
    52.3,
    DEGREES_CELSIUS
  ),
  analog(
    "analog-input",
    14,
    "HZG01_SP02_T_U",
    "=HZG01+SP02-B12",
    "Warmwasserspeicher Temperatur unten",
    DHW,
    44,
    DEGREES_CELSIUS
  ),
  analog(
    "analog-value",
    3,
    "HZG01_SP02_T_SW",
    "=HZG01+SP02-R01",
    "Warmwasserspeicher Temperatur Sollwert",
    DHW,
    50,
    DEGREES_CELSIUS
  ),
  binary("binary-output", 3, "HZG01_SP02_LP_SB", "=HZG01+SP02-M01", "Warmwasser Ladepumpe Ein/Aus", DHW, false),
  binary("binary-input", 4, "HZG01_WW_ZP_BM", "=HZG01+WW01-M02", "Zirkulationspumpe Warmwasser Betrieb", DHW, true),
  analog("analog-input", 15, "HZG01_AT_T", "=HZG01+AT01-B11", "Außentemperatur", PLANT, 4.5, DEGREES_CELSIUS)
]

/** The device's name, as the controller would call itself. */
export const HEAT_PUMP_DEVICE_NAME = "HZG01 Heizzentrale"

/** The mapping file a site would hand over for this plant: object name, key, description and equipment. */
export const heatPumpMapping = (separator = ";") =>
  [
    ["BACnet-Objektname", "AKS", "Beschreibung", "Anlage"],
    ...HEAT_PUMP_OBJECTS.map((object) => [object.name, object.key, object.description ?? "", object.equip])
  ]
    .map((row) => row.join(separator))
    .join("\n")
    .concat("\n")

/** The temperatures that swing, by how much (K), and the meters, by how much they count per hour. */
const SWING: ReadonlyArray<readonly [number, number]> = [
  [1, 1.5],
  [2, 1],
  [9, 1],
  [10, 0.8],
  [11, 0.6],
  [12, 0.5],
  [13, 1.2],
  [14, 1]
]
const METERS: ReadonlyArray<readonly [number, number]> = [
  [7, 12.8],
  [8, 3.2]
]
/** One swing of the temperatures, in milliseconds. */
const PERIOD_MS = 10 * 60_000

/** Move the plant's values every few seconds until interrupted, and print the writes it took (`takeWrites`). */
export const runHeatPump = Effect.fn("runHeatPump")(function* (
  device: SimulatedDevice,
  takeWrites: () => ReadonlyArray<string>
) {
  const start = yield* monotonicMillis
  return yield* Effect.gen(function* () {
    for (const line of takeWrites()) yield* Console.log(line)
    const elapsed = (yield* monotonicMillis) - start
    const phase = Math.sin((2 * Math.PI * elapsed) / PERIOD_MS)
    for (const [instance, amplitude] of SWING) {
      const base = HEAT_PUMP_OBJECTS.find(
        (object) => object.objectType === "analog-input" && object.instance === instance
      )
      if (base?.presentValue.type !== "real") continue
      const value = Math.round((base.presentValue.value + amplitude * phase) * 10) / 10
      setPresentValue(device, { objectType: "analog-input", instance }, { type: "real", value })
    }
    for (const [instance, perHour] of METERS) {
      const base = HEAT_PUMP_OBJECTS.find(
        (object) => object.objectType === "analog-input" && object.instance === instance
      )
      if (base?.presentValue.type !== "real") continue
      const value = Math.round((base.presentValue.value + (perHour * elapsed) / 3_600_000) * 10) / 10
      setPresentValue(device, { objectType: "analog-input", instance }, { type: "real", value })
    }
  }).pipe(Effect.repeat(Schedule.spaced("5 seconds")))
})
