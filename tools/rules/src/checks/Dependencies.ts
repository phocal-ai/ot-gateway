/**
 * R1.2 and R1.3: what runs on the Pi depends on Effect and our own packages only. That is every package under
 * `packages/` and the gateway app. The status page and the docs site are static exports with no runtime of their
 * own, so they may use React and Next.
 *
 * R1.6: nothing imports from the reference subtrees under `repos/`.
 */
import { builtinModules } from "node:module"
import { decodeManifest, importsOf, isExcluded, isTestPath, isTypeScript, type Repo, type Violation } from "../Repo.ts"

const runtimeManifest = /^(packages\/[^/]+|apps\/gateway)\/package\.json$/

const allowedDependency = (name: string): boolean =>
  name === "effect" || name.startsWith("@effect/") || name.startsWith("@ot-gateway/")

const builtins = new Set(builtinModules)

/** The package a bare specifier names: `@scope/name` or `name`, without a subpath. */
export const packageName = (specifier: string): string => {
  const parts = specifier.split("/")
  return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : (parts[0] ?? specifier)
}

const isBare = (specifier: string): boolean => !specifier.startsWith(".") && !specifier.startsWith("/")

const isBuiltin = (specifier: string): boolean => specifier.startsWith("node:") || builtins.has(packageName(specifier))

export const runtimeDependencies = (repo: Repo): ReadonlyArray<Violation> => {
  const violations: Array<Violation> = []
  for (const manifest of repo.files.filter((path) => runtimeManifest.test(path))) {
    const text = repo.read(manifest)
    if (text === undefined) continue
    for (const name of Object.keys(decodeManifest(text).dependencies ?? {})) {
      if (!allowedDependency(name)) {
        violations.push({
          rule: "R1.2",
          file: manifest,
          message: `runtime dependency ${name} is not Effect or our own: ask first, then wrap it in a Layer`
        })
      }
    }
  }
  // An import the manifest does not list still loads at runtime when the bundle inlines it.
  const sources = repo.files.filter(
    (path) => /^(packages\/[^/]+|apps\/gateway)\/src\//.test(path) && isTypeScript(path) && !isTestPath(path)
  )
  for (const file of sources) {
    const text = repo.read(file)
    if (text === undefined) continue
    for (const { line, specifier } of importsOf(text)) {
      if (isBare(specifier) && !isBuiltin(specifier) && !allowedDependency(packageName(specifier))) {
        violations.push({
          rule: "R1.2",
          file,
          line,
          message: `imports ${specifier}, which is not Effect, Node or our own`
        })
      }
    }
  }
  return violations
}

export const referenceRepos = (repo: Repo): ReadonlyArray<Violation> => {
  const violations: Array<Violation> = []
  for (const file of repo.files.filter((path) => isTypeScript(path) && !isExcluded(path))) {
    const text = repo.read(file)
    if (text === undefined) continue
    for (const { line, specifier } of importsOf(text)) {
      if (/(^|\/)repos\//.test(specifier)) {
        violations.push({
          rule: "R1.6",
          file,
          line,
          message: `imports ${specifier}: repos/ is read-only reference, never a dependency`
        })
      }
    }
  }
  return violations
}
