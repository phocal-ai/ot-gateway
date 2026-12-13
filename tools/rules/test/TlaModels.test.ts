import { describe, expect, it } from "@effect/vitest"
import {
  checkScript,
  claudeRule,
  configChecks,
  docsPage,
  docsTables,
  hashRegions,
  type Model,
  modelsFile,
  modelsReadme,
  regionsOf,
  tlaModels,
  verdictsOf,
  writeTlaModels
} from "../src/checks/TlaModels.ts"
import { memoryRepo } from "../src/Repo.ts"

const rules = (violations: ReadonlyArray<{ rule: string; file: string; line?: number; message: string }>) =>
  violations.map(({ file, line, rule }) => `${rule} ${file}${line === undefined ? "" : `:${line}`}`)

const source = [
  "const a = 1",
  "// tla:queue begin (the drainer)",
  "  const floor = 0",
  "",
  "  const batch = []",
  "// tla:queue end",
  "const b = 2"
].join("\n")

const spec = ["---- MODULE Queue ----", "NoLoss == TRUE", "Ordered(x) == TRUE", "TypeOK == TRUE", "===="].join("\n")

const model = (sourcesHash: string, overrides: Partial<Model> = {}): Model => ({
  name: "queue",
  folder: "test/tla/queue",
  spec: "Queue.tla",
  guarantee: "Nothing is lost.",
  sources: [{ file: "packages/q/src/Queue.ts", sourcesHash }],
  invariants: [
    { name: "NoLoss", rule: "Nothing is lost.", checkedInCode: ["packages/q/test/Queue.test.ts"] },
    { name: "NoDeadlock", rule: "Always a next step.", checkedInCode: [], notCheckedInCode: "Only in the model." }
  ],
  ...overrides
})

const hash = hashRegions(regionsOf(source).regions)

/** A repository where every part agrees; each test breaks one. */
const files = (models: ReadonlyArray<Model> = [model(hash)]): Record<string, string> => {
  const base: Record<string, string> = {
    [modelsFile]: JSON.stringify({ models }, null, 2),
    [checkScript]: [
      "verdicts='",
      "queue Queue queue -",
      "queue Queue queue-mutation-drop NoLoss",
      "queue Queue queue-mutation-stuck deadlock",
      "'"
    ].join("\n"),
    [modelsReadme]: "| Folder | What |\n| --- | --- |\n| `queue/` | the queue |",
    "test/tla/queue/Queue.tla": spec,
    "test/tla/queue/queue.cfg": "SPECIFICATION Spec\nINVARIANTS TypeOK\n  NoLoss \\* the rule\nCHECK_DEADLOCK TRUE",
    "test/tla/queue/queue-mutation-drop.cfg": "INVARIANTS TypeOK NoLoss",
    "test/tla/queue/queue-mutation-stuck.cfg": "INVARIANT TypeOK",
    "packages/q/src/Queue.ts": source,
    "packages/q/test/Queue.test.ts": "",
    [claudeRule]: '---\ndescription: x\npaths:\n  - "packages/q/src/Queue.ts"\n---\n\nRead the model.',
    [docsPage]: ""
  }
  const page = ["# How it is verified", ""]
  for (const [heading, table] of docsTables(models)) page.push(heading, "", "Some words.", "", table, "")
  base[docsPage] = page.join("\n")
  return base
}

