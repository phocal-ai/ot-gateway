/**
 * Editing the gateway, broker, BACnet/IP, buffer and history settings on the Settings tab, as pure functions over the config file's text: the
 * fields the page edits, their values read from the file, the file with new values written in (everything else, the
 * devices among it, as it was), and the gateway's check issues put next to the field they are about.
 */
import { type ConfigChange, type ConfigIssue, MAX_BROKER_PASSWORD_LENGTH } from "@ot-gateway/api"

/** A clock time to the minute, 13:27, for a saved message. */
export const hourMinute = (at: number) =>
  new Date(at).toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" })

/**
 * What a save that went through says: what changed (the gateway's summary names what waits for a restart), and at
 * what time when `at` (13:27) is given.
 */
export const savedMessage = (applied: ConfigChange, at?: string) =>
  applied.changes.length === 0
    ? "Saved. Nothing changed, so nothing had to be applied."
    : `Saved and applied${at === undefined ? "" : ` at ${at}`}: ${applied.summary}.`

/** A setting the page edits: where it is in the file, and how it is typed in. */
export interface EditField {
  readonly key: string
  readonly path: readonly [string] | readonly [string, string]
  readonly label: string
  /** `switch`: on or off; on writes `true`, off removes the key, so the gateway's default (off) applies. */
  readonly kind: "text" | "number" | "choice" | "switch"
  /** Left empty, the key is removed from the file and the gateway's default applies. */
  readonly optional: boolean
  readonly placeholder?: string
  readonly hint?: string
  readonly choices?: ReadonlyArray<{ readonly value: string; readonly label: string }>
  /** A number field typed in a larger unit than the file keeps: the file's value is the typed one times this. */
  readonly scale?: number
}

export type EditCard = "gateway" | "mqtt" | "bacnet" | "buffer" | "history"

export const isEditCard = (key: string | null | undefined): key is EditCard =>
  key === "gateway" || key === "mqtt" || key === "bacnet" || key === "buffer" || key === "history"

/**
 * The blocks a config can leave out, which turns what they do off: the form turns one on (with the file
 * `ot-gateway init` gives it, to change) and off again, by taking the block out of the file.
 */
export type OptionalCard = "buffer" | "history"

export const isOptionalCard = (card: string | null | undefined): card is OptionalCard =>
  card === "buffer" || card === "history"

/** What an optional block gets when it is turned on, as `ot-gateway init` writes it. */
const turnedOn: Readonly<Record<OptionalCard, EditValues>> = {
  buffer: { path: "./ot-gateway-buffer.sqlite" },
  history: { path: "./ot-gateway-history.sqlite" }
}

/** What turning a block off means, for the confirmation. */
export const turnOffQuestion: Readonly<Record<OptionalCard, string>> = {
  buffer:
    "Turn the buffer off? Values read while the broker is away are then lost. Its file stays on disk, with what waits in it.",
  history:
    "Turn the history off? The point panel then shows no history, from the gateway's next restart on. Its file stays on disk."
}

