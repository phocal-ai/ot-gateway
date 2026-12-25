/**
 * Brick and Haystack semantics for a point that has none, worked out from what a points list, an EDE file or
 * discovery already says about it: its name and description (English or German, as building automation writes them:
 * `AHU1.SAT`, `RLT01 Zuluft Temperatur Istwert`), its unit and its BACnet object type or Modbus table.
 *
 * A wrong class is worse than none, so the rules only say what the point says: a quantity from its unit or a word
 * that names it, a kind (sensor, setpoint, command, status) from a word or an object type that settles it, a
 * position (supply, return, outside air…) from a word, and nothing where two words disagree. Brick needs all of
 * what makes its class; Haystack takes what is certain (a value with no kind still gets `point temp air`). Every
 * class and tag it writes is in the pinned vocabularies (`test/AutoTag.test.ts` checks each rule's output).
 */
import { vocabulary, vocabularyMissing } from "./SemanticsCheck.ts"

/** What a point says about itself. */
export interface TagInput {
  readonly name: string
  readonly description?: string | undefined
  /** A QUDT name (`unit:DEG_C`) or as written (`°C`). */
  readonly unit?: string | undefined
  /** BACnet: `analog-input`, `binary-output`, … */
  readonly objectType?: string | undefined
  /** Modbus: `holding`, `input`, `coil`, `discrete`. */
  readonly table?: string | undefined
  /** Modbus: `bool` for a bit. */
  readonly dataType?: string | undefined
}

export interface TagSuggestion {
  readonly brick?: string
  readonly haystack?: ReadonlyArray<string>
  /** What it was worked out from, in a few words each: `°C`, `Zuluft`, `analog-input`. */
  readonly because: ReadonlyArray<string>
}

type Quantity =
  | "temp"
  | "humidity"
  | "co2"
  | "pressure"
  | "flow"
  | "power"
  | "energy"
  | "volt"
  | "current"
  | "freq"
  | "speed"
  | "illuminance"
  | "position"
type Kind = "sensor" | "setpoint" | "command" | "status"
type Position = "supply" | "return" | "outside" | "exhaust" | "mixed" | "zone" | "discharge" | "entering" | "leaving"
type Medium = "air" | "water"
type Part = "fan" | "pump" | "damper" | "valve" | "compressor"
type State = "fault" | "alarm" | "enable" | "occupancy" | "run"

/** A word as it is compared: lower case, umlauts and ß written out. */
const plain = (text: string) =>
  text.toLowerCase().replaceAll("ä", "ae").replaceAll("ö", "oe").replaceAll("ü", "ue").replaceAll("ß", "ss")

/**
 * The words of a name: split at anything that is not a letter or a digit, between a lower and an upper case letter
 * (`SupplyAirTemp`) and between letters and digits (`AHU1`).
 */
const tokensOf = (text: string): ReadonlyArray<string> =>
  plain(
    text
      .replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2")
      .replace(/(\p{L})(\d)/gu, "$1 $2")
      .replace(/(\d)(\p{L})/gu, "$1 $2")
  )
    .split(/[^a-z0-9]+/)
    .filter((token) => token !== "")

/**
 * The evidence of one point. German compounds (`Zulufttemperatur`) are found by their stems anywhere in a word;
 * abbreviations (`SAT`, `VL`, `SW`) only as whole words, where a stem would also match inside other words.
 */
const evidenceOf = (input: TagInput) => {
  const text = `${input.name} ${input.description ?? ""}`
  const ordered = tokensOf(text)
  const tokens = new Set(ordered)
  // Two words in a row also as one (`Heat Pump` as `heatpump`, `Hot Water` as `hotwater`), as German writes them.
  const words = [...tokens, ...ordered.slice(1).map((each, index) => `${ordered[index]}${each}`)]
  /** A stem found in a word, or the word itself (`stems` of 4 letters and more, as in `zuluft`). */
  const stem = (...stems: ReadonlyArray<string>) => stems.find((each) => words.some((word) => word.includes(each)))
  /**
   * A stem found in a word that has none of `unless` and is not half of two words that have one (`ventil` but not
   * `ventilation`, `pump` but not the one of `Heat Pump`).
   */
  const stemUnless = (stems: ReadonlyArray<string>, unless: ReadonlyArray<string>) => {
    const has = (word: string) => unless.some((other) => word.includes(other))
    const halves = new Set(
      ordered.flatMap((each, index) => {
        const next = ordered[index + 1]
        return next !== undefined && has(`${each}${next}`) ? [each, next] : []
      })
    )
    const free = [...tokens].filter((word) => !has(word) && !halves.has(word))
    return stems.find((each) => free.some((word) => word.includes(each)))
  }
  const token = (...whole: ReadonlyArray<string>) => whole.find((each) => tokens.has(each))
  /** A whole word that is not followed by a number: `SP` the setpoint, not `SP02` the second tank of a plant key. */
  const unnumbered = (...whole: ReadonlyArray<string>) =>
    whole.find((each) => ordered.some((word, index) => word === each && !/^\d+$/.test(ordered[index + 1] ?? "")))
  return { stem, stemUnless, token, unnumbered }
}

