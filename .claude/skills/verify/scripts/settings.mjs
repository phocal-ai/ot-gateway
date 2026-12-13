#!/usr/bin/env node
// Config saves from the status page's Settings tab, driven with Playwright the way a person uses it, with a
// screenshot and an ARIA snapshot of each step and the config file checked on disk after it:
//
//   node settings.mjs <url> <evidence-prefix> --config <gateway.json> [--taken-port <udp port>] <step…>
//
// - save: the Gateway card's Edit, "Health message every (s)" set to 30 (40 when the file already holds 30), Save and
//   apply: the page says it saved and applied it, the Gateway card shows it, the file holds it, its .bak the text
//   before, and /api/config runs it.
// - conflict: Edit opened, then the config changed under it by `ot-gateway config set healthIntervalMs 45000` on the
//   same file (transcript in <prefix>-conflict-cli.txt), then Save: the page refuses ("changed since this form
//   opened") and the file keeps the CLI's 45000.
// - rollback: the BACnet/IP form with a port another process holds (--taken-port: the simulated BACnet device's),
//   Save and apply: the page says it was not applied, the file keeps the port before, the gateway runs on and .bak
//   is as it was before that save.
// - blocks: the Buffer card's Edit, "Holds up to (messages)" set to 50000 (60000 when the file holds that), Save and
//   apply: the file holds it and /api/config runs it. Then the History card's Edit and Turn off (its confirmation
//   accepted): the file has no history block and the card offers Turn on.
// - undo: after blocks. The saved note's Undo names what going back changes ("history added"), "Go back and apply"
//   puts the text from before the last save back into the file, and the Gateway card's "Undo the last change…" then
//   offers the change again ("history removed"), closed without taking it.
//
// Exit 1 when a step fails. Playwright: see playwright.mjs.
import { spawnSync } from "node:child_process"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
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
    "usage: node settings.mjs <url> <evidence-prefix> --config <gateway.json> <save|conflict|blocks|undo|rollback…>\n"
  )
  process.exit(2)
}
const main = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "apps", "gateway", "src", "main.ts")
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
    // A value the file does not hold yet: Save stays disabled while nothing changed.
    const seconds = JSON.parse(before).healthIntervalMs === 30000 ? 40 : 30
    const dialog = await openGatewayForm()
    await healthField(dialog).fill(String(seconds))
    const save = dialog.getByRole("button", { name: "Save and apply" })
    await save.waitFor({ timeout: 10_000 })
    // Enabled once the gateway's check of the typed value came back without issues.
    await page.waitForFunction((button) => !button.disabled, await save.elementHandle(), { timeout: 10_000 })
    await capture("1-save-form", dialog)
    await save.click()
    const saved = await visible(page.getByText(/^Saved and applied/), 20_000)
    step("save", saved, saved ? "the page says saved and applied" : "no saved note")
    const card = await visible(page.getByRole("definition").filter({ hasText: new RegExp(`^${seconds} s$`) }))
    step(
      "save card",
      card,
      card ? `the Gateway card shows a health message every ${seconds} s` : `the card does not show ${seconds} s`
    )
    await capture("1-saved")
    const file = readJson(configPath)
    const bak = readFileSync(`${configPath}.bak`, "utf8")
    step(
      "save file",
      file.healthIntervalMs === seconds * 1000 && bak === before,
      `the file holds healthIntervalMs ${file.healthIntervalMs}, .bak ${bak === before ? "holds the text before" : "differs from the text before"}`
    )
    const runs = (await running())["gateway.healthIntervalMs"]
    step("save runs", runs === seconds * 1000, `/api/config runs healthIntervalMs ${runs}`)
  },
  conflict: async () => {
    const dialog = await openGatewayForm()
    await healthField(dialog).fill("20")
    const args = ["config", "set", "healthIntervalMs", "45000", "--config", configPath]
    const cli = spawnSync(process.execPath, [main, ...args], { encoding: "utf8" })
    const transcript = `$ pnpm -s ot-gateway ${args.join(" ")}\n${cli.stdout}${cli.stderr}[exit ${cli.status}]\n`
    writeFileSync(`${prefix}-conflict-cli.txt`, transcript)
    process.stdout.write(transcript)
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
  blocks: async () => {
    await page.goto(new URL("/settings/", url).href)
    await page.getByRole("heading", { name: "Devices", level: 2 }).waitFor({ timeout: 15_000 })
    const rows = readJson(configPath).buffer?.maxRows === 50000 ? 60000 : 50000
    await page.locator("#settings-edit-buffer").click()
    const buffer = page.getByRole("dialog", { name: "Buffer settings" })
    await buffer.waitFor({ timeout: 10_000 })
    await buffer.getByRole("textbox", { name: /^Holds up to \(messages\)/ }).fill(String(rows))
    const save = buffer.getByRole("button", { name: "Save and apply" })
    await page.waitForFunction((button) => !button.disabled, await save.elementHandle(), { timeout: 10_000 })
    await capture("4-buffer-form", buffer)
    await save.click()
    const saved = await visible(page.getByText(/^Saved and applied.*buffer changed/), 20_000)
    const runs = (await running())["buffer.maxRows"]
    step(
      "buffer",
      saved && readJson(configPath).buffer?.maxRows === rows && runs === rows,
      `the page ${saved ? "says saved and applied: buffer changed" : "shows no saved note"}; the file holds buffer.maxRows ${readJson(configPath).buffer?.maxRows}, /api/config runs ${runs}`
    )
    await page.locator("#settings-edit-history").click()
    const history = page.getByRole("dialog", { name: "History settings" })
    await history.waitFor({ timeout: 10_000 })
    const turnOff = history.getByRole("button", { name: "Turn off" })
    await turnOff.waitFor({ timeout: 10_000 })
    await capture("4-history-form", history)
    let asked = ""
    page.once("dialog", (confirm) => {
      asked = confirm.message()
      void confirm.accept()
    })
    await turnOff.click()
    const off = await visible(page.getByText(/^Saved and applied.*history removed.*after a restart/), 20_000)
    const turnOn = await visible(page.getByRole("button", { name: "Turn on" }))
    await capture("4-history-off")
    step(
      "history off",
      off && turnOn && readJson(configPath).history === undefined && asked.startsWith("Turn the history off?"),
      `asked "${asked.slice(0, 40)}…"; the page ${off ? "says history removed, after a restart" : "shows no saved note"}; the card ${turnOn ? "offers Turn on" : "has no Turn on"}; the file ${readJson(configPath).history === undefined ? "has no history block" : "still has history"}`
    )
  },
  undo: async () => {
    const before = readFileSync(`${configPath}.bak`, "utf8")
    const replaced = readFileSync(configPath, "utf8")
    await page.getByRole("button", { name: "Undo", exact: true }).click()
    const dialog = page.getByRole("dialog", { name: "Undo the last change" })
    await dialog.waitFor({ timeout: 10_000 })
    const names = await visible(dialog.getByRole("listitem").filter({ hasText: /^history added$/ }))
    await capture("5-undo", dialog)
    step("undo names the change", names, names ? "going back changes: history added" : 'no "history added" listed')
    await dialog.getByRole("button", { name: "Go back and apply" }).click()
    const went = await visible(page.getByText(/^Went back to the config from before the last change/), 20_000)
    await capture("5-undone")
    step(
      "undo",
      went && readFileSync(configPath, "utf8") === before && readFileSync(`${configPath}.bak`, "utf8") === replaced,
      `the page ${went ? "says it went back" : "shows no note"}; the file ${readFileSync(configPath, "utf8") === before ? "holds the text from before the last save" : "differs from the text before"}, .bak ${readFileSync(`${configPath}.bak`, "utf8") === replaced ? "what it replaced" : "something else"}`
    )
    await page.getByRole("button", { name: "Undo the last change…" }).click()
    const again = page.getByRole("dialog", { name: "Undo the last change" })
    const redo = await visible(again.getByRole("listitem").filter({ hasText: /^history removed$/ }))
    step("undo again", redo, redo ? "a second undo offers the change back: history removed" : "no change offered")
    await again.getByRole("button", { name: "Cancel" }).click()
  },
  rollback: async () => {
    if (takenPort === undefined) return step("rollback", false, "--taken-port names no port")
    const before = readJson(configPath).bacnet?.port
    const backup = () => (existsSync(`${configPath}.bak`) ? readFileSync(`${configPath}.bak`, "utf8") : undefined)
    const bakBefore = backup()
    await page.goto(new URL("/settings/?bacnet=1", url).href)
    const dialog = page.getByRole("dialog", { name: "BACnet/IP settings" })
    await dialog.waitFor({ timeout: 15_000 })
    await dialog.getByRole("textbox", { name: /^Port/ }).fill(takenPort)
    const save = dialog.getByRole("button", { name: "Save and apply" })
    await page.waitForFunction((button) => !button.disabled, await save.elementHandle(), { timeout: 10_000 })
    await save.click()
    // "Refused: " would mean the save never got as far as an apply; a rollback says the previous config runs again.
    const notApplied = dialog.getByText(/^Not applied: .*The previous config runs again/)
    const rolledBack = await visible(notApplied, 20_000)
    const shown = rolledBack ? notApplied : dialog.getByText(/^(Not applied|Refused): /)
    const message =
      (await shown
        .first()
        .textContent({ timeout: 1000 })
        .catch(() => null)) ?? "no message"
    await capture("3-rollback", dialog)
    step("rollback", rolledBack, `the page says: ${message}`)
    const file = readJson(configPath).bacnet?.port
    const runs = (await running())["bacnet.port"]
    step(
      "rollback file",
      file === before && runs === before,
      `the file holds bacnet.port ${file} and the gateway runs ${runs} (before: ${before})`
    )
    // The rolled back save wrote .bak before it was applied: the rollback put back what .bak held before it.
    step(
      "rollback backup",
      backup() === bakBefore,
      backup() === bakBefore
        ? `.bak is as it was before the save that did not start (${bakBefore === undefined ? "none" : "the same text"})`
        : ".bak changed: it holds the text the rollback put back into the file"
    )
  }
}

try {
  // One step after the other, each on the page the last one left.
  await steps.reduce(
    (previous, name) =>
      previous.then(() =>
        drive[name] === undefined
          ? step(name, false, "no such step (save, conflict, blocks, undo, rollback)")
          : drive[name]()
      ),
    Promise.resolve()
  )
} catch (error) {
  step("drive", false, String(error))
  await page.screenshot({ path: `${prefix}-${steps.join("-")}-failed.png`, fullPage: true }).catch(() => undefined)
} finally {
  step("no page or console errors", errors.length === 0, errors.length === 0 ? "none" : errors.join("; "))
  writeFileSync(`${prefix}-${steps.join("-")}-settings.json`, JSON.stringify({ url, steps, results }, null, 2) + "\n")
  await browser.close()
}
process.exit(results.every((result) => result.ok) ? 0 : 1)
