#!/usr/bin/env node
// This run's gateway through its local HTTP API (/api/status), for control.sh.
//
//   node api.mjs <url> wait <condition>                  # exit 0 when the condition holds now, 1 otherwise
//   node api.mjs <url> doctor <run-dir>                  # read-only: is the instance at <url> this run's, and healthy?
//   node api.mjs <url> get <path>                        # one endpoint's JSON on stdout (/api/status, /api/events, …)
const [url, command, ...args] = process.argv.slice(2)
const out = (line) => process.stdout.write(`${line}\n`)
const fail = (line) => {
  process.stderr.write(`${line}\n`)
  process.exit(1)
}
if (url === undefined || command === undefined) fail("usage: node api.mjs <url> wait|doctor|get …")

const get = async (path) => {
  const response = await fetch(new URL(path, url), { signal: AbortSignal.timeout(5000) })
  if (!response.ok) throw new Error(`${path} answered ${response.status}`)
  return response.json()
}

/** What control.sh and the journeys wait for, over /api/status. */
const conditions = {
  /** Ready: the broker connected and every device ok. */
  ready: (status) => status.broker?.connected === true && status.devices.every((device) => device.status === "ok"),
  "broker-down": (status) => status.broker?.connected === false,
  "broker-up": (status) => status.broker?.connected === true,
  /** The outbox holds rows: values wait for the broker. */
  buffered: (status) => (status.buffer?.rows ?? 0) > 0,
  drained: (status) => status.broker?.connected === true && status.buffer?.rows === 0,
  /** Every device that is not the in-process simulator is failing. */
  "devices-failing": (status) =>
    status.devices.filter((device) => device.protocol !== "simulator").every((device) => device.status !== "ok")
}

switch (command) {
  case "wait": {
    const condition = conditions[args[0]] ?? fail(`wait ${Object.keys(conditions).join("|")}`)
    const status = await get("/api/status").catch(() => undefined)
    process.exit(status !== undefined && condition(status) ? 0 : 1)
    break
  }
  case "get": {
    out(JSON.stringify(await get(args[0] ?? "/api/status"), null, 2))
    break
  }
  case "doctor": {
    const { readFileSync } = await import("node:fs")
    const { join } = await import("node:path")
    const runDir = args[0] ?? fail("doctor <run-dir>")
    const config = JSON.parse(readFileSync(join(runDir, "gateway.json"), "utf8"))
    const status = await get("/api/status").catch((error) => fail(`FAIL  ${url}/api/status does not answer: ${error}`))
    let failed = false
    const check = (ok, line) => {
      out(`${ok ? "ok  " : "FAIL"}  ${line}`)
      if (!ok) failed = true
    }
    out(
      `ok    ${url}/api/status answers: gateway ${status.id}, version ${status.host?.version}, up ${Math.round((status.now - status.since) / 1000)} s`
    )
    check(status.broker?.url === config.mqtt.url, `broker url ${status.broker?.url} is this run's (${config.mqtt.url})`)
    check(status.buffer?.path === config.buffer.path, `buffer ${status.buffer?.path} is in this run's data dir`)
    check(status.broker?.connected === true, `broker connected`)
    for (const device of status.devices) check(device.status === "ok", `${device.id} ${device.status}`)
    check(
      (status.buffer?.rows ?? 0) < 50,
      `buffer: ${status.buffer?.rows} rows waiting, ${status.buffer?.dropped} dropped`
    )
    process.exit(failed ? 1 : 0)
    break
  }
  default:
    fail(`unknown command ${command}`)
}