type Evidence = ReturnType<typeof evidenceOf>

/** A unit's quantity: what it measures, or undefined for one that says nothing certain (`%`, `h`). */
const unitQuantity = (unit: string | undefined): Quantity | "percent" | "ppm" | undefined => {
  if (unit === undefined || unit.trim() === "") return undefined
  const name = unit.trim().startsWith("unit:") ? unit.trim().slice(5) : plain(unit.trim()).replace(/\s+/g, "")
  const byName: Readonly<Record<string, Quantity | "percent" | "ppm">> = {
    DEG_C: "temp",
    DEG_F: "temp",
    "°c": "temp",
    degc: "temp",
    "°f": "temp",
    PERCENT_RH: "humidity",
    "%rh": "humidity",
    PPM: "ppm",
    ppm: "ppm",
    PA: "pressure",
    KiloPA: "pressure",
    HectoPA: "pressure",
    BAR: "pressure",
    MilliBAR: "pressure",
    pa: "pressure",
    kpa: "pressure",
    hpa: "pressure",
    bar: "pressure",
    mbar: "pressure",
    W: "power",
    KiloW: "power",
    MegaW: "power",
    w: "power",
    kw: "power",
    mw: "power",
    "W-HR": "energy",
    "KiloW-HR": "energy",
    "MegaW-HR": "energy",
    wh: "energy",
    kwh: "energy",
    mwh: "energy",
    V: "volt",
    v: "volt",
    A: "current",
    MilliA: "current",
    a: "current",
    HZ: "freq",
    hz: "freq",
    "M3-PER-HR": "flow",
    "M3-PER-SEC": "flow",
    "L-PER-SEC": "flow",
    "L-PER-MIN": "flow",
    "L-PER-HR": "flow",
    "m3/h": "flow",
    "m³/h": "flow",
    "l/s": "flow",
    "l/min": "flow",
    "l/h": "flow",
    LUX: "illuminance",
    lx: "illuminance",
    lux: "illuminance",
    "REV-PER-MIN": "speed",
    rpm: "speed",
    PERCENT: "percent",
    "%": "percent"
  }
  return byName[name]
}

/** The quantity a word names, with the word, or undefined. Words that name two (`Strom`) are left to the unit. */
const wordQuantity = (evidence: Evidence): { readonly quantity: Quantity; readonly word: string } | undefined => {
  const found: Array<{ readonly quantity: Quantity; readonly word: string }> = []
  const add = (quantity: Quantity, word: string | undefined) => {
    if (word !== undefined) found.push({ quantity, word })
  }
  add("temp", evidence.stem("temperatur", "temp") ?? evidence.token("sat", "rat", "oat", "mat", "dat", "zat"))
  add("humidity", evidence.stem("feuchte", "humidity") ?? evidence.token("rh", "hum"))
  add("co2", evidence.stem("co2", "kohlendioxid"))
  add("pressure", evidence.stem("druck", "pressure"))
  add("flow", evidence.stem("volumenstrom", "durchfluss", "luftmenge", "flow"))
  add("energy", evidence.stem("energie", "energy", "waermemenge"))
  add("power", evidence.stem("leistung", "power"))
  add("volt", evidence.stem("spannung", "voltage"))
  add("freq", evidence.stem("frequenz", "frequency"))
  add("speed", evidence.stem("drehzahl", "speed"))
  add("illuminance", evidence.stem("helligkeit", "beleuchtungsstaerke", "illuminance") ?? evidence.token("lux"))
  const quantities = new Set(found.map((each) => each.quantity))
  // Two quantities named (a temperature-controlled flow): neither is certain.
  return quantities.size === 1 ? found[0] : undefined
}

const kindWord = (evidence: Evidence): { readonly kind: Kind; readonly word: string } | undefined => {
  const setpoint =
    evidence.stem("sollwert", "setpoint", "setpt") ??
    evidence.unnumbered("sp", "sw") ??
    evidence.token("stpt", "soll", "spt", "set")
  const command =
    evidence.stem("stellsignal", "stellwert", "ansteuerung", "command", "schaltbefehl") ?? evidence.token("cmd", "sb")
  const sensor = evidence.stem("istwert", "messwert", "feedback", "rueckmeldung") ?? evidence.token("ist", "pv", "mw")
  const named = [
    ...(setpoint === undefined ? [] : [{ kind: "setpoint" as const, word: setpoint }]),
    ...(command === undefined ? [] : [{ kind: "command" as const, word: command }]),
    ...(sensor === undefined ? [] : [{ kind: "sensor" as const, word: sensor }])
  ]
  return named.length === 1 ? named[0] : undefined
}