describe("R9.7, R9.8 tla-models", () => {
  it("passes when the map, the anchors, the configs and the page agree", () => {
    expect(tlaModels(memoryRepo(files()))).toEqual([])
  })

  it("hashes trimmed lines without blanks, so formatting alone does not count as a change", () => {
    const reindented = source.replace("  const floor = 0", "const floor = 0").replace("\n\n", "\n\n\n")
    expect(hashRegions(regionsOf(reindented).regions)).toBe(hash)
    const changed = source.replace("const floor = 0", "const floor = 1")
    expect(hashRegions(regionsOf(changed).regions)).not.toBe(hash)
  })

  it("names the file, the lines and the model to read again when anchored code changed", () => {
    const repo = memoryRepo({ ...files(), "packages/q/src/Queue.ts": source.replace("floor = 0", "floor = 1") })
    const [violation, ...rest] = tlaModels(repo)
    expect(rest).toEqual([])
    expect(violation).toMatchObject({ rule: "R9.8", file: "packages/q/src/Queue.ts" })
    expect(violation?.message).toContain("lines 2-6")
    expect(violation?.message).toContain("test/tla/queue/Queue.tla")
    expect(violation?.message).toContain("pnpm rules --write")
  })

  it("refuses unpaired, malformed and unmapped anchors, and a mapped file without its anchors", () => {
    const repo = memoryRepo({
      ...files(),
      "packages/q/src/Queue.ts": "const a = 1",
      "packages/q/src/Other.ts": [
        "// tla:queue begin",
        "// tla:queue begin",
        "// tla:ghost begin",
        "// tla:ghost end",
        "// tla: queue start",
        "// tla:never begin"
      ].join("\n"),
      "packages/q/README.md": "```ts\n// tla:example begin\n```"
    })
    expect(rules(tlaModels(repo))).toEqual([
      "R9.8 packages/q/src/Other.ts:2",
      "R9.8 packages/q/src/Other.ts:5",
      "R9.8 packages/q/src/Other.ts:1",
      "R9.8 packages/q/src/Other.ts:6",
      "R9.8 packages/q/src/Other.ts:3",
      "R9.8 packages/q/src/Queue.ts"
    ])
  })

  it("asks for a map entry, a README row, a planted bug and a verdict per config of a new model", () => {
    const repo = memoryRepo({ ...files(), "test/tla/lease/Lease.tla": "Safe == TRUE", "test/tla/lease/lease.cfg": "" })
    expect(rules(tlaModels(repo))).toEqual([
      "R9.7 test/tla/lease",
      "R9.7 test/tla/lease",
      "R9.7 test/tla/lease",
      "R9.7 test/tla/lease/lease.cfg"
    ])
  })

  it("refuses a verdict for a config that is gone", () => {
    const base = files()
    const script = (base[checkScript] ?? "").replace("\n'", "\nqueue Queue queue-gone NoLoss\n'")
    const repo = memoryRepo({ ...base, [checkScript]: script })
    expect(rules(tlaModels(repo))).toEqual([`R9.7 ${checkScript}`])
  })

  it("holds the map's rules to the spec, the passing config and the planted bugs", () => {
    const repo = memoryRepo({
      ...files([
        model(hash, {
          invariants: [
            ...model(hash).invariants,
            { name: "Ordered", rule: "In order.", checkedInCode: [] },
            { name: "Ghost", rule: "Not in the spec.", checkedInCode: ["packages/q/test/Gone.test.ts"] }
          ]
        })
      ]),
      "test/tla/queue/queue.cfg": "INVARIANTS TypeOK NoLoss Extra\nCHECK_DEADLOCK FALSE"
    })
    expect(tlaModels(repo).map(({ message }) => message)).toEqual([
      "queue: no planted bug breaks Ordered; add a *-mutation-*.cfg for it",
      "queue: Ordered names no check on the code and no reason why",
      "queue: Ghost is not defined in Queue.tla",
      "queue: no planted bug breaks Ghost; add a *-mutation-*.cfg for it",
      "queue: Ghost names packages/q/test/Gone.test.ts, which does not exist",
      "checks Extra, which test/tla/models.json does not name",
      "passes without checking NoDeadlock",
      "passes without checking Ordered",
      "passes without checking Ghost"
    ])
  })

  it("counts only a planted bug as breaking a rule, not a known gap", () => {
    const base = files()
    const repo = memoryRepo({
      ...base,
      [checkScript]: [
        "verdicts='",
        "queue Queue queue -",
        "queue Queue queue-gap-crash NoLoss",
        "queue Queue queue-mutation-stuck deadlock",
        "'"
      ].join("\n"),
      "test/tla/queue/queue-gap-crash.cfg": "INVARIANTS TypeOK NoLoss"
    })
    expect(tlaModels(repo).map(({ message }) => message)).toEqual([
      "a config with no verdict line in test/tla/check.sh",
      "queue: no planted bug breaks NoLoss; add a *-mutation-*.cfg for it"
    ])
  })

  it("keeps .claude/rules/tla.md's paths equal to the mapped files", () => {
    const repo = memoryRepo({ ...files(), [claudeRule]: '---\npaths:\n  - "packages/q/src/Old.ts"\n---\n' })
    expect(tlaModels(repo).map(({ message }) => message)).toEqual([
      "paths: lacks packages/q/src/Queue.ts",
      "paths: lists packages/q/src/Old.ts, no model's"
    ])
  })

  it("refuses a docs table that is not the map's, and accepts one padded differently", () => {
    const base = files()
    const page = base[docsPage] ?? ""
    const repadded = page.replace("| Model ", "|   Model   ")
    expect(tlaModels(memoryRepo({ ...base, [docsPage]: repadded }))).toEqual([])
    const stale = page.replace("Nothing is lost. |", "Something is lost. |")
    expect(rules(tlaModels(memoryRepo({ ...base, [docsPage]: stale })))).toEqual([`R10.3 ${docsPage}:7`])
  })

  it("writes the hashes and the tables, keeping the map's formatting", () => {
    const base = files([model("old")])
    const stalePage = (base[docsPage] ?? "").replace("Nothing is lost. |", "Something is lost. |")
    const repo = memoryRepo({ ...base, [docsPage]: stalePage })
    const written = Object.fromEntries(writeTlaModels(repo))
    expect(written[modelsFile]).toBe(base[modelsFile]?.replace('"old"', `"${hash}"`))
    expect(written[docsPage]).toBe(base[docsPage])
    expect(tlaModels(memoryRepo({ ...base, ...written }))).toEqual([])
  })
})