export const editFields: Readonly<Record<EditCard, ReadonlyArray<EditField>>> = {
  gateway: [
    {
      key: "site",
      path: ["site"],
      label: "Site",
      kind: "text",
      optional: false,
      hint: "Lower-case letters, digits and dashes; {site} in the topic prefix."
    },
    { key: "building", path: ["building"], label: "Building", kind: "text", optional: false },
    {
      key: "topicPrefix",
      path: ["topicPrefix"],
      label: "Topic prefix",
      kind: "text",
      optional: true,
      placeholder: "v1/{site}/{building}",
      hint: "What every topic starts with; may use {site} and {building}. Changing it moves every topic, so subscribers must follow."
    },
    {
      key: "id",
      path: ["id"],
      label: "Gateway id",
      kind: "text",
      optional: true,
      placeholder: "main",
      hint: "Names this gateway in its health topic, when a building has more than one."
    },
    {
      key: "healthIntervalMs",
      path: ["healthIntervalMs"],
      label: "Health message every (s)",
      kind: "number",
      optional: true,
      placeholder: "60",
      hint: "From 1 to 3600 seconds; the gateway's check names the same range in milliseconds.",
      // In seconds, as a device's interval is typed in; the file keeps milliseconds.
      scale: 1000
    }
  ],
  mqtt: [
    {
      key: "url",
      path: ["mqtt", "url"],
      label: "Broker",
      kind: "text",
      optional: false,
      placeholder: "mqtt://192.168.1.10:1883",
      hint: "mqtts:// for TLS. No user or password here."
    },
    { key: "username", path: ["mqtt", "username"], label: "User name", kind: "text", optional: true },
    { key: "clientId", path: ["mqtt", "clientId"], label: "Client id", kind: "text", optional: true },
    {
      key: "version",
      path: ["mqtt", "version"],
      label: "MQTT version",
      kind: "choice",
      optional: true,
      choices: [
        { value: "auto", label: "5, or 3.1.1 if the broker needs it" },
        { value: "5", label: "5" },
        { value: "3.1.1", label: "3.1.1" }
      ]
    }
  ],
  // Every BACnet/IP setting has a default: an empty field leaves it to the gateway.
  bacnet: [
    {
      key: "port",
      path: ["bacnet", "port"],
      label: "Port",
      kind: "number",
      optional: true,
      placeholder: "47808",
      hint: "This gateway's UDP port. Devices answer a search on 47808; on another port, find a device by its address."
    },
    {
      key: "broadcastAddress",
      path: ["bacnet", "broadcastAddress"],
      label: "Broadcast address",
      kind: "text",
      optional: true,
      placeholder: "255.255.255.255",
      hint: "Where a search for devices goes: this subnet's broadcast address, e.g. 192.168.1.255."
    },
    {
      key: "bbmdAddress",
      path: ["bacnet", "bbmdAddress"],
      label: "BBMD",
      kind: "text",
      optional: true,
      placeholder: "none",
      hint: "The BBMD on this subnet that forwards devices on other subnets. With the registration below: the one on the devices' subnet. Leave empty without one."
    },
    {
      key: "foreignDevice",
      path: ["bacnet", "foreignDevice"],
      label: "Register with the BBMD as a foreign device",
      kind: "switch",
      optional: true,
      hint: "For a gateway on a subnet without a BBMD of its own (an isolated VLAN, a VPN): the BBMD above, on the devices' subnet, then passes the gateway's search on to them. It must accept foreign devices; ot-gateway doctor and the log say when it refuses."
    },
    {
      key: "foreignDeviceTtlSeconds",
      path: ["bacnet", "foreignDeviceTtlSeconds"],
      label: "Registration kept for (s)",
      kind: "number",
      optional: true,
      placeholder: "300",
      hint: "How long the BBMD keeps the registration, 30 to 65535 seconds; the gateway registers again at half of it."
    },
    {
      key: "bindAddress",
      path: ["bacnet", "bindAddress"],
      label: "Listens on",
      kind: "text",
      optional: true,
      placeholder: "0.0.0.0",
      hint: "Leave at 0.0.0.0 (every network): bound to one address, the gateway hears no broadcast answers."
    },
    {
      key: "requestTimeoutMs",
      path: ["bacnet", "requestTimeoutMs"],
      label: "Reply timeout (ms)",
      kind: "number",
      optional: true,
      placeholder: "3000",
      hint: "How long to wait for a device's answer before asking again."
    },
    {
      key: "retries",
      path: ["bacnet", "retries"],
      label: "Retries",
      kind: "number",
      optional: true,
      placeholder: "2",
      hint: "How often to ask again when a device does not answer."
    },
    {
      key: "covLifetimeSeconds",
      path: ["bacnet", "covLifetimeSeconds"],
      label: "Change subscriptions last (s)",
      kind: "number",
      optional: true,
      placeholder: "300",
      hint: "How long a device sends changes before the gateway renews; it renews at half of this."
    }
  ],
  buffer: [
    {
      key: "path",
      path: ["buffer", "path"],
      label: "File",
      kind: "text",
      optional: false,
      placeholder: "./ot-gateway-buffer.sqlite",
      hint: "The SQLite file. A path that does not start with / is in the gateway's data folder: the config file's folder, or /var/lib/ot-gateway under Docker. Messages waiting in another file stay there."
    },
    {
      key: "maxRows",
      path: ["buffer", "maxRows"],
      label: "Holds up to (messages)",
      kind: "number",
      optional: true,
      placeholder: "1000000",
      hint: "Beyond this, the oldest are dropped and counted."
    }
  ],
  history: [
    {
      key: "path",
      path: ["history", "path"],
      label: "File",
      kind: "text",
      optional: false,
      placeholder: "./ot-gateway-history.sqlite",
      hint: "The SQLite file, apart from the buffer's. A path that does not start with / is in the gateway's data folder: the config file's folder, or /var/lib/ot-gateway under Docker."
    },
    {
      key: "retentionDays",
      path: ["history", "retentionDays"],
      label: "Keeps per-minute values for (days)",
      kind: "number",
      optional: true,
      placeholder: "7",
      hint: "From 1 to 30 days. Every single read is kept for the last day."
    }
  ]
}