const positionWord = (evidence: Evidence): { readonly position: Position; readonly word: string } | undefined => {
  const named: Array<{ readonly position: Position; readonly word: string }> = []
  const add = (position: Position, word: string | undefined) => {
    if (word !== undefined) named.push({ position, word })
  }
  add("supply", evidence.stem("zuluft", "vorlauf", "supply") ?? evidence.token("sat", "vl", "zul"))
  add("return", evidence.stem("abluft", "ruecklauf", "return") ?? evidence.token("rat", "rl", "abl"))
  add("outside", evidence.stem("aussenluft", "aussentemp", "outside", "outdoor") ?? evidence.token("oat", "aul"))
  add("exhaust", evidence.stem("fortluft", "exhaust") ?? evidence.token("fol"))
  add("mixed", evidence.stem("mischluft", "mixed") ?? evidence.token("mat"))
  add("zone", evidence.stem("raum", "zone", "room") ?? evidence.token("zat"))
  add("discharge", evidence.stem("discharge") ?? evidence.token("dat"))
  add("entering", evidence.stem("eintritt", "entering", "inlet"))
  add("leaving", evidence.stem("austritt", "leaving", "outlet"))
  return new Set(named.map((each) => each.position)).size === 1 ? named[0] : undefined
}

const mediumWord = (evidence: Evidence, position: Position | undefined) => {
  const water =
    evidence.stem("wasser", "water", "vorlauf", "ruecklauf", "heizkreis", "kessel", "boiler", "speicher", "puffer") ??
    evidence.token("vl", "rl", "hw", "chw", "hhw", "hk", "tww", "ww", "dhw", "fbh")
  const air =
    evidence.stem("luft", "air") ?? evidence.token("sat", "rat", "oat", "mat", "dat", "zat", "zul", "abl", "aul", "fol")
  if (water !== undefined && air !== undefined) return undefined
  if (water !== undefined) return { medium: "water" as const, word: water }
  if (air !== undefined) return { medium: "air" as const, word: air }
  // Rooms, outside, mixed and exhaust are air wherever a building names them.
  if (position === "zone" || position === "outside" || position === "mixed" || position === "exhaust") {
    return { medium: "air" as const, word: undefined }
  }
  return undefined
}

const partWord = (evidence: Evidence): { readonly part: Part; readonly word: string } | undefined => {
  const named: Array<{ readonly part: Part; readonly word: string }> = []
  const add = (part: Part, word: string | undefined) => {
    if (word !== undefined) named.push({ part, word })
  }
  add("fan", evidence.stem("ventilator", "luefter", "fan"))
  // A heat pump (Waermepumpe) is a machine of its own, not a pump part; its pumps are named apart (Ladepumpe).
  add("pump", evidence.stemUnless(["pumpe", "pump"], ["waermepumpe", "heatpump"]))
  add("damper", evidence.stem("klappe", "damper"))
  // Ventilator and ventilation are no valves; a mixer (Mischer) is a mixing valve.
  add("valve", evidence.stemUnless(["ventil", "valve", "mischer"], ["ventilat"]))
  add("compressor", evidence.stem("verdichter", "kompressor", "compressor"))
  return new Set(named.map((each) => each.part)).size === 1 ? named[0] : undefined
}

const stateWord = (evidence: Evidence): { readonly state: State; readonly word: string } | undefined => {
  const fault = evidence.stem("stoerung", "stoermeldung", "fault", "fehler")
  if (fault !== undefined) return { state: "fault", word: fault }
  const alarm = evidence.stem("alarm")
  if (alarm !== undefined) return { state: "alarm", word: alarm }
  const enable = evidence.stem("freigabe", "enable")
  if (enable !== undefined) return { state: "enable", word: enable }
  const occupancy = evidence.stem("praesenz", "anwesenheit", "occupancy", "occupied")
  if (occupancy !== undefined) return { state: "occupancy", word: occupancy }
  // Betrieb is running, but not Betriebsart or Betriebsmodus (an operating mode) or Betriebsstunden (a count).
  const run =
    evidence.stemUnless(["betrieb"], ["betriebsart", "betriebsmodus", "betriebswahl", "betriebsstunde"]) ??
    evidence.stem("running", "laeuft") ??
    evidence.token("run", "bm")
  if (run !== undefined) return { state: "run", word: run }
  return undefined
}

/** Whether the point is a bit, and the kind its object type or table settles, when it settles one. */
const typeOf = (
  input: TagInput
): { readonly binary: boolean; readonly kind: Kind | undefined; readonly word?: string } => {
  const objectType = input.objectType?.toLowerCase()
  if (objectType !== undefined) {
    const binary = objectType.startsWith("binary") || objectType.startsWith("multi-state")
    const kind: Kind | undefined = objectType.endsWith("-input")
      ? binary
        ? "status"
        : "sensor"
      : objectType.endsWith("-output")
        ? "command"
        : undefined
    return { binary, kind, word: objectType }
  }
  const table = input.table?.toLowerCase()
  const bit = table === "coil" || table === "discrete" || input.dataType?.toLowerCase() === "bool"
  const kind: Kind | undefined =
    table === "coil" ? "command" : table === "discrete" ? "status" : table === "input" ? "sensor" : undefined
  return table === undefined ? { binary: bit, kind: undefined } : { binary: bit, kind, word: `${table} register` }
}

