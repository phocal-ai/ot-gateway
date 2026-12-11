import { describe, expect, it } from "@effect/vitest"
import { codecPurity, workspaceImports } from "../src/checks/Boundaries.ts"
import { referenceRepos, runtimeDependencies } from "../src/checks/Dependencies.ts"
import { hashTerm, publicSurface, termsFile } from "../src/checks/PublicSurface.ts"
import { baselineFile, nextBaseline, testSleeps } from "../src/checks/TestSleeps.ts"
import { wallClock } from "../src/checks/WallClock.ts"
import { importsOf, memoryRepo } from "../src/Repo.ts"

const rules = (violations: ReadonlyArray<{ rule: string; file: string; line?: number }>) =>
  violations.map(({ file, line, rule }) => `${rule} ${file}${line === undefined ? "" : `:${line}`}`)

describe("importsOf", () => {
  it("finds imports, re-exports and dynamic imports, not strings or comments", () => {
    const text = [
      'import { Effect } from "effect"',
      "import {",
      "  a",
      '} from "./a.ts"',
      'export * from "./b.ts"',
      'const lazy = import("node:fs")',
      '// import { x } from "nope"',
      'const keys = new Set(["from", "to"])',
      "/*",
      ' import { y } from "nope-either"',
      "*/"
    ].join("\n")
    expect(importsOf(text).map(({ specifier }) => specifier)).toEqual(["effect", "./a.ts", "./b.ts", "node:fs"])
  })
})

describe("R3.1 wall-clock", () => {
  it("refuses wall time and real timers in a package, not in its tests, comments or the CLI", () => {
    const repo = memoryRepo({
      "packages/core/src/Tick.ts":
        "const a = Date.now()\n// Date.now() in a comment\nconst b = yield* Clock.currentTimeMillis",
      "packages/mqtt/src/Client.ts": "setTimeout(() => {}, 5)\nconst c = new Date(0)\nsocket.setTimeout(5)",
      "packages/core/test/Tick.test.ts": "const a = Date.now()",
      "apps/gateway/src/Cli.ts": "const now = Date.now()"
    })
    expect(rules(wallClock(repo))).toEqual(["R3.1 packages/core/src/Tick.ts:1", "R3.1 packages/mqtt/src/Client.ts:1"])
  })
})

describe("R1.2 runtime-deps", () => {
  it("allows Effect and our own packages on the Pi, and React only in the static sites", () => {
    const repo = memoryRepo({
      "packages/core/package.json": JSON.stringify({ dependencies: { effect: "4", "left-pad": "1" } }),
      "apps/gateway/package.json": JSON.stringify({ dependencies: { "@effect/sql-sqlite-node": "4" } }),
      "apps/web/package.json": JSON.stringify({ dependencies: { react: "19" } }),
      "packages/core/src/A.ts":
        'import { x } from "left-pad"\nimport { readFileSync } from "node:fs"\nimport * as os from "os"',
      "packages/core/test/A.test.ts": 'import { fc } from "fast-check"'
    })
    expect(rules(runtimeDependencies(repo))).toEqual([
      "R1.2 packages/core/package.json",
      "R1.2 packages/core/src/A.ts:1"
    ])
  })
})

describe("R1.6 reference-repos", () => {
  it("refuses an import from repos/", () => {
    const repo = memoryRepo({
      "packages/core/src/A.ts": 'import { x } from "../../../repos/effect/packages/effect/src/index.ts"',
      "repos/effect/a.ts": 'import { y } from "../repos/b.ts"'
    })
    expect(rules(referenceRepos(repo))).toEqual(["R1.6 packages/core/src/A.ts:1"])
  })
})

describe("R2.1 codec-purity", () => {
  it("lets a codec import effect, core and other codecs only", () => {
    const repo = memoryRepo({
      "packages/mqtt/src/Codec.ts": 'import { Schema } from "effect"',
      "packages/mqtt/src/Packet.ts":
        'import { Result } from "effect"\nimport { x } from "./Codec.ts"\nimport * as Socket from "effect/socket/Socket"\nimport { y } from "./Client.ts"'
    })
    const found = rules(codecPurity(repo)).filter((line) => line.includes("mqtt"))
    expect(found).toEqual(["R2.1 packages/mqtt/src/Packet.ts:3", "R2.1 packages/mqtt/src/Packet.ts:4"])
  })

  it("names a listed codec that is gone", () => {
    expect(rules(codecPurity(memoryRepo({}))).length).toBeGreaterThan(0)
  })
})

