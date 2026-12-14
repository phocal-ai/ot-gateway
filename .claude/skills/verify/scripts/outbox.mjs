#!/usr/bin/env node
// The outbox side of the broker-outage journey.
//
//   node api.mjs <url> get /api/status | node outbox.mjs rows      # the rows waiting in the outbox now
//   node outbox.mjs broker-outage <url> <run-dir> <down-at-ms>     # nothing lost: what went through the outbox is
//                                                                  # what reached the broker
//
// The second reads the gateway's own account (/api/events: broker-disconnected, broker-connected with the rows
// waiting, buffer-drained with the rows delivered; /api/status: the buffer's written, delivered and dropped) and
// the broker's (logs/broker.log, every message the test broker received, across its restart), compares them and
// writes evidence/broker-outage-5-no-loss.json. Exit 1 when they disagree.
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const [command, url, runDir, downAtText] = process.argv.slice(2)
const out = (line) => process.stdout.write(`${line}\n`)

if (command === "rows") {
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  out(JSON.parse(Buffer.concat(chunks).toString("utf8")).buffer?.rows ?? "unknown")
  process.exit(0)
}
if (command !== "broker-outage" || url === undefined || runDir === undefined || downAtText === undefined) {
  process.stderr.write("usage: outbox.mjs rows | outbox.mjs broker-outage <url> <run-dir> <down-at-ms>\n")
  process.exit(2)
}
const get = async (path) => {
  const response = await fetch(new URL(path, url), { signal: AbortSignal.timeout(5000) })
  if (!response.ok) throw new Error(`${path} answered ${response.status}`)
  return response.json()
}
const downAt = Number(downAtText)
const config = JSON.parse(readFileSync(join(runDir, "gateway.json"), "utf8"))
const { events } = await get("/api/events")
const status = await get("/api/status")
const after = events.filter((event) => event.at >= downAt - 1000)
const disconnected = after.find((event) => event.type === "broker-disconnected")
const connected = after.find((event) => event.type === "broker-connected" && event.at > (disconnected?.at ?? Infinity))
const drained = after.find((event) => event.type === "buffer-drained" && event.at >= (connected?.at ?? Infinity))

// Value messages the broker received stamped from the outage until the drain ended: the ones that went through the
// outbox, those waiting at reconnect and those queued behind them while it drained.
// The topic prefix as packages/core/src/Topic.ts resolves it: the config's topicPrefix, or v1/{site}/{building}.
const prefix = `${(config.topicPrefix ?? "v1/{site}/{building}").replaceAll("{site}", config.site).replaceAll("{building}", config.building)}/`
const atBroker = readFileSync(join(runDir, "logs", "broker.log"), "utf8")
  .split("\n")
  .filter((line) => line.startsWith(prefix) && !line.includes("/$meta ") && !line.includes("/$gateway/"))
  .map((line) => ({ topic: line.slice(0, line.indexOf(" ")), ts: JSON.parse(line.slice(line.indexOf(" ") + 1)).ts }))
  // A QoS 1 message the broker logged and the gateway sent again (its acknowledgement lost) counts once.
  .filter(
    (message, index, all) =>
      all.findIndex((other) => other.topic === message.topic && other.ts === message.ts) === index
  )
// From the stop, which comes a moment before the gateway notices it: a value stamped in between went to the outbox.
const from = Math.min(downAt, disconnected?.at ?? downAt)
const queuedAtBroker =
  disconnected === undefined || drained === undefined
    ? []
    : atBroker.filter((message) => message.ts >= from && message.ts <= drained.at)

const checks = [
  {
    check: "the gateway reported the broker gone",
    ok: disconnected !== undefined,
    detail: disconnected?.error ?? "no broker-disconnected event"
  },
  {
    check: "values waited in the outbox",
    ok: (connected?.buffered ?? 0) > 0,
    detail: `${connected?.buffered ?? 0} row(s) waiting when the broker came back after ${Math.round((connected?.downMs ?? 0) / 1000)} s`
  },
  {
    check: "the outbox drained",
    // The drain delivers the rows waiting at reconnect and those queued behind them while it ran, less any dropped.
    ok:
      drained !== undefined &&
      drained.buffered === connected?.buffered &&
      drained.delivered === drained.buffered + (drained.queued ?? 0) - (drained.dropped ?? 0) &&
      status.buffer.rows === 0,
    detail: `${drained?.delivered ?? 0} delivered from the outbox (${drained?.buffered ?? 0} waiting at reconnect, ${drained?.queued ?? 0} queued behind them), ${status.buffer.rows} left`
  },
  {
    check: "nothing dropped",
    ok: status.buffer.dropped === 0 && status.buffer.written === status.buffer.delivered,
    detail: `written ${status.buffer.written}, delivered ${status.buffer.delivered}, dropped ${status.buffer.dropped}`
  },
  {
    check: "the broker received every queued value",
    ok: queuedAtBroker.length === (drained?.delivered ?? -1),
    detail: `${queuedAtBroker.length} value message(s) stamped between the outage and the end of the drain reached the broker, ${drained?.delivered ?? 0} went through the outbox: ${queuedAtBroker.map((message) => message.topic.slice(prefix.length)).join(", ")}`
  }
]
for (const { check, ok, detail } of checks) out(`${ok ? "ok  " : "FAIL"}  ${check}: ${detail}`)
if (queuedAtBroker.length !== (drained?.delivered ?? -1)) {
  // The edges, to tell a lost value from one stamped right at the stop or the end of the drain.
  const near = (at) => atBroker.filter((message) => Math.abs(message.ts - at) < 2000)
  out(`  near the stop (${from}): ${JSON.stringify(near(from))}`)
  out(`  near the end of the drain (${drained?.at}): ${JSON.stringify(near(drained?.at ?? 0))}`)
}
writeFileSync(
  join(runDir, "evidence", "broker-outage-5-no-loss.json"),
  JSON.stringify({ disconnected, connected, drained, buffer: status.buffer, queuedAtBroker, checks }, null, 2) + "\n"
)
process.exit(checks.every((check) => check.ok) ? 0 : 1)