/** A BACnet object that holds a number (analog, large analog, integer) or a Modbus register read as a number: never a state. */
const analogType = (input: TagInput) =>
  /^(analog|large-analog|integer|positive-integer)-/.test(input.objectType?.toLowerCase() ?? "") ||
  (input.table !== undefined && input.dataType !== undefined && input.dataType.toLowerCase() !== "bool")

const electrical: ReadonlySet<Quantity> = new Set(["power", "energy", "volt", "current", "freq"])

const titled: Readonly<Record<Position, string>> = {
  supply: "Supply",
  return: "Return",
  outside: "Outside",
  exhaust: "Exhaust",
  mixed: "Mixed",
  zone: "Zone",
  discharge: "Discharge",
  entering: "Entering",
  leaving: "Leaving"
}

const brickKindWord: Readonly<Record<Kind, string>> = {
  sensor: "Sensor",
  setpoint: "Setpoint",
  command: "Command",
  status: "Status"
}

const haystackKind: Readonly<Record<Kind, string>> = {
  sensor: "sensor",
  setpoint: "sp",
  command: "cmd",
  status: "sensor"
}

/**
 * The first of `candidates` that Brick has as a point class, as Brick names it now: a deprecated class gives way to
 * its replacement (Brick 1.5.0 has water `Leaving` and `Entering` in place of `Supply` and `Return`).
 */
const firstBrick = (candidates: ReadonlyArray<string | undefined>) => {
  const { brick, brickReplacement } = vocabulary()
  return candidates
    .map((name) => (name === undefined ? undefined : (brickReplacement.get(name) ?? name)))
    .find((name): name is string => name !== undefined && brick.point.has(name))
}

/** Tags Haystack has, in order, each once. */
const knownTags = (tags: ReadonlyArray<string | undefined>) => {
  const known = vocabulary().tags
  return [...new Set(tags.filter((tag): tag is string => tag !== undefined && known.has(tag)))]
}

interface Facts {
  readonly quantity: Quantity | undefined
  readonly kind: Kind | undefined
  readonly position: Position | undefined
  readonly medium: Medium | undefined
  readonly part: Part | undefined
  readonly state: State | undefined
  readonly binary: boolean
  readonly hot: "hot" | "chilled" | undefined
  /** Domestic hot water (Trinkwarmwasser, Warmwasser), not the heating's. */
  readonly domestic: boolean
  /** Water of a heating circuit (Heizkreis, Fussbodenheizung). */
  readonly heating: boolean
  readonly electric: "elec" | "thermal" | undefined
  readonly static: boolean
  readonly differential: boolean
  readonly filter: boolean
}

