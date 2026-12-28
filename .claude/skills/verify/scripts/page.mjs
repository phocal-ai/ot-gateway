#!/usr/bin/env node
// The status page, driven with Playwright the way a person uses it, with a screenshot and an ARIA snapshot of
// each step:
//
//   node page.mjs <url> <evidence-prefix> [--expect ok|broker-down]
//
// 1. Status: the header names the gateway, the Broker card says connected (or, with --expect broker-down, not
//    connected and values waiting in the Buffer card), the Devices card all answering, one row per device. Then the
//    Alarms badge opens its dialog, the Devices card its dialog (all answering), and Recent events' "Show all" the
//    Events dialog, whose search says when nothing matches.
// 2. A device: opening heat-pump-1 (the config's last device when it has none) shows its dialog, Answering, with its points; Esc closes it.
// 3. Points: the nav link opens the points table with a row per point of the config.
// 4. Messages: the nav link opens the topics table with the retained health topic and every $meta.
//
// Playwright is not a dependency of this repository: a cloud session has it installed globally (NODE_PATH), and
// PLAYWRIGHT_MODULE names one installed anywhere else; on a laptop install it once with `pnpm add -g playwright && pnpm dlx playwright install chromium`. Exit 1 when a step fails.
import { readFileSync, writeFileSync } from "node:fs"
import { loadPlaywright } from "./playwright.mjs"

const [url, prefix, ...rest] = process.argv.slice(2)
if (url === undefined || prefix === undefined) {
  process.stderr.write("usage: node page.mjs <url> <evidence-prefix> [--expect ok|broker-down]\n")
  process.exit(2)
}
const option = (name) => (rest.includes(name) ? rest[rest.indexOf(name) + 1] : undefined)
const expect = option("--expect") ?? "ok"
// The devices, points and topic prefix of the run's config, or of examples/gateway.json.
const config = JSON.parse(
  readFileSync(option("--config") ?? new URL("../../../../examples/gateway.json", import.meta.url), "utf8")
)
const deviceIds = config.devices.map((device) => device.id)
const pointIds = config.devices.flatMap((device) => device.points.map((point) => point.id))
const points = config.devices.flatMap((device) => device.points.map((point) => ({ id: point.id, device: device.id })))
// The topic prefix as packages/core/src/Topic.ts resolves it: the config's topicPrefix, or v1/{site}/{building}.
const topicPrefix = (config.topicPrefix ?? "v1/{site}/{building}")
  .replaceAll("{site}", config.site)
  .replaceAll("{building}", config.building)
const health = `${topicPrefix}/$gateway/${config.id ?? "main"}/health`
const playwright = loadPlaywright()

const results = []
const step = (name, ok, detail) => {
  results.push({ step: name, ok, detail })
  process.stdout.write(`${ok ? "ok  " : "FAIL"}  page ${name}: ${detail}\n`)
}
const browser = await playwright.chromium.launch(
  process.env.PLAYWRIGHT_CHROMIUM === undefined ? {} : { executablePath: process.env.PLAYWRIGHT_CHROMIUM }
)
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
const errors = []
page.on("pageerror", (error) => errors.push(String(error)))
// A console error is a failure too: a failed fetch, a React warning raised as an error, a missing asset.
page.on("console", (message) => {
  if (message.type() !== "error") return
  const { url: source, lineNumber } = message.location()
  errors.push(`console: ${message.text()}${source ? ` (${source}:${lineNumber})` : ""}`)
})
const capture = async (name, scope = page.locator("body")) => {
  await page.screenshot({ path: `${prefix}-${name}.png`, fullPage: true })
  writeFileSync(`${prefix}-${name}.aria.yml`, (await scope.ariaSnapshot()) + "\n")
}
const visible = (locator) =>
  locator
    .first()
    .waitFor({ timeout: 10_000 })
    .then(() => true)
    .catch(() => false)

