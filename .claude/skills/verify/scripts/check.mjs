#!/usr/bin/env node
// The checks of the old verify skill, through the CLI a person runs, with their transcripts kept as evidence:
//
//   node check.mjs <url> <run-dir> <label> [--caused broker,devices,config] [--since <unix-ms>]
//
// - status: exits 0, lists every device of the config as ok, the broker connected and the buffer near empty;
// - messages: every point's value topic and its retained $meta, and the retained $gateway/<id>/health, with
//   "reached the broker" equal to "sent";
// - events (since --since, default the run's start): no failure this run did not cause. --caused names the faults
//   the run caused: broker (broker-disconnected, and health messages not sent while it was down), devices
//   (device-failing of the Modbus and BACnet devices, the simulator runs inside the gateway) and config (the
//   config-applied and config-apply-failed of the saves journey config-save makes). Without --since, every fault the
//   run recorded (CAUSED in run.env: control.sh stop and journey config-save add theirs) counts too; messages counts
//   since the gateway started, so it always allows them.
//
// Writes evidence/<label>-{status,messages,events}.{txt,json} and evidence/<label>-check.json; exit 1 when one fails.
import { execFileSync } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const [url, runDir, label, ...rest] = process.argv.slice(2)
if (url === undefined || runDir === undefined || label === undefined) {
  process.stderr.write(
    "usage: node check.mjs <url> <run-dir> <label> [--caused broker,devices,config] [--since <unix-ms>]\n"
  )
  process.exit(2)
}
const flag = (name) => {
  const at = rest.indexOf(name)
  return at === -1 ? undefined : rest[at + 1]
}
const caused = new Set((flag("--caused") ?? "").split(",").filter((fault) => fault !== ""))
const env = Object.fromEntries(
  readFileSync(join(runDir, "run.env"), "utf8")
    .split("\n")
    .filter((line) => line.includes("="))
    .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)])
)
const since = Number(flag("--since") ?? Number(env.STARTED) * 1000)
// messages counts since the gateway started, so every fault of the run counts there, not only the ones named.
const causedInRun = new Set([...caused, ...(env.CAUSED ?? "").split(",").filter((fault) => fault !== "")])
const config = JSON.parse(readFileSync(join(runDir, "gateway.json"), "utf8"))
const repo = new URL("../../../../", import.meta.url).pathname
const evidence = join(runDir, "evidence")

