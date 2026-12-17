/**
 * R2.1: codecs are pure. A codec turns bytes into values and back, so it imports Effect's data modules, the core
 * package's value helpers and other codecs, never a socket, Node, a clock or a driver.
 *
 * R2.2 and R2.3: workspace packages talk through their front doors. One package imports another only by name,
 * only an entry the other's package.json exports, and only when its own package.json lists it (a test may use
 * devDependencies too). No relative import leaves the package's folder. The status page lists only
 * `@ot-gateway/api`, so this also keeps it to the HTTP API's contract.
 */
import { dirname, join, normalize } from "node:path"
import {
  decodeManifest,
  importsOf,
  isExcluded,
  isTestPath,
  isTypeScript,
  type Manifest,
  type Repo,
  type Violation
} from "../Repo.ts"
import { packageName } from "./Dependencies.ts"

/** Every codec, by package. A new codec file joins this list. */
export const codecFiles: ReadonlyArray<string> = [
  "packages/bacnet/src/Apdu.ts",
  "packages/bacnet/src/Bvlc.ts",
  "packages/bacnet/src/BvlcSc.ts",
  "packages/bacnet/src/Encoding.ts",
  "packages/bacnet/src/Enums.ts",
  "packages/bacnet/src/Frame.ts",
  "packages/bacnet/src/Npdu.ts",
  "packages/bacnet/src/Services.ts",
  "packages/bacnet/src/WebSocketCodec.ts",
  "packages/modbus/src/Frame.ts",
  "packages/modbus/src/Plan.ts",
  "packages/mqtt/src/Codec.ts",
  "packages/mqtt/src/Packet.ts"
]

/** What a codec may import besides other codecs. */
const codecImports = new Set(["effect", "effect/net/NetAddress", "@ot-gateway/core"])

export const codecPurity = (repo: Repo): ReadonlyArray<Violation> => {
  const violations: Array<Violation> = []
  const codecs = new Set(codecFiles)
  for (const file of codecFiles) {
    const text = repo.read(file)
    if (text === undefined) {
      violations.push({
        rule: "R2.1",
        file,
        message: "listed as a codec in tools/rules/src/checks/Boundaries.ts but missing: update the list"
      })
      continue
    }
    for (const { line, specifier } of importsOf(text)) {
      const allowed = specifier.startsWith(".")
        ? codecs.has(normalize(join(dirname(file), specifier)))
        : codecImports.has(specifier)
      if (!allowed) {
        violations.push({
          rule: "R2.1",
          file,
          line,
          message: `a codec imports ${specifier}: codecs import only effect, @ot-gateway/core and other codecs`
        })
      }
    }
  }
  return violations
}

const workspaceRoot = /^((?:packages|apps|tools)\/[^/]+)\//

export const workspaceImports = (repo: Repo): ReadonlyArray<Violation> => {
  const manifests = new Map<string, Manifest>()
  const byName = new Map<string, Manifest>()
  for (const path of repo.files) {
    const match = /^((?:packages|apps|tools)\/[^/]+)\/package\.json$/.exec(path)
    const text = match ? repo.read(path) : undefined
    if (match?.[1] === undefined || text === undefined) continue
    const manifest = decodeManifest(text)
    manifests.set(match[1], manifest)
    if (manifest.name !== undefined) byName.set(manifest.name, manifest)
  }

  const violations: Array<Violation> = []
  for (const file of repo.files) {
    const root = workspaceRoot.exec(file)?.[1]
    if (root === undefined || !isTypeScript(file) || isExcluded(file)) continue
    const own = manifests.get(root)
    const text = own === undefined ? undefined : repo.read(file)
    if (own === undefined || text === undefined) continue
    const test = isTestPath(file)
    for (const { line, specifier } of importsOf(text)) {
      if (specifier.startsWith(".")) {
        const target = normalize(join(dirname(file), specifier))
        if (!target.startsWith(`${root}/`)) {
          violations.push({
            rule: "R2.2",
            file,
            line,
            message: `${specifier} leaves ${root}: import the other package by its name`
          })
        }
        continue
      }
      if (!specifier.startsWith("@ot-gateway/")) continue
      const name = packageName(specifier)
      if (name === own.name) continue
      const listed = own.dependencies?.[name] !== undefined || (test && own.devDependencies?.[name] !== undefined)
      if (!listed) {
        violations.push({
          rule: "R2.2",
          file,
          line,
          message: `imports ${name}, which ${root}/package.json does not list in ${test ? "dependencies or devDependencies" : "dependencies"}`
        })
        continue
      }
      const target = byName.get(name)
      const entry = `.${specifier.slice(name.length)}`
      const exported =
        target?.exports === undefined ||
        (typeof target.exports === "string" ? entry === "." : target.exports[entry] !== undefined)
      if (!exported) {
        violations.push({
          rule: "R2.2",
          file,
          line,
          message: `${specifier} is not an entry ${name} exports: use its front door`
        })
      }
    }
  }
  return violations
}