const brickFor = (facts: Facts): string | undefined => {
  const { quantity, kind, position, medium, part, state, binary } = facts
  if (kind === undefined) return undefined
  const k = brickKindWord[kind]
  const pos = position === undefined ? undefined : titled[position]
  if (binary || state !== undefined) {
    if (state === "fault") return kind === "command" ? undefined : "Fault_Status"
    // An alarm class or tag makes the point an alarm, active when on (docs/configuration.md, "Semantics"); whether
    // it is active when on or off (a normally-closed contact) only a person can say, with the alarm column.
    if (state === "alarm") return undefined
    if (state === "enable") return firstBrick([kind === "command" ? "Enable_Command" : "Enable_Status"])
    if (state === "occupancy") return kind === "command" ? undefined : "Occupancy_Sensor"
    if (part === "fan") return firstBrick([kind === "command" ? "Fan_Command" : "Fan_Status"])
    if (part === "pump") return firstBrick([kind === "command" ? "Pump_Command" : "Pump_Status"])
    // A damper's or a valve's contact (open, closed, a fire damper's end switch) says too little to class.
    if (part === "damper" || part === "valve") return undefined
    if (state === "run") return firstBrick([kind === "command" ? "Start_Stop_Command" : "Run_Status"])
    if (binary) return undefined
  }
  if (quantity === undefined) return undefined
  switch (quantity) {
    case "temp": {
      if (kind === "status" || kind === "command") return undefined
      if (medium === "water") {
        const hot = facts.hot === undefined ? undefined : facts.hot === "hot" ? "Hot" : "Chilled"
        const run = position === "supply" ? "Supply" : position === "return" ? "Return" : undefined
        if (position === "entering" || position === "leaving") {
          const side = position === "entering" ? "Entering" : "Leaving"
          return firstBrick([
            facts.domestic ? `${side}_Domestic_Hot_Water_Temperature_${k}` : undefined,
            hot !== undefined ? `${side}_${hot}_Water_Temperature_${k}` : undefined,
            `${side}_Water_Temperature_${k}`
          ])
        }
        if (facts.domestic) {
          return firstBrick([
            run === "Supply" ? `Domestic_Hot_Water_Supply_Temperature_${k}` : undefined,
            run === undefined ? `Domestic_Hot_Water_Temperature_${k}` : undefined
          ])
        }
        return firstBrick([
          hot !== undefined && run !== undefined ? `${hot}_Water_${run}_Temperature_${k}` : undefined,
          run !== undefined ? `${run}_Water_Temperature_${k}` : undefined,
          hot !== undefined ? `${hot}_Water_Temperature_${k}` : undefined,
          hot === "Hot" && facts.heating ? `Heating_Hot_Water_Temperature_${k}` : undefined,
          `Water_Temperature_${k}`
        ])
      }
      if (medium === "air") {
        return firstBrick([pos === undefined ? undefined : `${pos}_Air_Temperature_${k}`, `Air_Temperature_${k}`])
      }
      return firstBrick([`Temperature_${k}`])
    }
    case "humidity":
      if (kind === "status" || kind === "command") return undefined
      return firstBrick([
        pos === undefined ? undefined : `${pos}_Air_Humidity_${k}`,
        kind === "sensor" ? "Relative_Humidity_Sensor" : undefined,
        `Humidity_${k}`
      ])
    case "co2":
      if (kind === "setpoint") return firstBrick(["CO2_Setpoint"])
      if (kind !== "sensor") return undefined
      return firstBrick([
        position === "zone" ? "Zone_CO2_Level_Sensor" : undefined,
        position === "outside" ? "Outside_Air_CO2_Sensor" : undefined,
        position === "return" ? "Return_Air_CO2_Sensor" : undefined,
        "CO2_Sensor"
      ])
    case "pressure":
      if (kind === "setpoint")
        return firstBrick(["Static_Pressure_Setpoint", "Pressure_Setpoint"].slice(facts.static ? 0 : 1))
      if (kind !== "sensor") return undefined
      if (facts.differential) {
        return firstBrick([
          facts.filter ? "Filter_Differential_Pressure_Sensor" : undefined,
          "Differential_Pressure_Sensor"
        ])
      }
      if (medium === "water") return firstBrick(["Water_Pressure_Sensor"])
      if (facts.static) {
        return firstBrick([
          pos === undefined ? undefined : `${pos}_Air_Static_Pressure_Sensor`,
          "Air_Static_Pressure_Sensor"
        ])
      }
      if (medium === "air") return firstBrick(["Air_Pressure_Sensor"])
      return firstBrick(["Pressure_Sensor"])
    case "flow":
      if (kind === "setpoint") return firstBrick([medium === "air" ? "Air_Flow_Setpoint" : undefined, "Flow_Setpoint"])
      if (kind !== "sensor") return undefined
      if (medium === "water") return firstBrick(["Water_Flow_Sensor"])
      if (medium === "air") {
        return firstBrick([pos === undefined ? undefined : `${pos}_Air_Flow_Sensor`, "Air_Flow_Sensor"])
      }
      return firstBrick(["Flow_Sensor"])
    case "power":
      if (kind !== "sensor") return undefined
      return firstBrick([
        facts.electric === "elec"
          ? "Electric_Power_Sensor"
          : facts.electric === "thermal"
            ? "Thermal_Power_Sensor"
            : undefined,
        "Power_Sensor"
      ])
    case "energy":
      if (kind !== "sensor") return undefined
      return firstBrick([
        facts.electric === "elec"
          ? "Electric_Energy_Sensor"
          : facts.electric === "thermal"
            ? "Thermal_Energy_Usage_Sensor"
            : undefined,
        "Energy_Sensor"
      ])
    case "volt":
      return kind === "sensor" ? firstBrick(["Voltage_Sensor"]) : undefined
    case "current":
      return kind === "sensor" ? firstBrick(["Current_Sensor"]) : undefined
    case "freq":
      return firstBrick([kind === "sensor" ? "Frequency_Sensor" : kind === "command" ? "Frequency_Command" : undefined])
    case "speed":
      if (part === "fan" && kind === "command") return firstBrick(["Fan_Speed_Command"])
      return firstBrick([`Speed_${k}`])
    case "illuminance":
      return firstBrick([kind === "sensor" || kind === "setpoint" ? `Illuminance_${k}` : undefined])
    case "position":
      if (part === "damper") return firstBrick([kind === "status" ? undefined : `Damper_Position_${k}`])
      if (part === "valve") return firstBrick([kind === "status" ? undefined : `Valve_Position_${k}`])
      return undefined
  }
}

