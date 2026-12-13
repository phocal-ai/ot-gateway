#!/usr/bin/env node
// Config saves from the status page's Settings tab, driven with Playwright the way a person uses it, with a
// screenshot and an ARIA snapshot of each step and the config file checked on disk after it:
//
//   node settings.mjs <url> <evidence-prefix> --config <gateway.json> [--taken-port <udp port>] <step…>
//
// - save: the Gateway card's Edit, "Health message every (s)" set to 30, Save and apply: the page says it saved and
//   applied it, the Gateway card shows 30 s, the file holds 30000, its .bak the text before, and /api/config runs it.
// - conflict: Edit opened, then the config changed under it by `ot-gateway config set healthIntervalMs 45000`
//   (control.sh cfg, so its transcript is kept), then Save: the page refuses ("changed since this form opened") and
//   the file keeps the CLI's 45000.
// - rollback: the BACnet/IP form with a port another process holds (--taken-port: the simulated BACnet device's),
//   Save and apply: the page says it was not applied, the file keeps the port before and the gateway runs on.
//
// Exit 1 when a step fails. Playwright: see playwright.mjs.
import { execFileSync } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { launchChromium, loadPlaywright } from "./playwright.mjs"

const [url, prefix, ...rest] = process.argv.slice(2)
const option = (name) => (rest.includes(name) ? rest[rest.indexOf(name) + 1] : undefined)
const configPath = option("--config")
const takenPort = option("--taken-port")
const steps = rest.filter((arg, index) => !arg.startsWith("--") && !rest[index - 1]?.startsWith("--"))
if (url === undefined || prefix === undefined || configPath === undefined || steps.length === 0) {
  process.stderr.write(
    "usage: node settings.mjs <url> <evidence-prefix> --config <gateway.json> <save|conflict|rollback…>\n"
  )
  process.exit(2)
}
const control = join(dirname(fileURLToPath(import.meta.url)), "control.sh")
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"))
const running = async () => {
  const response = await fetch(new URL("/api/config", url), { signal: AbortSignal.timeout(5000) })
  const view = await response.json()
  return Object.fromEntries(
    view.sections.flatMap((section) => section.entries.map((entry) => [`${section.key}.${entry.key}`, entry.value]))
  )
}

const results = []
const step = (name, ok, detail) => {
  results.push({ step: name, ok, detail })
  process.stdout.write(`${ok ? "ok  " : "FAIL"}  settings ${name}: ${detail}\n`)
}
const playwright = loadPlaywright()
const browser = await launchChromium(playwright)
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
const errors = []
page.on("pageerror", (error) => errors.push(String(error)))
// The conflict's 409 and the refused save's 422 are answers the steps ask for; Chromium logs them as failed loads.
const expected = /^Failed to load resource: the server responded with a status of (409|422) /
page.on("console", (message) => {
  if (message.type() === "error" && !expected.test(message.text())) errors.push(`console: ${message.text()}`)
})
const capture = async (name, scope = page.locator("body")) => {
  await page.screenshot({ path: `${prefix}-${name}.png`, fullPage: true })
  writeFileSync(`${prefix}-${name}.aria.yml`, (await scope.ariaSnapshot()) + "\n")
}
const visible = (locator, timeout = 10_000) =>
  locator
    .first()
    .waitFor({ timeout })
    .then(() => true)
    .catch(() => false)

/** The Gateway card's form, opened from the Settings tab. */
const openGatewayForm = async () => {
  await page.goto(new URL("/settings/", url).href)
  await page.getByRole("heading", { name: "Devices", level: 2 }).waitFor({ timeout: 15_000 })
  // The first Edit is the Gateway card's: the cards come in the order of the config's sections.
  await page.getByRole("button", { name: "Edit", exact: true }).first().click()
  const dialog = page.getByRole("dialog", { name: "Gateway settings" })
  await dialog.waitFor({ timeout: 10_000 })
  return dialog
}
const healthField = (dialog) => dialog.getByRole("textbox", { name: /^Health message every \(s\)/ })