/** One CLI command against this run's gateway: its output and exit code, both kept. */
const cli = (name, args) => {
  const command = ["apps/gateway/src/main.ts", ...args, "--url", url]
  let stdout = ""
  let stderr = ""
  let exit = 0
  try {
    stdout = execFileSync("node", command, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
  } catch (error) {
    stdout = error.stdout ?? ""
    stderr = error.stderr ?? ""
    exit = error.status ?? 1
  }
  const extension = args.includes("--json") ? "json" : "txt"
  writeFileSync(
    join(evidence, `${label}-${name}.${extension}`),
    `$ pnpm -s ot-gateway ${[...args, "--url", url].join(" ")}\n${stdout}${stderr}[exit ${exit}]\n`
  )
  return { stdout, exit }
}
/** A --json command's result, or undefined (and a FAIL) when it printed no JSON. */
const json = (name, result) => {
  try {
    return JSON.parse(result.stdout)
  } catch {
    verdict(`${name} --json`, false, `no JSON (exit ${result.exit}): ${result.stdout.slice(0, 200)}`)
    return undefined
  }
}

const results = []
const verdict = (check, ok, detail) => {
  results.push({ check, ok, detail })
  process.stdout.write(`${ok ? "ok  " : "FAIL"}  ${check}: ${detail}\n`)
}

// status
const statusText = cli("status", ["status", "--all"])
const status = json("status", cli("status", ["status", "--json"])) ?? {}
const ids = config.devices.map((device) => device.id)
const notOk = ids.filter((id) => !new RegExp(`^\\s+${id}\\s+ok\\b`, "m").test(statusText.stdout))
verdict("status exits 0", statusText.exit === 0, `exit ${statusText.exit}`)
verdict(
  "status lists every device ok",
  notOk.length === 0,
  notOk.length === 0 ? ids.join(", ") : `not ok: ${notOk.join(", ")}`
)
verdict(
  "broker connected",
  status.broker?.connected === true,
  `${status.broker?.url} connected=${status.broker?.connected}`
)
const rows = status.buffer?.rows ?? 0
verdict("buffer near empty", rows < 50, `${rows} waiting, ${status.buffer?.dropped ?? 0} dropped`)

// messages
const messages = json("messages", cli("messages", ["messages", "--json"])) ?? { messages: [], totals: {} }
cli("messages", ["messages"])
// The topic prefix as packages/core/src/Topic.ts resolves it: the config's topicPrefix, or v1/{site}/{building}.
const prefix = (config.topicPrefix ?? "v1/{site}/{building}")
  .replaceAll("{site}", config.site)
  .replaceAll("{building}", config.building)
const byTopic = new Map(messages.messages.map((message) => [message.topic, message]))
const points = config.devices.flatMap((device) => device.points.map((point) => `${prefix}/${device.id}/${point.id}`))
const health = `${prefix}/$gateway/${config.id ?? "main"}/health`
const missing = points.filter((topic) => !byTopic.has(topic))
verdict(
  "every point's value topic",
  missing.length === 0,
  missing.length === 0 ? `${points.length} topics` : `none yet: ${missing.join(", ")}`
)
const metaMissing = points.filter((topic) => byTopic.get(`${topic}/$meta`)?.retained !== true)
verdict(
  "every point's retained $meta",
  metaMissing.length === 0,
  metaMissing.length === 0 ? `${points.length} topics` : `missing: ${metaMissing.join(", ")}`
)
verdict("retained health", byTopic.get(health)?.retained === true, health)
// While the broker was down, health is published on its schedule and not buffered (it says how the gateway is now,
// and the next one replaces it), so those count as not sent. Values and $meta are QoS 1 and must all arrive.
const short = messages.messages.filter(
  (message) =>
    message.delivered !== message.count &&
    !(causedInRun.has("broker") && message.topic === health && message.lost === 0)
)
verdict(
  '"reached the broker" equals "sent"',
  short.length === 0 && messages.totals.lost === 0,
  short.length === 0
    ? `${messages.totals.all} sent, ${messages.totals.delivered} reached the broker, ${messages.totals.lost} lost` +
        (messages.totals.notSent > 0
          ? `, ${messages.totals.notSent} health message(s) not sent while the broker was down`
          : "")
    : short.map((message) => `${message.topic} ${message.delivered}/${message.count}`).join(", ")
)

// events
// Back to the run's start (or --since), however long ago that is.
const window = `${Math.ceil((Date.now() - since) / 60_000) + 1}m`
const events = json("events", cli("events", ["events", "--json", "--since", window])) ?? { events: [] }
cli("events", ["events", "--since", window])
// The bench's breaker flips every 30 s: after 6 changes in 15 min its alarm is flapping, later settled.
const expected = new Set([
  "gateway-started",
  "broker-connected",
  "buffer-drained",
  "device-recovered",
  "alarm-raised",
  "alarm-cleared",
  "alarm-flapping",
  "alarm-settled"
])
// Counted from the run's start, every fault the run recorded (CAUSED in run.env) is caused, so a journey after another
// on the same run does not fail on the first one's events; with --since, only the faults --caused names.
const forgiven = flag("--since") === undefined ? causedInRun : caused
const ours = (event) =>
  (forgiven.has("broker") && event.type === "broker-disconnected") ||
  (forgiven.has("config") && (event.type === "config-applied" || event.type === "config-apply-failed")) ||
  (forgiven.has("devices") &&
    event.type === "device-failing" &&
    config.devices.find((device) => device.id === event.device)?.protocol !== "simulator")
const failures = events.events.filter((event) => event.at >= since && !expected.has(event.type) && !ours(event))
verdict(
  "no failure we did not cause",
  failures.length === 0,
  failures.length === 0
    ? `${events.events.filter((event) => event.at >= since).length} event(s) since ${new Date(since).toISOString()}${forgiven.size > 0 ? `, caused: ${[...forgiven].join(", ")}` : ""}`
    : failures.map((event) => `${event.atLocal} ${event.type} ${event.device ?? ""} ${event.error ?? ""}`).join("; ")
)

writeFileSync(
  join(evidence, `${label}-check.json`),
  JSON.stringify({ label, caused: [...forgiven], results }, null, 2) + "\n"
)
process.exit(results.every((result) => result.ok) ? 0 : 1)
