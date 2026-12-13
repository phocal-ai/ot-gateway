// Playwright for the scripts that drive the status page (page.mjs, settings.mjs). It is not a dependency of this
// repository: a cloud session has it installed globally (NODE_PATH), PLAYWRIGHT_MODULE names one installed anywhere
// else, and on a laptop `pnpm add -g playwright && pnpm dlx playwright install chromium` installs it once.
import { createRequire } from "node:module"
import { execFileSync } from "node:child_process"
import { existsSync, readdirSync } from "node:fs"
import { join, resolve } from "node:path"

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
export const loadPlaywright = () => {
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

/** Chromium, or the binary PLAYWRIGHT_CHROMIUM names. */
export const launchChromium = (playwright) =>
  playwright.chromium.launch(
    process.env.PLAYWRIGHT_CHROMIUM === undefined ? {} : { executablePath: process.env.PLAYWRIGHT_CHROMIUM }
  )
