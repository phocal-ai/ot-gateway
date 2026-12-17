/**
 * The Settings tab's words for the running config (`/api/config`): a title per section, a label per setting and
 * values as people read them ("5 s", "yes", "10,000 messages"). A setting this file does not know yet still shows,
 * under its key in words, so a new config field is never hidden.
 */
import type { ConfigEntry } from "@ot-gateway/api"

type Json = ConfigEntry["value"]

const sectionTitles: Readonly<Record<string, string>> = {
  gateway: "Gateway",
  mqtt: "Broker",
  buffer: "Buffer",
  history: "History",
  status: "Status page",
  bacnet: "BACnet"
}

export const sectionTitle = (key: string) => sectionTitles[key] ?? words(key)

const labels: Readonly<Record<string, string>> = {
  site: "Site",
  building: "Building",
  topicPrefix: "Topic prefix",
  id: "Gateway id",
  healthIntervalMs: "Health message every",
  url: "Broker",
  clientId: "Client id",
  username: "User name",
  passwordEnv: "Password from variable",
  version: "MQTT version",
  tls: "TLS certificates",
  path: "File",
  maxRows: "Holds up to",
  retentionDays: "Keeps",
  bindAddress: "Listens on",
  port: "Port",
  webRoot: "Web files",
  broadcastAddress: "Broadcasts to",
  bbmdAddress: "BBMD",
  foreignDevice: "Registers with the BBMD",
  foreignDeviceTtlSeconds: "Registration kept for",
  network: "BACnet network behind the router",
  mac: "MAC address on that network",
  requestTimeoutMs: "Reply timeout",
  retries: "Retries",
  covLifetimeSeconds: "Subscriptions renewed every",
  host: "Address",
  unitId: "Unit id",
  pollIntervalMs: "Read every",
  cycleTimeoutMs: "Give up a read after",
  // A device's own mode: what a point without one of its own goes out with (the Points tab says each point's).
  publish: "Publishes by default",
  requestGapMs: "Pause between requests",
  maxRegistersPerRead: "Registers per request",
  maxBitsPerRead: "Bits per request",
  deviceInstance: "Device instance",
  address: "Address",
  cov: "Change notifications (COV)"
}

/** "healthIntervalMs" → "Health interval ms": a key no label exists for, readable. */
const words = (key: string) => {
  const spaced = key.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase()
  return spaced.charAt(0).toUpperCase() + spaced.slice(1)
}

export const settingLabel = (key: string) => labels[key] ?? words(key)

/** 500 ms, 5 s, 2 min, 1.5 h. */
export const duration = (ms: number) => {
  if (ms < 1000) return `${ms} ms`
  const seconds = ms / 1000
  if (seconds < 60) return `${Number(seconds.toFixed(1))} s`
  if (seconds < 3600) return `${Number((seconds / 60).toFixed(1))} min`
  return `${Number((seconds / 3600).toFixed(1))} h`
}

/** Numbers that are names, not amounts: no thousands separator. */
const identifiers = new Set(["port", "unitId", "deviceInstance"])

const isObject = (value: Json): value is { readonly [key: string]: Json } =>
  typeof value === "object" && value !== null && !Array.isArray(value)

export const formatSetting = (key: string, value: Json): string => {
  if (value === null) return "–"
  if (typeof value === "boolean") return value ? "yes" : "no"
  if (typeof value === "number") {
    if (key.endsWith("Ms")) return duration(value)
    if (key.endsWith("Seconds")) return duration(value * 1000)
    if (key === "retentionDays") return `${value} ${value === 1 ? "day" : "days"} per minute`
    if (key === "maxRows") return `${value.toLocaleString("en-US")} messages`
    if (identifiers.has(key)) return String(value)
    return value.toLocaleString("en-US")
  }
  if (typeof value === "string")
    return key === "version" && value === "auto" ? "5, or 3.1.1 if the broker needs it" : value
  if (Array.isArray(value)) return value.map((item) => formatSetting(key, item)).join(", ")
  if (isObject(value)) {
    return Object.entries(value)
      .map(([inner, item]) => `${words(inner).toLowerCase()} ${formatSetting(inner, item)}`)
      .join(" · ")
  }
  return String(value)
}

/** Where a device is reached, from its settings: "10.0.1.1:502 · unit 1", "device 1234 at 10.0.0.9:47808". */
export const deviceAddress = (protocol: string, entries: ReadonlyArray<ConfigEntry>) => {
  const get = (key: string) => {
    const value = entries.find((entry) => entry.key === key)?.value
    return typeof value === "string" || typeof value === "number" ? String(value) : undefined
  }
  if (protocol === "modbus-tcp") return `${get("host") ?? "?"}:${get("port") ?? "502"} · unit ${get("unitId") ?? "?"}`
  if (protocol === "bacnet-ip") {
    const address = get("address")
    // Behind a BACnet router the address is the router's: the network and MAC there say which device it is.
    const routed = get("network") === undefined ? "" : ` (network ${get("network")}, mac ${get("mac") ?? "?"})`
    return `device ${get("deviceInstance") ?? "?"}${address === undefined ? ", found by broadcast" : ` at ${address}${routed}`}`
  }
  if (protocol === "bacnet-sc") {
    const vmac = get("vmac")
    return `device ${get("deviceInstance") ?? "?"} on the BACnet/SC hub${vmac === undefined ? "" : ` at ${vmac}`}`
  }
  if (protocol === "simulator") return "on this gateway"
  return ""
}

/** A device's settings shown in their own columns, and so left out of its other settings. */
export const deviceColumns = new Set(["host", "port", "unitId", "deviceInstance", "address", "pollIntervalMs"])

/**
 * Protocol tuning: how requests are paced, sized and retried. Their defaults suit nearly every device, so the page
 * shows them under "Advanced" instead of next to the settings people set up a site with.
 */
const tuningKeys = new Set([
  "requestGapMs",
  "maxRegistersPerRead",
  "maxBitsPerRead",
  "cycleTimeoutMs",
  "requestTimeoutMs",
  "retries",
  "covLifetimeSeconds"
])

export const isTuning = (key: string) => tuningKeys.has(key)

/** Settings in two groups: the ones to show, and the protocol tuning to show under "Advanced". */
export const splitTuning = <A extends { readonly key: string }>(entries: ReadonlyArray<A>) => ({
  main: entries.filter((entry) => !isTuning(entry.key)),
  advanced: entries.filter((entry) => isTuning(entry.key))
})

/** Settings whose value is a file or folder: shown by its last part, the whole path on request. */
export const isPathSetting = (key: string) => key === "path" || key === "webRoot"

/** The file's (or folder's) name without the folders it is in. */
export const fileName = (path: string) => path.split(/[/\\]/).findLast((part) => part !== "") ?? path