const haystackFor = (facts: Facts): ReadonlyArray<string> | undefined => {
  const { quantity, kind, position, medium, part, state } = facts
  const what: ReadonlyArray<string | undefined> =
    state === "fault" || state === "alarm"
      ? []
      : state === "enable"
        ? [part, "enable"]
        : state === "occupancy"
          ? ["occupied"]
          : state === "run"
            ? part === "damper" || part === "valve"
              ? []
              : [part, "run"]
            : facts.binary
              ? part === "fan" || part === "pump" || part === "compressor"
                ? [part, "run"]
                : []
              : quantity === undefined
                ? []
                : [
                    part,
                    quantity === "position" ? undefined : quantity === "temp" ? "temp" : quantity,
                    quantity === "volt" || quantity === "current" ? "elec" : undefined,
                    (quantity === "power" || quantity === "energy") && facts.electric === "elec" ? "elec" : undefined
                  ]
  const quantityTags = what.filter((tag) => tag !== undefined)
  // Air or water, and where in it, only for what is measured in the fluid itself: a boiler's power is no water point.
  const fluid =
    !facts.binary &&
    state === undefined &&
    quantity !== undefined &&
    ["temp", "humidity", "co2", "pressure", "flow"].includes(quantity)
  if (quantityTags.length === 0) return undefined
  // Air: Haystack 4 calls supply air discharge. Water positions (leaving, entering) depend on which equipment the
  // water leaves, which a name rarely says: left out.
  const place =
    fluid && medium === "air"
      ? position === "supply" || position === "discharge"
        ? "discharge"
        : position === "entering" || position === "leaving"
          ? undefined
          : position
      : fluid && medium === "water" && (position === "entering" || position === "leaving")
        ? position
        : undefined
  return knownTags([
    "point",
    kind === undefined ? undefined : haystackKind[kind],
    ...quantityTags,
    fluid ? medium : undefined,
    fluid && medium === "water" ? facts.hot : undefined,
    fluid && medium === "water" && facts.domestic ? "domestic" : undefined,
    place
  ])
}

/**
 * The semantics a point's own words, unit and type say for certain, or undefined when they say too little. Never
 * a guess between two readings: a name that says supply and return, or two quantities, loses that part.
 */
export const suggestSemantics = (input: TagInput): TagSuggestion | undefined => {
  // Without the vocabularies (a broken install) nothing is tagged; check and doctor say why (vocabularyMissing).
  if (vocabularyMissing() !== undefined) return undefined
  const evidence = evidenceOf(input)
  const because: Array<string> = []
  const fromUnit = unitQuantity(input.unit)
  const word = wordQuantity(evidence)
  const part = partWord(evidence)
  const state = stateWord(evidence)
  const type = typeOf(input)
  let quantity: Quantity | undefined
  if (fromUnit === "ppm") {
    // Parts per million are CO2 only where the name says so: VOC and other air quality readings use them too.
    if (word?.quantity !== "co2") return undefined
    quantity = "co2"
    because.push(input.unit ?? "", word.word)
  } else if (fromUnit !== undefined && fromUnit !== "percent") {
    // A unit and a word that name different quantities: one of them is wrong, so neither is used.
    if (word !== undefined && word.quantity !== fromUnit) return undefined
    quantity = fromUnit
    because.push(input.unit ?? "")
    if (word !== undefined) because.push(word.word)
  } else if (fromUnit === "percent") {
    // A percentage is a humidity, a position or a speed only with the word that says which.
    if (word?.quantity === "humidity") quantity = "humidity"
    else if (part?.part === "damper" || part?.part === "valve") quantity = "position"
    else if (word?.quantity === "speed" || part?.part === "fan" || part?.part === "pump") quantity = "speed"
    if (quantity !== undefined) because.push(input.unit ?? "%", word?.word ?? part?.word ?? "")
  } else if (word !== undefined) {
    quantity = word.quantity
    because.push(word.word)
  } else if (part !== undefined && (part.part === "damper" || part.part === "valve") && !type.binary) {
    quantity = "position"
  }
  if (part !== undefined && !because.includes(part.word)) because.push(part.word)
  // A bit, or a state word with no quantity (a frost thermostat's alarm contact): a state, not a quantity.
  // Operating hours and switching counts (Betriebsstunden) are numbers about a state, not the state.
  // Not Zaehler or Kilowattstunden: a heat or electricity meter's reading is a quantity.
  const counted =
    evidence.stem("betriebsstunde", "schaltspiel", "schaltzyklen", "laufzeit", "runtime", "starts", "anzahl") !==
      undefined ||
    evidence.token("stunden", "std", "hours") !== undefined ||
    ["h", "hr", "std", "HR", "unit:HR", "min", "unit:MIN", "s", "sec", "unit:SEC"].includes((input.unit ?? "").trim())
  if (counted && !type.binary) return undefined
  // A multi-state object is a mode or a stage with several values: no class says which.
  if (input.objectType?.toLowerCase().startsWith("multi-state") === true) return undefined
  // A temperature difference (Spreizung, Abweichung) is no temperature.
  if (
    quantity === "temp" &&
    (evidence.stem("spreizung", "abweichung", "differenz", "delta", "difference") !== undefined ||
      (input.unit ?? "").trim() === "K" ||
      (input.unit ?? "").trim() === "unit:K")
  ) {
    return undefined
  }
  const binary =
    type.binary ||
    (quantity === undefined && state !== undefined && (input.unit ?? "").trim() === "" && !analogType(input))
  // A state word on a number (Betriebsdruck, Fehlerstrom, Freigabetemperatur, a fault code): two readings, neither
  // certain.
  if (state !== undefined && !binary) return undefined
  if (state !== undefined) because.push(state.word)
  // The kind: a word that names it, else what the object type or table settles, else a meter's reading.
  const named = kindWord(evidence)
  let kind: Kind | undefined
  if (named !== undefined) {
    kind = named.kind === "sensor" && binary ? "status" : named.kind
    because.push(named.word)
  } else if (type.kind !== undefined) {
    kind = type.kind
    if (type.word !== undefined) because.push(type.word)
  } else if (quantity !== undefined && electrical.has(quantity)) {
    kind = "sensor"
  }
  const position = positionWord(evidence)
  const medium = mediumWord(evidence, position?.position)
  if (position !== undefined && !because.includes(position.word)) because.push(position.word)
  if (medium?.word !== undefined && !because.includes(medium.word)) because.push(medium.word)
  const domesticWord =
    evidence.stem("warmwasser", "trinkwasser", "brauchwasser", "domestic") ?? evidence.token("tww", "ww", "dhw")
  const heatingWord =
    evidence.stemUnless(["heiz", "heating"], ["heizleistung", "heizstab"]) ?? evidence.token("hk", "hhw", "fbh")
  const hotWord = domesticWord ?? heatingWord ?? evidence.stem("hotwater") ?? evidence.token("hw")
  const coldWord = evidence.stem("kaelte", "kalt", "chilled", "cooling") ?? evidence.token("chw", "kw")
  const elecWord =
    evidence.stemUnless(
      ["elektr", "electric", "wirk", "strom", "leistungsaufnahme"],
      ["volumenstrom", "massenstrom", "luftstrom", "waermestrom"]
    ) ?? evidence.token("elec", "netz")
  // Not waerme alone: a Waermepumpe (heat pump) draws electric power.
  const thermalWord =
    evidence.stem(
      "waermemenge",
      "waermezaehler",
      "waermeleistung",
      "heizleistung",
      "kaelteleistung",
      "kaeltemenge",
      "thermal"
    ) ?? evidence.token("wmz")
  const electric =
    elecWord !== undefined && thermalWord === undefined
      ? "elec"
      : thermalWord !== undefined && elecWord === undefined
        ? "thermal"
        : undefined
  if (quantity === "power" || quantity === "energy") {
    const which = electric === "elec" ? elecWord : electric === "thermal" ? thermalWord : undefined
    if (which !== undefined) because.push(which)
  }
  const facts: Facts = {
    quantity: binary ? undefined : quantity,
    kind,
    position: position?.position,
    medium: medium?.medium,
    part: part?.part,
    state: state?.state,
    binary,
    hot:
      medium?.medium === "water"
        ? hotWord !== undefined && coldWord === undefined
          ? "hot"
          : coldWord !== undefined && hotWord === undefined
            ? "chilled"
            : undefined
        : undefined,
    // Domestic and heating water at once (a heat exchanger between them): neither.
    domestic: medium?.medium === "water" && domesticWord !== undefined && heatingWord === undefined,
    heating: medium?.medium === "water" && heatingWord !== undefined && domesticWord === undefined,
    electric,
    // A duct's pressure is its static pressure.
    static: evidence.stem("statisch", "static", "kanaldruck", "duct") !== undefined,
    filter: evidence.stem("filter") !== undefined,
    differential: evidence.stem("differenz", "differential", "diff") !== undefined || evidence.token("dp") !== undefined
  }
  const brick = brickFor(facts)
  const haystack = haystackFor(facts)
  if (brick === undefined && haystack === undefined) return undefined
  return {
    ...(brick === undefined ? {} : { brick }),
    ...(haystack === undefined ? {} : { haystack }),
    because: [...new Set(because.filter((each) => each !== ""))]
  }
}