try {
  // 1. Status
  await page.goto(url)
  await page.getByRole("heading", { name: "OT Gateway", level: 1 }).waitFor({ timeout: 15_000 })
  const brokerName = expect === "broker-down" ? /^Broker: (?!connected)/ : /^Broker: connected/
  const broker = await visible(page.getByRole("button", { name: brokerName }))
  step(
    "status broker card",
    broker,
    broker
      ? `${expect === "broker-down" ? "not connected" : "connected"}, as expected`
      : `no Broker card matching ${brokerName}`
  )
  if (expect === "broker-down") {
    const waiting = await visible(page.getByRole("button", { name: /^Buffer: (?!Nothing waiting)/ }))
    step(
      "status buffer card",
      waiting,
      waiting ? "values waiting for the broker" : "the Buffer card says nothing waits"
    )
  }
  const all = `${deviceIds.length}/${deviceIds.length}`
  const devices = await visible(page.getByRole("button", { name: new RegExp(`^Devices: ${all}`) }))
  step("status devices card", devices, devices ? `${all} devices answering` : `the Devices card does not say ${all}`)
  const shown = await Promise.all(
    deviceIds.map((id) => visible(page.getByRole("button", { name: new RegExp(`^${id} .* ok\\b`) })))
  )
  const cards = deviceIds.filter((_, index) => shown[index])
  step("status device cards", cards.length === deviceIds.length, `ok: ${cards.join(", ") || "none"}`)
  await capture("1-status")

  // 1b. The Status tab's dialogs: the header's Alarms badge, the Devices card and every event. Each opens a dialog
  // named after it that Esc closes. The bench's breaker raises and clears an alarm every 30 s, so the badge's count
  // is not asserted, only that the dialog's headline is the badge's.
  const closes = async (dialog) => {
    await page.keyboard.press("Escape")
    return dialog.waitFor({ state: "hidden", timeout: 5000 }).then(
      () => true,
      () => false
    )
  }
  const badge = page.getByRole("button", { name: /^Alarms: .*\. Details$/ })
  if (await visible(badge)) {
    const headline = /^Alarms: (.*)\. Details$/.exec((await badge.getAttribute("aria-label")) ?? "")?.[1] ?? ""
    await badge.click()
    const alarms = page.getByRole("dialog", { name: "Alarms" })
    // The dialog's headline is the badge's. The breaker can flip between reading the badge and opening the dialog, so
    // the badge's label read again with the dialog open counts too.
    const opened = await visible(alarms)
    const after = /^Alarms: (.*)\. Details$/.exec((await badge.getAttribute("aria-label")) ?? "")?.[1] ?? ""
    const said =
      opened &&
      ((await alarms.getByText(headline, { exact: true }).isVisible()) ||
        (await alarms.getByText(after, { exact: true }).isVisible()))
    if (said) await capture("1b-alarms", alarms)
    step("alarms dialog", said && (await closes(alarms)), `badge "${headline}", dialog ${said ? "opened" : "missing"}`)
  } else step("alarms dialog", false, "no Alarms badge in the header")

  await page.getByRole("button", { name: /^Devices: / }).click()
  const devicesDialog = page.getByRole("dialog", { name: "Devices" })
  const answeringCount = (await visible(devicesDialog))
    ? await devicesDialog
        .getByText("Answering", { exact: true })
        .locator("xpath=preceding-sibling::span[1]")
        .textContent({ timeout: 5000 })
        .catch(() => null)
    : null
  if (answeringCount !== null) await capture("1c-devices", devicesDialog)
  step(
    "devices dialog",
    answeringCount === String(deviceIds.length) && (await closes(devicesDialog)),
    `Answering ${answeringCount ?? "not shown"} of ${deviceIds.length}`
  )

  // "Show all" comes with the first incident: the bench's breaker trips within 30 s of launch, is read
  // every 10 s and shown 2 s later, so a drive right after launch waits for it (45 s at most), not skips the dialog.
  const showAll = page.getByRole("button", { name: /^Show all \(\d+\)$/ })
  const incident = await showAll
    .first()
    .waitFor({ timeout: 45_000 })
    .then(() => true)
    .catch(() => false)
  if (!incident)
    step("events dialog", false, "no Show all on Recent events 45 s in: no incident, not even the breaker's alarm")
  if (await showAll.isVisible()) {
    const total = Number(/\d+/.exec((await showAll.textContent()) ?? "")?.[0] ?? 0)
    await showAll.click()
    const eventsDialog = page.getByRole("dialog", { name: "Events" })
    const list = eventsDialog.getByRole("list", { name: "Events, newest first" })
    const rows = (await visible(list.getByRole("listitem"))) ? await list.getByRole("listitem").count() : 0
    // A search nothing matches empties the list and says so; clearing it brings the rows back.
    const search = eventsDialog.getByRole("searchbox", { name: "Search the events" })
    await search.fill("no-such-event-zz")
    const none = await visible(eventsDialog.getByText("No event matches."))
    await search.fill("")
    const back = await visible(list.getByRole("listitem"))
    if (rows > 0) await capture("1d-events", eventsDialog)
    step(
      "events dialog",
      rows > 0 && none && back && (await closes(eventsDialog)),
      `${total} event(s), ${rows} row(s) drawn, a search with no match ${none ? "says so" : "does not say so"}`
    )
  } else step("events dialog", false, "no Show all button on Recent events")

  // 2. A device's dialog
  // heat-pump-1, which the run's config gives a writable setpoint; the config's last device when it has none.
  const opening = config.devices.find((device) => device.id === "heat-pump-1") ?? config.devices.at(-1)
  await page.getByRole("button", { name: new RegExp(`^${opening.id} `) }).click()
  const dialog = page.getByRole("dialog", { name: opening.id })
  const opened = await visible(dialog)
  const answering = opened && (await visible(dialog.getByText("Answering")))
  // The point links only: after an outage the dialog lists recent events too.
  const pointLinks = opened
    ? await dialog
        .getByRole("listitem")
        .filter({ has: page.getByRole("link") })
        .count()
    : 0
  step(
    "device dialog",
    answering && pointLinks === opening.points.length,
    `${opening.id} dialog ${opened ? "opened" : "did not open"}, ${answering ? "Answering" : "not Answering"}, ${pointLinks} point(s)`
  )
  if (opened) await capture(`2-device-${opening.id}`, dialog)
  await page.keyboard.press("Escape")
  step(
    "device dialog closes",
    await dialog.waitFor({ state: "hidden", timeout: 5000 }).then(
      () => true,
      () => false
    ),
    "Esc"
  )

  // 3. Points
  await page.getByRole("navigation", { name: "Pages" }).getByRole("link", { name: "Points" }).click()
  await page.getByRole("searchbox", { name: "Search points" }).waitFor({ timeout: 10_000 })
  // A row's name has the point's name and description, then its id (the ID column) and its device.
  const rows = await Promise.all(
    points.map(({ id, device }) => visible(page.getByRole("row", { name: new RegExp(`\\s${id}\\s+${device}\\s`) })))
  )
  const missingPoints = pointIds.filter((_, index) => !rows[index])
  step(
    "points table",
    missingPoints.length === 0,
    missingPoints.length === 0 ? `${pointIds.length} rows` : `missing: ${missingPoints.join(", ")}`
  )
  await capture("3-points")

  // 4. Messages
  await page.getByRole("navigation", { name: "Pages" }).getByRole("link", { name: "Messages" }).click()
  await page.getByRole("searchbox", { name: "Search messages" }).waitFor({ timeout: 10_000 })
  const healthListed = await visible(page.getByRole("button", { name: `Earlier messages on ${health}` }))
  // Only the rows on screen are drawn: searched for $meta, every metadata topic fits.
  await capture("4-messages")
  await page.getByRole("searchbox", { name: "Search messages" }).fill("$meta")
  const metaButtons = page.getByRole("button", { name: /^Earlier messages on .*\/\$meta$/ })
  await visible(metaButtons.nth(pointIds.length - 1))
  const metas = await metaButtons.count()
  step(
    "messages table",
    healthListed && metas === pointIds.length,
    `health topic ${healthListed ? "listed" : "missing"}, ${metas} $meta topic(s)`
  )
  await capture("4-messages-meta")
} catch (error) {
  step("drive", false, String(error))
  await page.screenshot({ path: `${prefix}-failed.png`, fullPage: true }).catch(() => undefined)
} finally {
  step("no page or console errors", errors.length === 0, errors.length === 0 ? "none" : errors.join("; "))
  writeFileSync(`${prefix}-page.json`, JSON.stringify({ url, expect, results }, null, 2) + "\n")
  await browser.close()
}
process.exit(results.every((result) => result.ok) ? 0 : 1)