describe("R2.2 workspace-imports", () => {
  const manifests = {
    "packages/core/package.json": JSON.stringify({
      name: "@ot-gateway/core",
      exports: { ".": "./src/index.ts", "./Contract": "./src/Contract.ts" }
    }),
    "packages/api/package.json": JSON.stringify({
      name: "@ot-gateway/api",
      exports: { ".": "./src/index.ts" },
      dependencies: { "@ot-gateway/core": "workspace:*" }
    }),
    "apps/web/package.json": JSON.stringify({
      name: "@ot-gateway/web",
      dependencies: { "@ot-gateway/api": "workspace:*" },
      devDependencies: { "@ot-gateway/core": "workspace:*" }
    })
  }

  it("allows listed packages through their exports", () => {
    const repo = memoryRepo({
      ...manifests,
      "packages/api/src/Status.ts": 'import { x } from "@ot-gateway/core/Contract"\nimport { y } from "./Units.ts"',
      "apps/web/src/page.tsx": 'import { Status } from "@ot-gateway/api"',
      "apps/web/test/page.test.ts": 'import { z } from "@ot-gateway/core"'
    })
    expect(workspaceImports(repo)).toEqual([])
  })

  it("refuses an unlisted package, an entry it does not export and a path out of the package", () => {
    const repo = memoryRepo({
      ...manifests,
      "packages/core/src/A.ts": 'import { x } from "@ot-gateway/api"',
      "packages/api/src/B.ts": 'import { y } from "@ot-gateway/core/src/Point.ts"',
      "packages/api/src/C.ts": 'import { z } from "../../core/src/Point.ts"',
      "apps/web/src/page.tsx": 'import { w } from "@ot-gateway/core"'
    })
    expect(rules(workspaceImports(repo))).toEqual([
      "R2.2 apps/web/src/page.tsx:1",
      "R2.2 packages/api/src/B.ts:1",
      "R2.2 packages/api/src/C.ts:1",
      "R2.2 packages/core/src/A.ts:1"
    ])
  })
})

describe("R8 public-surface", () => {
  const terms = JSON.stringify({ sha256: [hashTerm("Acme"), hashTerm("big corp")] })

  it("finds a listed term as a whole word, in any case, also as two words", () => {
    const repo = memoryRepo({
      [termsFile]: terms,
      "README.md": "Works with ACME controllers.\nAcmeless is fine.\nBuilt for Big-Corp.",
      "profiles/acme-meter.json": '{ "vendor": "Acme" }'
    })
    expect(rules(publicSurface(repo))).toEqual(["R8.1 README.md:1", "R8.1 README.md:3"])
  })

  it("refuses personal home folders and emails outside test fixtures", () => {
    const repo = memoryRepo({
      "docs/a.md": "/Users/jane/x, /home/pi/x, /Users/example/x, jane@gmail.com, a@example.com, b@site.example",
      "apps/site/app/page.tsx": 'import { Flow } from "./home/flow.tsx"',
      "apps/gateway/test/Report.test.ts": "/home/anna, anna@gmail.com"
    })
    expect(rules(publicSurface(repo))).toEqual(["R8.2 docs/a.md:1", "R8.2 docs/a.md:1"])
  })
})

describe("R9.3 test-sleeps", () => {
  const sleepy = "await new Promise((r) => setTimeout(r, 5))\n"

  it("passes at the baseline and names the file that grew", () => {
    const baseline = JSON.stringify({ total: 1, files: { "apps/gateway/test/A.test.ts": 1 } })
    expect(testSleeps(memoryRepo({ [baselineFile]: baseline, "apps/gateway/test/A.test.ts": sleepy }))).toEqual([])
    const grown = memoryRepo({
      [baselineFile]: baseline,
      "apps/gateway/test/A.test.ts": sleepy,
      "packages/core/test/B.test.ts": `${sleepy}socket.setTimeout(5)\nyield* Effect.sleep("1 second")`
    })
    expect(rules(testSleeps(grown))).toEqual(["R9.3 packages/core/test/B.test.ts"])
    expect(nextBaseline(grown)).toBeUndefined()
  })

  it("asks for a write when the sleeps went down, and writes the lower count", () => {
    const repo = memoryRepo({
      [baselineFile]: JSON.stringify({ total: 2, files: { "apps/gateway/test/A.test.ts": 2 } }),
      "apps/gateway/test/A.test.ts": sleepy
    })
    expect(rules(testSleeps(repo))).toEqual(["R9.3 apps/gateway/test/A.test.ts"])
    expect(JSON.parse(nextBaseline(repo) ?? "{}")).toEqual({ total: 1, files: { "apps/gateway/test/A.test.ts": 1 } })
  })
})