/** A point as the config, a points list or discovery have it, with what the rules read. */
export interface TaggablePoint extends TagInput {
  readonly id: string
  readonly semantics?: { readonly brick?: string; readonly haystack?: ReadonlyArray<string> } | undefined
}

/** One point that got semantics, and why. */
export interface TaggedPoint {
  readonly device: string
  readonly point: string
  readonly brick?: string
  readonly haystack?: ReadonlyArray<string>
  readonly because: ReadonlyArray<string>
}

export interface Tagging<D> {
  readonly devices: ReadonlyArray<D>
  readonly tagged: ReadonlyArray<TaggedPoint>
  /** Points that had no semantics and still have none: their words say too little. */
  readonly untagged: ReadonlyArray<{ readonly device: string; readonly point: string }>
  /** A device's equipment that got semantics from its name (`Warmwasserspeicher`: a hot water storage tank). */
  readonly equipment: ReadonlyArray<TaggedEquipment>
}

/** One piece of equipment that got semantics, and why. */
export interface TaggedEquipment {
  readonly device: string
  readonly equip: string
  readonly brick?: string
  readonly haystack?: ReadonlyArray<string>
  readonly because: ReadonlyArray<string>
}

/** A piece of equipment as a device lists it. */
export interface TaggableEquipment {
  readonly id: string
  readonly name: string
  readonly semantics?: { readonly brick?: string; readonly haystack?: ReadonlyArray<string> } | undefined
}

