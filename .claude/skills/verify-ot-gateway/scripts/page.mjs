#!/usr/bin/env node
// The status page, driven with Playwright the way a person uses it, with a screenshot and an ARIA snapshot of
// each step:
//
//   node page.mjs <url> <evidence-prefix> [--expect ok|broker-down]
//
// 1. Status: the header names the gateway, the Broker card says connected (or, with --expect broker-down, not
//    connected and values waiting in the Buffer card), the Devices card 3/3 answering, one card per device.
// 2. A device: opening the config's last device (heat-pump) shows its dialog, Answering, with its points; Esc closes it.
// 3. Points: the nav link opens the points table with a row per point of the config.
// 4. Messages: the nav link opens the topics table with the retained health topic and every $meta.
//
// Playwright is not a dependency of this repository: a cloud session has it installed globally (NODE_PATH), and
// PLAYWRIGHT_MODULE names one installed anywhere else; on a laptop install it once with `pnpm add -g playwright && pnpm dlx playwright install chromium`. Exit 1 when a step fails.
import { createRequire } from "node:module"
import { execFileSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"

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
const topicPrefix = `${config.site}/${config.building}`
const health = `${topicPrefix}/$gateway/${config.id ?? "main"}/health`
/** Playwright as Node resolves it from beside `base`; undefined only when it is not there, any other error thrown. */
const from = (base) => {
  try {
    return createRequire(base)("playwright")
  } catch (error) {
    if (error?.code === "MODULE_NOT_FOUND" && /Cannot find module 'playwright'/.test(String(error.message)))
      return undefined
    throw error
  }
}
/**
 * Playwright from PLAYWRIGHT_MODULE (its folder; when set, that one or none), NODE_PATH (a cloud session), or
 * pnpm's global packages (`pnpm add -g playwright`): `pnpm root -g` itself on pnpm 10, one folder per package
 * beneath it on pnpm 11+.
 */
const loadPlaywright = () => {
  const module = process.env.PLAYWRIGHT_MODULE
  if (module !== undefined && module !== "") {
    const chosen = from(resolve(module, "..", "noop.js"))
    if (chosen !== undefined) return chosen
    process.stderr.write(`PLAYWRIGHT_MODULE=${module}: no Playwright there (a …/node_modules/playwright folder)\n`)
    process.exit(1)
  }
  const onPath = from(import.meta.url)
  if (onPath !== undefined) return onPath
  try {
    const pnpm = process.platform === "win32" ? "pnpm.cmd" : "pnpm"
    const root = execFileSync(pnpm, ["root", "-g"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      shell: process.platform === "win32"
    }).trim()
    const global = from(join(root, "noop.js"))
    if (global !== undefined) return global
    // A folder or a link to one: whichever pnpm makes, it holds node_modules/playwright.
    for (const entry of readdirSync(root)) {
      if (!existsSync(join(root, entry, "node_modules", "playwright", "package.json"))) continue
      const found = from(join(root, entry, "node_modules", "noop.js"))
      if (found !== undefined) return found
    }
  } catch (error) {
    // No pnpm on PATH or no global folder yet; a Playwright that is there but does not load says why.
    if (error?.code !== "ENOENT" && error?.status === undefined) throw error
  }
  process.stderr.write(
    "Playwright is not installed: pnpm add -g playwright && pnpm dlx playwright install chromium\n" +
      "(installed somewhere else: PLAYWRIGHT_MODULE=<its folder, …/node_modules/playwright>)\n"
  )
  process.exit(1)
}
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

  // 2. A device's dialog
  // The last device of the config (heat-pump in examples/gateway.json).
  const opening = config.devices.at(-1)
  await page.getByRole("button", { name: new RegExp(`^${opening.id} `) }).click()
  const dialog = page.getByRole("dialog", { name: opening.id })
  const opened = await visible(dialog)
  const answering = opened && (await visible(dialog.getByText("Answering")))
  const pointLinks = opened ? await dialog.getByRole("listitem").count() : 0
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
  const rows = await Promise.all(
    pointIds.map((id) => visible(page.getByRole("row").filter({ hasText: new RegExp(`\\b${id} ·`) })))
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
  const metas = await page.getByRole("button", { name: /^Earlier messages on .*\/\$meta$/ }).count()
  step(
    "messages table",
    healthListed && metas === pointIds.length,
    `health topic ${healthListed ? "listed" : "missing"}, ${metas} $meta topic(s)`
  )
  await capture("4-messages")
} catch (error) {
  step("drive", false, String(error))
  await page.screenshot({ path: `${prefix}-failed.png`, fullPage: true }).catch(() => undefined)
} finally {
  step("no page or console errors", errors.length === 0, errors.length === 0 ? "none" : errors.join("; "))
  writeFileSync(`${prefix}-page.json`, JSON.stringify({ url, expect, results }, null, 2) + "\n")
  await browser.close()
}
process.exit(results.every((result) => result.ok) ? 0 : 1)