/** What the form holds: one string per field key, "" for a key the file leaves out. */
export type EditValues = Readonly<Record<string, string>>

type JsonObject = { [key: string]: unknown }

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** The file as an object, or undefined when it is not a JSON object (a hand edit broke it). */
export const parseConfigText = (text: string): JsonObject | undefined => {
  try {
    const parsed: unknown = JSON.parse(text)
    return isObject(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

const valueAt = (config: JsonObject, path: EditField["path"]): unknown => {
  const [first, second] = path
  if (second === undefined) return config[first]
  const section = config[first]
  return isObject(section) ? section[second] : undefined
}

/** Whether the file leaves `card`'s block out: the buffer or the history is off. */
export const isOff = (text: string, card: EditCard) => {
  const config = parseConfigText(text)
  return config !== undefined && isOptionalCard(card) && config[card] === undefined
}

/** The file without `card`'s block: the buffer or the history turned off, everything else as it was. */
export const withoutBlock = (text: string, card: OptionalCard): string | undefined => {
  const config = parseConfigText(text)
  if (config === undefined) return undefined
  delete config[card]
  return `${JSON.stringify(config, null, 2)}\n`
}

/**
 * The fields of `card` as the file has them, or undefined when the file is not a JSON object. A block that is off
 * starts with what turning it on writes.
 */
export const valuesFrom = (text: string, card: EditCard): EditValues | undefined => {
  const config = parseConfigText(text)
  if (config === undefined) return undefined
  if (isOptionalCard(card) && config[card] === undefined) {
    return Object.fromEntries(editFields[card].map((field) => [field.key, turnedOn[card][field.key] ?? ""]))
  }
  return Object.fromEntries(
    editFields[card].map((field) => {
      const value = valueAt(config, field.path)
      const shown = typeof value === "number" && field.scale !== undefined ? value / field.scale : value
      if (field.kind === "switch") return [field.key, shown === true ? SWITCH_ON : ""]
      return [field.key, typeof shown === "string" || typeof shown === "number" ? String(shown) : ""]
    })
  )
}

/** A switch's value in the form when it is on; off is the empty value, which removes the key. */
export const SWITCH_ON = "true"

/** A typed-in value as the file keeps it: a number field's digits as a number, anything else as written. */
const fileValue = (field: EditField, typed: string): unknown => {
  const trimmed = typed.trim()
  if (field.kind === "switch") return trimmed === SWITCH_ON
  if (field.kind !== "number") return trimmed
  const number = Number(trimmed)
  // Not a number: written as typed, so the gateway's check names the field.
  return trimmed !== "" && Number.isFinite(number) ? Math.round(number * (field.scale ?? 1) * 1000) / 1000 : trimmed
}

/**
 * The file with `values` written into `card`'s fields: an empty optional field removed (and a section with nothing
 * left in it), the order of the keys and
 * every other setting as they were. Formatted as `ot-gateway init` writes it (two spaces, a final newline).
 */
export const withValues = (text: string, card: EditCard, values: EditValues): string | undefined => {
  const config = parseConfigText(text)
  if (config === undefined) return undefined
  for (const field of editFields[card]) {
    const typed = values[field.key] ?? ""
    const [first, second] = field.path
    const remove = typed.trim() === "" && field.optional
    if (second === undefined) {
      if (remove) delete config[first]
      else config[first] = fileValue(field, typed)
      continue
    }
    const existing = config[first]
    const section: JsonObject = isObject(existing) ? existing : {}
    // A switch that is off leaves a value that is no boolean ("true", 1 by hand) in place, so the check names it.
    const kept = field.kind === "switch" && remove && second in section && typeof section[second] !== "boolean"
    if (kept) continue
    if (remove) delete section[second]
    else section[second] = fileValue(field, typed)
    // A section left empty (every BACnet/IP setting at its default) goes, as the file had it before.
    if (Object.keys(section).length === 0) delete config[first]
    else config[first] = section
  }
  return `${JSON.stringify(config, null, 2)}\n`
}

/** Whether the form differs from the file. A block that is off differs as it is: saving the form turns it on. */
export const isChanged = (text: string, card: EditCard, values: EditValues) => {
  const before = valuesFrom(text, card)
  return (
    before !== undefined &&
    (isOff(text, card) ||
      editFields[card].some((field) => (before[field.key] ?? "").trim() !== (values[field.key] ?? "").trim()))
  )
}

/**
 * What an undo that went through says: what going back changed, and that a second undo brings it back (the config
 * it replaced is the backup now).
 */
export const undoneMessage = (applied: ConfigChange, at?: string) =>
  applied.changes.length === 0
    ? "Went back to the config from before the last change. Nothing had to be applied."
    : `Went back to the config from before the last change${at === undefined ? "" : ` at ${at}`}: ${applied.summary}. Undo again brings the change back.`

/**
 * The check's issues by the field of `card` they are about (`["mqtt", "url"]` → `url`), and the rest: issues
 * elsewhere in the file (a device, a hand edit) that the form cannot fix but the save would still be refused for.
 */
export const issuesByField = (issues: ReadonlyArray<ConfigIssue>, card: EditCard) => {
  const byField: Record<string, Array<string>> = {}
  const elsewhere: Array<string> = []
  for (const issue of issues) {
    const field = editFields[card].find((candidate) =>
      candidate.path.every((segment, index) => issue.path[index] === segment)
    )
    if (field === undefined) {
      const where = issue.path.join(".")
      elsewhere.push(where === "" ? issue.message : `${where}: ${issue.message}`)
    } else (byField[field.key] ??= []).push(issue.message)
  }
  return { byField, elsewhere }
}

/** The variable the page names for a broker password when the file names none, as `ot-gateway init` does. */
export const DEFAULT_PASSWORD_VARIABLE = "MQTT_PASSWORD"

/**
 * The file with a variable for the broker password named, for a save that carries one: the file's own when it has
 * one, `MQTT_PASSWORD` otherwise. Everything else as it was.
 */
export const withPasswordVariable = (text: string): string | undefined => {
  const config = parseConfigText(text)
  if (config === undefined) return undefined
  const existing = config["mqtt"]
  const mqtt: JsonObject = isObject(existing) ? existing : {}
  if (typeof mqtt["passwordEnv"] === "string" && mqtt["passwordEnv"] !== "") return text
  mqtt["passwordEnv"] = DEFAULT_PASSWORD_VARIABLE
  config["mqtt"] = mqtt
  return `${JSON.stringify(config, null, 2)}\n`
}

/**
 * Why a typed broker password cannot be kept, before it is sent: the gateway's env file has no spelling for a
 * single quote or a line break that every reader of it agrees on. Undefined when it can.
 */
export const passwordProblem = (password: string): string | undefined =>
  /['\r\n]/.test(password)
    ? "A password with a single quote or a line break cannot be kept in ot-gateway.env. Use one without, or write its line into the file by hand."
    : password.length > MAX_BROKER_PASSWORD_LENGTH
      ? `Longer than ${MAX_BROKER_PASSWORD_LENGTH} characters.`
      : undefined

/** The issues about the typed password itself (`["mqtt", "password"]`, not a key of the file), and the rest. */
export const splitPasswordIssues = (issues: ReadonlyArray<ConfigIssue>) => ({
  password: issues.filter(isPasswordIssue).map((issue) => issue.message),
  rest: issues.filter((issue) => !isPasswordIssue(issue))
})

const isPasswordIssue = (issue: ConfigIssue) => issue.path[0] === "mqtt" && issue.path[1] === "password"

/**
 * Whether a password typed into this page travels to the gateway unencrypted over a network: plain HTTP to a host
 * that is not this machine. Through an SSH tunnel or on the gateway itself (localhost) it does not.
 */
export const passwordTravelsInClear = (location: { readonly protocol: string; readonly hostname: string }) =>
  location.protocol === "http:" &&
  !(
    location.hostname === "localhost" ||
    location.hostname === "[::1]" ||
    location.hostname === "::1" ||
    location.hostname.startsWith("127.")
  )

/**
 * The file without a variable for the broker password, for a form whose user name was cleared: a login that is
 * gone needs no password, and a variable left named would keep the gateway from connecting while it is not set.
 */
export const withoutPasswordVariable = (text: string): string | undefined => {
  const config = parseConfigText(text)
  if (config === undefined) return undefined
  const mqtt = config["mqtt"]
  if (!isObject(mqtt) || !("passwordEnv" in mqtt)) return text
  delete mqtt["passwordEnv"]
  return `${JSON.stringify(config, null, 2)}\n`
}