/** An equipment's semantics, only the class and tags the vocabularies have, and the word they came from. */
const known = (brick: string | undefined, haystack: ReadonlyArray<string>, word: string): TagSuggestion => {
  const { brick: classes } = vocabulary()
  const tags = knownTags(haystack)
  const brickClass = brick !== undefined && classes.equipment.has(brick) ? brick : undefined
  return {
    ...(brickClass === undefined ? {} : { brick: brickClass }),
    ...(tags.length === 0 ? {} : { haystack: tags }),
    because: [word]
  }
}

/**
 * The semantics an equipment's name says for certain: a heat pump, a tank (a heating buffer or a hot water tank),
 * floor heating, a pump, a boiler. Anything else (a plant room, a heating circuit) gets none.
 */
export const suggestEquipmentSemantics = (name: string): TagSuggestion | undefined => {
  if (vocabularyMissing() !== undefined) return undefined
  const evidence = evidenceOf({ name })
  // Brick 1.5.0 has no plain heat pump class, only kinds of one; Haystack has heatPump.
  const heatPump = evidence.stem("waermepumpe", "heatpump") ?? evidence.token("wp")
  if (heatPump !== undefined) return known(undefined, ["heatPump", "equip"], heatPump)
  const tank = evidence.stem("speicher", "tank", "puffer", "buffer")
  if (tank !== undefined) {
    const domestic =
      evidence.stem("warmwasser", "trinkwasser", "brauchwasser", "domestic", "hotwater") ??
      evidence.token("tww", "ww", "dhw")
    const buffer = evidence.stem("puffer", "buffer")
    if (domestic !== undefined && buffer === undefined)
      return known("Hot_Water_Storage_Tank", ["tank", "equip"], domestic)
    if (buffer !== undefined && domestic === undefined) {
      return known("Thermal_Energy_Storage_Tank", ["tank", "equip"], buffer)
    }
    return known("Storage_Tank", ["tank", "equip"], tank)
  }
  const floor =
    evidence.stem("fussbodenheizung", "flaechenheizung", "radiantfloor", "floorheating") ?? evidence.token("fbh")
  if (floor !== undefined) return known("Radiant_Panel", ["radiantFloor", "radiantEquip", "equip"], floor)
  const boiler = evidence.stem("kessel", "boiler")
  if (boiler !== undefined) return known("Boiler", ["boiler", "equip"], boiler)
  const pump = evidence.stemUnless(["pumpe", "pump"], ["waermepumpe", "heatpump"])
  if (pump !== undefined) return known("Pump", ["pump", "equip"], pump)
  return undefined
}

/**
 * `devices` with semantics for every point that has none and whose words say enough (`suggestSemantics`). A point
 * that has a class or tags already keeps them as they are, with nothing added: what a person wrote wins.
 */
export const tagDevices = <
  D extends {
    readonly id: string
    readonly points: ReadonlyArray<TaggablePoint>
    readonly equipment?: ReadonlyArray<TaggableEquipment> | undefined
  }
>(
  devices: ReadonlyArray<D>
): Tagging<D> => {
  const tagged: Array<TaggedPoint> = []
  const untagged: Array<{ readonly device: string; readonly point: string }> = []
  const equipment: Array<TaggedEquipment> = []
  const result = devices.map((device) => ({
    ...device,
    ...(device.equipment === undefined
      ? {}
      : {
          equipment: device.equipment.map((piece) => {
            if (piece.semantics !== undefined) return piece
            const suggestion = suggestEquipmentSemantics(piece.name)
            if (suggestion === undefined) return piece
            const { because, ...semantics } = suggestion
            equipment.push({ device: device.id, equip: piece.id, ...semantics, because })
            return { ...piece, semantics }
          })
        }),
    points: device.points.map((point) => {
      if (point.semantics !== undefined) return point
      const suggestion = suggestSemantics(point)
      if (suggestion === undefined) {
        untagged.push({ device: device.id, point: point.id })
        return point
      }
      const { because, ...semantics } = suggestion
      tagged.push({ device: device.id, point: point.id, ...semantics, because })
      return { ...point, semantics }
    })
  }))
  return { devices: result, tagged, untagged, equipment }
}

/** A tagging in one line: `Tagged 42 of 50 points from their names, units and object types; 8 say too little`. */
export const describeTagging = (
  tagging: Pick<Tagging<unknown>, "tagged" | "untagged"> & { readonly equipment?: ReadonlyArray<TaggedEquipment> }
) => {
  const total = tagging.tagged.length + tagging.untagged.length
  if (total === 0) return undefined
  if (tagging.tagged.length === 0) {
    return `Brick and Haystack: ${total === 1 ? "1 point without them says" : `${total} points without them say`} too little to tag`
  }
  const rest = tagging.untagged.length === 0 ? "" : `; ${tagging.untagged.length} say too little and stay untagged`
  const pieces = tagging.equipment?.length ?? 0
  const equipment = pieces === 0 ? "" : `, and ${pieces} piece${pieces === 1 ? "" : "s"} of equipment from their names`
  return `Brick and Haystack: tagged ${tagging.tagged.length} of ${total} untagged points from their names, units and object types${rest}${equipment}`
}