const drive = {
  save: async () => {
    const before = readFileSync(configPath, "utf8")
    const dialog = await openGatewayForm()
    await healthField(dialog).fill("30")
    const save = dialog.getByRole("button", { name: "Save and apply" })
    await save.waitFor({ timeout: 10_000 })
    // Enabled once the gateway's check of the typed value came back without issues.
    await page.waitForFunction((button) => !button.disabled, await save.elementHandle(), { timeout: 10_000 })
    await capture("1-save-form", dialog)
    await save.click()
    const saved = await visible(page.getByText(/^Saved and applied/), 20_000)
    step("save", saved, saved ? "the page says saved and applied" : "no saved note")
    const card = await visible(page.getByRole("definition").filter({ hasText: /^30 s$/ }))
    step("save card", card, card ? "the Gateway card shows a health message every 30 s" : "the card does not show 30 s")
    await capture("1-saved")
    const file = readJson(configPath)
    const bak = readFileSync(`${configPath}.bak`, "utf8")
    step(
      "save file",
      file.healthIntervalMs === 30000 && bak === before,
      `the file holds healthIntervalMs ${file.healthIntervalMs}, .bak ${bak === before ? "holds the text before" : "differs from the text before"}`
    )
    const runs = (await running())["gateway.healthIntervalMs"]
    step("save runs", runs === 30000, `/api/config runs healthIntervalMs ${runs}`)
  },
  conflict: async () => {
    const dialog = await openGatewayForm()
    await healthField(dialog).fill("20")
    execFileSync(control, ["cfg", "config", "set", "healthIntervalMs", "45000"], {
      stdio: ["ignore", "inherit", "inherit"]
    })
    const save = dialog.getByRole("button", { name: "Save and apply" })
    await page.waitForFunction((button) => !button.disabled, await save.elementHandle(), { timeout: 10_000 })
    await save.click()
    const refused = await visible(dialog.getByText(/The config file changed since this form opened/), 20_000)
    await capture("2-conflict", dialog)
    step(
      "conflict",
      refused,
      refused ? "the page refuses: the file changed since the form opened" : "no conflict shown"
    )
    const file = readJson(configPath)
    step(
      "conflict file",
      file.healthIntervalMs === 45000,
      `the file keeps the CLI's healthIntervalMs ${file.healthIntervalMs}`
    )
    await dialog.getByRole("button", { name: "Cancel" }).click()
  },
  rollback: async () => {
    if (takenPort === undefined) return step("rollback", false, "--taken-port names no port")
    const before = readJson(configPath).bacnet?.port
    await page.goto(new URL("/settings/?bacnet=1", url).href)
    const dialog = page.getByRole("dialog", { name: "BACnet/IP settings" })
    await dialog.waitFor({ timeout: 15_000 })
    await dialog.getByRole("textbox", { name: /^Port/ }).fill(takenPort)
    const save = dialog.getByRole("button", { name: "Save and apply" })
    await page.waitForFunction((button) => !button.disabled, await save.elementHandle(), { timeout: 10_000 })
    await save.click()
    const refused = await visible(dialog.getByText(/^(Not applied|Refused): /), 20_000)
    const message = refused
      ? await dialog
          .getByText(/^(Not applied|Refused): /)
          .first()
          .textContent()
      : "no message"
    await capture("3-rollback", dialog)
    step("rollback", refused, refused ? `the page says: ${message}` : "no refusal shown")
    const file = readJson(configPath).bacnet?.port
    const runs = (await running())["bacnet.port"]
    step(
      "rollback file",
      file === before && runs === before,
      `the file holds bacnet.port ${file} and the gateway runs ${runs} (before: ${before})`
    )
  }
}

try {
  // One step after the other, each on the page the last one left.
  await steps.reduce(
    (previous, name) =>
      previous.then(() =>
        drive[name] === undefined ? step(name, false, "no such step (save, conflict, rollback)") : drive[name]()
      ),
    Promise.resolve()
  )
} catch (error) {
  step("drive", false, String(error))
  await page.screenshot({ path: `${prefix}-failed.png`, fullPage: true }).catch(() => undefined)
} finally {
  step("no page or console errors", errors.length === 0, errors.length === 0 ? "none" : errors.join("; "))
  writeFileSync(`${prefix}-settings.json`, JSON.stringify({ url, steps, results }, null, 2) + "\n")
  await browser.close()
}
process.exit(results.every((result) => result.ok) ? 0 : 1)