describe("review findings", () => {
  it("R3.1 sees timers through globalThis and node:timers, and a bare Date()", () => {
    const repo = memoryRepo({
      "packages/core/src/A.ts": [
        "globalThis.setTimeout(f, 5)",
        "const s = Date()",
        'import { setTimeout as sleep } from "node:timers/promises"',
        "const d = new Date(ts)"
      ].join("\n")
    })
    expect(rules(wallClock(repo))).toEqual([
      "R3.1 packages/core/src/A.ts:1",
      "R3.1 packages/core/src/A.ts:2",
      "R3.1 packages/core/src/A.ts:3"
    ])
  })

  it("R9.3 refuses a new sleep in one file even when another file lost more", () => {
    const repo = memoryRepo({
      [baselineFile]: JSON.stringify({ total: 3, files: { "apps/gateway/test/A.test.ts": 3 } }),
      "apps/gateway/test/A.test.ts": "setTimeout(r, 1)\n",
      "apps/gateway/test/B.test.ts": "globalThis.setTimeout(r, 1)\n"
    })
    expect(rules(testSleeps(repo))).toEqual(["R9.3 apps/gateway/test/B.test.ts"])
    expect(nextBaseline(repo)).toBeUndefined()
  })

  it("R8.2 skips URLs, git remotes and commit trailers", () => {
    const repo = memoryRepo({
      "docs/a.md": [
        "https://site.example.com/home/install",
        "git clone git@github.com:org/repo.git",
        "mqtt://user:secret@broker.lan.io:1883",
        "Co-Authored-By: Claude <noreply@anthropic.com>",
        "someone@anthropic.com"
      ].join("\n")
    })
    expect(rules(publicSurface(repo))).toEqual(["R8.2 docs/a.md:5"])
  })

  it("R2.2 reads conditional exports", () => {
    const repo = memoryRepo({
      "packages/core/package.json": JSON.stringify({
        name: "@ot-gateway/core",
        exports: { ".": { types: "./src/index.ts", default: "./src/index.ts" } }
      }),
      "packages/api/package.json": JSON.stringify({
        name: "@ot-gateway/api",
        dependencies: { "@ot-gateway/core": "workspace:*" }
      }),
      "packages/api/src/A.ts": 'import { x } from "@ot-gateway/core"'
    })
    expect(workspaceImports(repo)).toEqual([])
  })
})

describe("R9.6 platform-tests", () => {
  it("asks for a platform branch's tests, and refuses a listed file that is gone", async () => {
    const { platformTests, platformTestsFile } = await import("../src/checks/PlatformTests.ts")
    const repo = memoryRepo({
      [platformTestsFile]: JSON.stringify({
        files: { "apps/gateway/src/Folder.ts": ["apps/gateway/test/Folder.test.ts", "apps/gateway/test/Gone.test.ts"] }
      }),
      "apps/gateway/src/Folder.ts": 'if (platform === "darwin") {}',
      "apps/gateway/test/Folder.test.ts": "",
      "apps/gateway/src/Networks.ts": "// process.platform in a comment\nconst all = networkInterfaces()",
      "packages/core/src/A.ts": "const a = 1"
    })
    expect(rules(platformTests(repo))).toEqual(["R9.6 apps/gateway/src/Networks.ts:2", `R9.6 ${platformTestsFile}`])
  })
})

describe("R9.6 platform branches", () => {
  it("sees win32, os.platform() and platform imported from node:os", async () => {
    const { platformTests } = await import("../src/checks/PlatformTests.ts")
    const repo = memoryRepo({
      "apps/gateway/src/A.ts": 'if (options.platform === "win32") {}',
      "apps/gateway/src/B.ts": 'import { arch, platform } from "node:os"',
      "packages/core/src/C.ts": "const p = os.platform()",
      "packages/core/src/D.ts": "const platform = config.platform"
    })
    expect(rules(platformTests(repo))).toEqual([
      "R9.6 apps/gateway/src/A.ts:1",
      "R9.6 apps/gateway/src/B.ts:1",
      "R9.6 packages/core/src/C.ts:1"
    ])
  })
})