describe("pnpm rules --write", () => {
  it("writes each source's hash into its own entry, also when two share an old empty one", () => {
    const two = model("", {
      sources: [
        { file: "packages/q/src/Bare.ts", sourcesHash: "" },
        { file: "packages/q/src/Queue.ts", sourcesHash: "" }
      ]
    })
    const repo = memoryRepo({ ...files([two]), "packages/q/src/Bare.ts": "const nothing = 0" })
    const written = Object.fromEntries(writeTlaModels(repo))
    const map = JSON.parse(written[modelsFile] ?? "{}")
    expect(map.models[0].sources).toEqual([
      { file: "packages/q/src/Bare.ts", sourcesHash: "" },
      { file: "packages/q/src/Queue.ts", sourcesHash: hash }
    ])
  })
})

describe("check.sh and TLC configs", () => {
  it("reads the verdict lines between verdicts=' and the closing quote", () => {
    const script = "x=1\nverdicts='\na A a -\n\nb B b-mutation-x Rule deep\n'\necho '$x'"
    expect(verdictsOf(script)).toEqual([
      { folder: "a", spec: "A", config: "a", expect: "-" },
      { folder: "b", spec: "B", config: "b-mutation-x", expect: "Rule" }
    ])
  })

  it("reads a config's invariants across lines, without comments, and whether it checks for deadlock", () => {
    const cfg = "\\* NotThis\n(* Nor\nThis *)\nINVARIANTS A\n  B \\* comment\nINVARIANT C\nCONSTANTS N = 3\n"
    expect(configChecks(cfg)).toEqual({ invariants: ["A", "B", "C"], deadlock: true })
    expect(configChecks("CHECK_DEADLOCK FALSE").deadlock).toBe(false)
  })
})
