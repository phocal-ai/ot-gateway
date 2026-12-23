/**
 * `ot-gateway report`: what a public issue must not carry is replaced, the same bug has the same fingerprint on
 * another site, and nothing is filed without the user's yes.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { describe, expect, it } from "@effect/vitest"
import { GatewayConfig } from "@ot-gateway/core"
import { Effect, FileSystem, Layer, Option, Schema } from "effect"
import { join } from "node:path"
import {
  commandWords,
  draftReport,
  fingerprintIn,
  fingerprintOf,
  formatDraft,
  GhTimedOut,
  formatSend,
  type GhResult,
  GitHub,
  identifiersOf,
  type IssueRef,
  issueLink,
  MAX_REPORT_LENGTH,
  newNumbers,
  parseDraft,
  publicText,
  ReportFailed,
  reportFileName,
  reportsWith,
  sendReport,
  textDigest
} from "../src/Report.ts"

const site = {
  site: "acme-vienna",
  building: "tower-b",
  id: "pi-roof",
  mqtt: {
    url: "mqtts://mqtt.acme-corp.example:8883",
    username: "acme-gateway",
    passwordEnv: "REPORT_TEST_PASSWORD"
  },
  devices: [
    {
      protocol: "modbus-tcp",
      id: "meter",
      host: "plc7.acme.lan",
      unitId: 1,
      points: [
        { id: "energy", name: "Tenant Huber energy", table: "input", address: 100, dataType: "float64" },
        { id: "t1", name: "t1", table: "input", address: 2, dataType: "int16" }
      ]
    },
    {
      protocol: "modbus-tcp",
      id: "meter-2",
      host: "192.168.10.41",
      unitId: 1,
      points: [{ id: "energy", name: "Shop energy", table: "input", address: 100, dataType: "float64" }]
    }
  ]
}

const siteConfig = Schema.decodeUnknownSync(GatewayConfig)(site)
const machine = { hostname: "acme-pi-04", home: "/home/lukas" }
const options = { identifiers: identifiersOf(siteConfig), secrets: ["s3cret-pw"], machine }

describe("publicText", () => {
  it("replaces the config's names by placeholders, the same device by the same one, and not inside longer ids", () => {
    const { text, replaced } = publicText(
      "read meter/energy failed, meter-2/energy did not; kilometer and meter_x stay. Topic acme-vienna/tower-b/meter/energy, gateway pi-roof, tenant huber energy",
      options
    )
    expect(text).toBe(
      "read device-1/point-1 failed, device-2/point-1 did not; kilometer and meter_x stay. Topic site-1/building-1/device-1/point-1, gateway gateway-1, point-1"
    )
    expect(replaced).toMatchObject({ device: 3, site: 1, building: 1, gateway: 1 })
  })

  it("replaces the levels of a topic prefix of its own, which name the site in words of its own", () => {
    const prefixed = Schema.decodeUnknownSync(GatewayConfig)({ ...site, topicPrefix: "acme-corp/{site}-{building}/ot" })
    const { text } = publicText(`no value on acme-corp/${prefixed.site}-${prefixed.building}/ot/x`, {
      identifiers: identifiersOf(prefixed)
    })
    expect(text).not.toContain("acme-corp")
    expect(text).not.toContain(prefixed.site)
  })

  it("replaces equipment, descriptions and the broker certificate's name", () => {
    const [meter] = site.devices
    const named = Schema.decodeUnknownSync(GatewayConfig)({
      ...site,
      mqtt: { ...site.mqtt, tls: { serverName: "broker.acme.internal" } },
      devices: [
        {
          ...meter,
          equipment: [{ id: "huber-boiler", name: "Boiler of Huber" }],
          points: [{ ...meter?.points[0], equip: "huber-boiler", description: "Cellar of Huber" }]
        }
      ]
    })
    const { text } = publicText(
      "the boiler of huber (huber-boiler), cellar of Huber, does not answer; broker.acme.internal is not in the certificate",
      { identifiers: identifiersOf(named) }
    )
    expect(text).not.toMatch(/huber|acme/i)
  })

  it("leaves a two-letter id and the default gateway id, which would match too much", () => {
    expect(publicText("t1 on main", options).text).toBe("t1 on main")
    expect(identifiersOf(Schema.decodeUnknownSync(GatewayConfig)({ ...site, id: "main" }))).not.toContainEqual(
      expect.objectContaining({ kind: "gateway" })
    )
  })

  it("replaces addresses, the same address by the same placeholder, and keeps loopback and versions", () => {
    const { text } = publicText(
      "192.168.10.41:502 then 10.0.0.7, again 192.168.10.41; 127.0.0.1:5020 and 0.0.0.0 stay, v0.17.3 and Linux 6.18.44 too. MAC 00:1A:2b:3C:4D:5E, fe80::1ff:fe23:4567:890a, at 14:21:03",
      options
    )
    expect(text).toBe(
      "ip-1:502 then ip-2, again ip-1; 127.0.0.1:5020 and 0.0.0.0 stay, v0.17.3 and Linux 6.18.44 too. MAC mac-1, ip-3, at 14:21:03"
    )
  })

  it("replaces host names: the config's, this machine's and any other URL's, but not GitHub's", () => {
    const { text } = publicText(
      "plc7.acme.lan:502 via mqtts://gw:pw@mqtt.acme-corp.example:8883 on acme-pi-04; http://scada.other.example/x; https://github.com/phocal-ai/ot-gateway/issues/1 and mqtt://localhost:1883",
      options
    )
    expect(text).toBe(
      "host-2:502 via mqtts://[redacted]@host-1:8883 on this-machine; http://host-3/x; https://github.com/phocal-ai/ot-gateway/issues/1 and mqtt://localhost:1883"
    )
  })

  it("shortens a stack frame under the home folder, a file: URL too", () => {
    const { text } = publicText(
      "at run (file:///home/lukas/clients/big-bank/node_modules/ot-gateway/dist/main.mjs:1:2)",
      { ...options, machine: { hostname: "laptop", home: "/home/lukas" } }
    )
    expect(text).toBe("at run (file://~/…/dist/main.mjs:1:2)")
  })

  it("replaces secrets, the broker login, e-mail addresses and home folders", () => {
    const { text, replaced } = publicText(
      "login acme-gateway with s3cret-pw, ask j.huber@acme-corp.example; /home/lukas/clients/big-bank/data/buffer.sqlite, /Users/anna/x and C:\\Users\\Anna\\x",
      options
    )
    expect(text).toBe(
      "login broker-login with [redacted], ask email; ~/…/data/buffer.sqlite, /Users/user/… and C:\\Users\\user\\…"
    )
    expect(replaced).toMatchObject({ secret: 1, login: 1, email: 1, home: 3 })
  })

  it("changes nothing on a second pass, and numbers a new address after the ones the text has", () => {
    const first = publicText("meter at 192.168.10.41 and 10.0.0.7 via mqtt://broker.x.example, /home/anna/a", options)
    const second = publicText(first.text, options)
    expect(second.text).toBe(first.text)
    expect(second.replaced).toEqual({})
    expect(publicText(`${first.text} and 172.16.0.9`, options).text).toContain("and ip-3")
  })

  it("keeps a frame's bytes and a version, which only look like addresses", () => {
    const { text } = publicText(
      "response 00:01:00:00:00:05:01:03 is rejected, frame 01-03-02-00-0A-FF too; firmware 2.1.0.14, v1.2.3.4 and 300.1.2.3; from 00-1A-2B-3C-4D-5E at 10.0.0.7",
      options
    )
    expect(text).toBe(
      "response 00:01:00:00:00:05:01:03 is rejected, frame 01-03-02-00-0A-FF too; firmware 2.1.0.14, v1.2.3.4 and 300.1.2.3; from mac-1 at ip-1"
    )
  })

  it("shares one numbering over the parts of a report, and numbers an unknown host after the config's", () => {
    const numbers = newNumbers()
    const shared = { ...options, numbers }
    expect(publicText("10.0.0.5 times out", shared).text).toBe("ip-1 times out")
    expect(publicText("probe 10.0.0.9:502 works, 10.0.0.5 does not", shared).text).toBe(
      "probe ip-2:502 works, ip-1 does not"
    )
    // host-1 and host-2 are the config's broker and device, also where this text names neither.
    expect(publicText("http://scada.other.example/x", shared).text).toBe("http://host-3/x")
  })

  it("leaves the tool's own name when the machine is called like it, and a point called like a command", () => {
    expect(publicText("ot-gateway read x", { machine: { hostname: "ot-gateway", home: "/root" } }).text).toBe(
      "ot-gateway read x"
    )
    const named = Schema.decodeUnknownSync(GatewayConfig)({
      ...site,
      devices: [
        {
          ...site.devices[1],
          points: [{ id: "status", name: "Error", table: "input", address: 1, dataType: "int16" }]
        }
      ]
    })
    expect(identifiersOf(named).filter((each) => each.kind === "point")).toEqual([])
  })

  it("does not let a site named like the tool rewrite the draft's own lines", () => {
    const named = Schema.decodeUnknownSync(GatewayConfig)({ ...site, site: "ot-gateway", building: "report" })
    expect(identifiersOf(named).map((each) => each.kind)).not.toContain("site")
    expect(identifiersOf(named).map((each) => each.kind)).not.toContain("building")
  })
})

describe("fingerprint", () => {
  it("is the same for the same bug on another site, and another for another error", () => {
    const here = fingerprintOf({
      code: "invalid-response",
      command: "pnpm ot-gateway read device-1/point-3 --json",
      error: "invalid response from ip-1:502 after 2000 ms",
      title: "read fails"
    })
    const there = fingerprintOf({
      code: "invalid-response",
      command: "npx ot-gateway@0.17.3 read device-12/point-40",
      error: "Invalid response from ip-7:1502 after 150 ms",
      title: "reading the meter does not work"
    })
    expect(here).toMatch(/^[0-9a-f]{12}$/)
    expect(there).toBe(here)
    expect(
      fingerprintOf({ code: "invalid-response", command: "ot-gateway read x", error: "short frame", title: "t" })
    ).not.toBe(here)
  })

  it("takes the command's own words, without how it was started and its arguments", () => {
    expect(commandWords("pnpm ot-gateway points allow-commands meter/setpoint --min=1")).toBe("points allow-commands")
    expect(commandWords("otg read meter/power")).toBe("read")
    expect(commandWords("docker run ghcr.io/x ot-gateway status --json")).toBe("status")
    expect(commandWords("read meter")).toBe("read")
    expect(commandWords("")).toBe("")
  })

  it("does not change with the arguments, which are the site's", () => {
    expect(fingerprintOf({ code: "timeout", command: "ot-gateway read device-1/point-2", title: "t" })).toBe(
      fingerprintOf({ code: "timeout", command: "ot-gateway read meter/energy --json", title: "t" })
    )
  })

  it("falls back on the title when there is no error", () => {
    expect(fingerprintOf({ title: "Status page shows 3 devices twice" })).toBe(
      fingerprintOf({ title: "status page shows 12 devices  twice" })
    )
  })

  it("finds only the issues whose body carries the marker, and prints their titles without controls", () => {
    const marker = "<!-- ot-gateway-report fingerprint: 0123456789ab -->"
    const issue = { html_url: "https://github.com/x/y/issues/1", state: "open" }
    expect(
      reportsWith("0123456789ab", [
        { ...issue, number: 1, title: "Same bug\u001b[2J", body: `text\n${marker}` },
        { ...issue, number: 2, title: "Names 0123456789ab only", body: "0123456789ab" },
        { ...issue, number: 3, title: "No body", body: null },
        { ...issue, number: 4, title: "Another", body: marker.replace("0123456789ab", "ba9876543210") }
      ])
    ).toEqual([{ number: 1, title: "Same bug[2J", url: issue.html_url, state: "open" }])
  })
})

/** A GitHub that answers from memory and records what `gh` was asked. */
const gitHub = (given: {
  readonly found?: ReadonlyArray<IssueRef>
  readonly searchFails?: boolean
  readonly newest?: string
  /** `gh`'s answers by its first two words (`"timeout"`: it does not finish); no `gh` at all when left out. */
  readonly gh?: Readonly<Record<string, GhResult | "timeout">>
}) => {
  const calls: Array<ReadonlyArray<string>> = []
  const layer = Layer.succeed(
    GitHub,
    GitHub.of({
      searchIssues: () =>
        given.searchFails === true
          ? Effect.fail(new ReportFailed({ code: "report-not-filed", message: "could not search the issues" }))
          : Effect.succeed(given.found ?? []),
      gh: (args) =>
        Effect.suspend(() => {
          calls.push(args)
          const answer = given.gh?.[args.slice(0, 2).join(" ")]
          return answer === "timeout"
            ? Effect.fail(new GhTimedOut({ message: "gh issue create did not finish within 30 s" }))
            : Effect.succeed(Option.fromNullishOr(answer))
        }),
      latestRelease: Effect.succeed(Option.fromNullishOr(given.newest))
    })
  )
  return { layer, calls }
}

const signedIn: GhResult = {
  exitCode: 0,
  stdout: "",
  stderr: "github.com\n  ✓ Logged in to github.com account octo-user (keyring)\n"
}

const folderWithSite = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const folder = yield* fs.makeTempDirectoryScoped()
  yield* fs.writeFileString(join(folder, "ot-gateway.json"), JSON.stringify(site))
  yield* fs.writeFileString(join(folder, "ot-gateway.env"), "REPORT_TEST_PASSWORD=s3cret-pw\n")
  return folder
})

const input = {
  title: "read fails on a float64 input register of meter",
  what: "$ ot-gateway read meter/energy\nerror: invalid response from plc7.acme.lan:502 (192.168.10.41)",
  expected: "A value, as probe reads it",
  steps: "ot-gateway read meter/energy",
  ruledOut: "probe 192.168.10.41 100 reads the register; password s3cret-pw is right",
  command: "ot-gateway read meter/energy",
  code: "invalid-response",
  error: "invalid response from plc7.acme.lan:502",
  model: "Acme PM5000, firmware 1.2",
  device: "meter"
}

const leaks = ["acme", "plc7", "192.168", "s3cret-pw", "Huber", "tower-b", "pi-roof", "lukas"]

describe("report draft", () => {
  it.effect(
    "writes the issue text without the site's names, with versions, the device's protocol and what to settle",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const folder = yield* folderWithSite
        const output = join(folder, "report.md")
        const found = [
          { number: 212, title: "float64 reads fail", url: "https://github.com/x/y/issues/212", state: "open" }
        ]
        const draft = yield* draftReport({
          input,
          config: join(folder, "ot-gateway.json"),
          env: {},
          cli: "ot-gateway",
          output,
          machine
        }).pipe(Effect.provide(gitHub({ found, newest: "v99.0.0" }).layer))
        expect(yield* fs.readFileString(output)).toBe(draft.text)
        for (const leak of leaks) expect(draft.text).not.toContain(leak)
        expect(draft.title).toBe("read fails on a float64 input register of device-1")
        expect(draft.text).toContain("- Command: `ot-gateway read device-1/point-1`")
        expect(draft.text).toContain("- Protocol: modbus-tcp")
        expect(draft.text).toContain("- Vendor and model: Acme PM5000, firmware 1.2")
        expect(draft.text).toContain("## Ruled out")
        expect(fingerprintIn(draft.text)).toBe(draft.fingerprint)
        expect(parseDraft(draft.text)?.title).toBe(draft.title)
        // The code is one explain covers, and the same bug is reported already: both are said before filing.
        expect(draft.warnings.map((warning) => warning.about)).toEqual(["code"])
        expect(draft.existing).toEqual(found)
        expect(draft.next).toBe(`ot-gateway report send ${output} --config ${join(folder, "ot-gateway.json")} --to 212`)
        expect(formatDraft(draft)).toContain("Nothing is filed yet.")
        expect(formatDraft(draft)).toContain("#212 float64 reads fail (open)")
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("says when there is no config to take the names from, and when the search did not answer", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const folder = yield* fs.makeTempDirectoryScoped()
      const draft = yield* draftReport({
        // The code bug says the fault is ours: no warning to rule the site out first.
        input: { title: "crash in status", what: "TypeError at 10.1.2.3", code: "bug" },
        config: join(folder, "ot-gateway.json"),
        env: {},
        cli: "npx ot-gateway",
        output: join(folder, "report.md"),
        machine
      }).pipe(Effect.provide(gitHub({ searchFails: true }).layer))
      expect(draft.text).toContain("TypeError at ip-1")
      expect(draft.warnings.map((warning) => warning.about)).toEqual(["config", "search"])
      expect(draft.existing).toEqual([])
      expect(draft.next).toBe(
        `npx ot-gateway report send ${join(folder, "report.md")} --config ${join(folder, "ot-gateway.json")}`
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("refuses a report without a text, and one longer than an issue takes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const folder = yield* fs.makeTempDirectoryScoped()
      const draft = (what: string) =>
        draftReport({
          input: { title: "crash", what },
          config: join(folder, "ot-gateway.json"),
          env: {},
          cli: "ot-gateway",
          output: join(folder, "report.md"),
          machine
        }).pipe(Effect.provide(gitHub({}).layer), Effect.flip)
      expect((yield* draft("  ")).code).toBe("report-draft-invalid")
      const long = yield* draft("x".repeat(MAX_REPORT_LENGTH))
      expect(long.code).toBe("report-draft-invalid")
      expect(long.message).toContain("more than the 16000")
      expect(yield* fs.exists(join(folder, "report.md"))).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )
})

/** The digest of what `report send` shows for a draft: what the user who read it agrees to. */
const digestOf = (draft: string, config: string) =>
  sendReport({ draft, config, env: {}, yes: false, link: true, cli: "ot-gateway", machine }).pipe(
    Effect.provide(gitHub({}).layer),
    Effect.map((shown) => shown.digest)
  )

describe("report send", () => {
  const drafted = Effect.gen(function* () {
    const folder = yield* folderWithSite
    const output = join(folder, "report.md")
    yield* draftReport({
      input,
      config: join(folder, "ot-gateway.json"),
      env: {},
      cli: "ot-gateway",
      output,
      machine
    }).pipe(Effect.provide(gitHub({}).layer))
    return { folder, output, config: join(folder, "ot-gateway.json") }
  })

  it.effect("files nothing without the user's yes: it says what it would file, where and as whom", () =>
    Effect.gen(function* () {
      const { output, config } = yield* drafted
      const github = gitHub({ gh: { "auth status": signedIn } })
      const result = yield* sendReport({
        draft: output,
        config,
        env: {},
        yes: false,
        link: false,
        cli: "ot-gateway",
        machine
      }).pipe(Effect.provide(github.layer))
      expect(result).toMatchObject({ filed: false, method: "gh", target: "a new issue", account: "octo-user" })
      expect(result.next).toBe(`ot-gateway report send ${output} --config ${config} --yes --digest ${result.digest}`)
      expect(result.digest).toBe(textDigest(result.text))
      expect(result.note).toContain("Not filed")
      expect(github.calls.map((call) => call.slice(0, 2).join(" "))).toEqual(["auth status"])
      expect(formatSend(result)).toContain("## What happened")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("files only the text the user read: another one is shown again", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { output, config } = yield* drafted
      const digest = yield* digestOf(output, config)
      const github = gitHub({ gh: { "auth status": signedIn } })
      const send = (given?: string) =>
        sendReport({
          draft: output,
          config,
          env: {},
          yes: true,
          digest: given,
          link: false,
          cli: "ot-gateway",
          machine
        }).pipe(Effect.provide(github.layer))
      expect(yield* send()).toMatchObject({ filed: false })
      yield* fs.writeFileString(output, `${yield* fs.readFileString(output)}\nOne more line.\n`)
      const changed = yield* send(digest)
      expect(changed).toMatchObject({ filed: false, note: expect.stringContaining("no longer the text") })
      expect(changed.text).toContain("One more line.")
      expect(changed.digest).not.toBe(digest)
      expect(github.calls.map((call) => call.slice(0, 2).join(" "))).toEqual(["auth status", "auth status"])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect(
    "takes the names from a config that is JSON but not valid, and files nothing with one that is not JSON",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const { output, config } = yield* drafted
        yield* fs.writeFileString(
          config,
          JSON.stringify({
            site: "acme-tower",
            nope: 1,
            mqtt: { url: "mqtt://broker.acme.example", passwordEnv: "ACME_SECRET_WORD" },
            devices: [{ id: "boiler-7", points: [{ id: "flow-9", name: "Flow of Dr. Muster" }] }]
          })
        )
        yield* fs.writeFileString(
          output,
          `${yield* fs.readFileString(output)}\nacme-tower boiler-7/flow-9 (Flow of Dr. Muster) broker.acme.example hunter2245\u202e\u001b[8m\n`
        )
        const send = (yes: boolean) =>
          sendReport({
            draft: output,
            config,
            env: { ACME_SECRET_WORD: "hunter2245" },
            yes,
            link: true,
            cli: "ot-gateway",
            machine
          }).pipe(Effect.provide(gitHub({}).layer))
        const shown = yield* send(false)
        expect(shown.text).toContain("site-1 name-1/name-2 (name-3) host-1 [redacted][8m\n")
        yield* fs.writeFileString(config, '{ "site": "acme-tower", ')
        for (const yes of [false, true]) {
          expect(yield* Effect.flip(send(yes))).toMatchObject({ code: "report-draft-invalid" })
        }
        expect(publicText("hun\u200bter2", { secrets: ["hunter2"] }).text).toBe("[redacted]")
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("files with gh on a yes, after cleaning what was added to the draft by hand", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { output, config } = yield* drafted
      yield* fs.writeFileString(output, `${yield* fs.readFileString(output)}\nAlso seen on meter-2 at 192.168.10.41.\n`)
      const github = gitHub({
        gh: {
          "auth status": signedIn,
          "issue create": { exitCode: 0, stdout: "https://github.com/phocal-ai/ot-gateway/issues/300\n", stderr: "" }
        }
      })
      const shown = yield* sendReport({
        draft: output,
        config,
        env: {},
        yes: false,
        link: false,
        cli: "ot-gateway",
        machine
      }).pipe(Effect.provide(gitHub({}).layer))
      expect(shown.replaced).toEqual({ device: 1, address: 1 })
      const result = yield* sendReport({
        draft: output,
        config,
        env: {},
        yes: true,
        digest: shown.digest,
        link: false,
        cli: "ot-gateway",
        machine
      }).pipe(Effect.provide(github.layer))
      expect(result).toMatchObject({
        filed: true,
        method: "gh",
        url: "https://github.com/phocal-ai/ot-gateway/issues/300",
        // Replaced when the text was shown, and written to the draft then.
        replaced: {}
      })
      const create = github.calls[1] ?? []
      expect(create.slice(0, 4)).toEqual(["issue", "create", "--repo", "phocal-ai/ot-gateway"])
      expect(create[create.indexOf("--title") + 1]).toBe("read fails on a float64 input register of device-1")
      const body = create[create.indexOf("--body") + 1] ?? ""
      expect(body).toContain("Also seen on device-2 at ip-")
      expect(body).not.toContain("# read fails")
      for (const leak of leaks) expect(body).not.toContain(leak)
      // The file is the text that was filed.
      expect(yield* fs.readFileString(output)).toBe(result.text)
      expect(formatSend(result)).toBe("Filed as a new issue: https://github.com/phocal-ai/ot-gateway/issues/300")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("adds a comment to the issue that reports the same bug", () =>
    Effect.gen(function* () {
      const { output, config } = yield* drafted
      const github = gitHub({
        gh: {
          "auth status": signedIn,
          "issue comment": {
            exitCode: 0,
            stdout: "https://github.com/phocal-ai/ot-gateway/issues/212#c1\n",
            stderr: ""
          }
        }
      })
      const result = yield* sendReport({
        draft: output,
        config,
        env: {},
        to: 212,
        yes: true,
        digest: yield* digestOf(output, config),
        link: false,
        cli: "ot-gateway",
        machine
      }).pipe(Effect.provide(github.layer))
      expect(result).toMatchObject({ filed: true, target: "a comment on #212" })
      expect(github.calls[1]?.slice(0, 3)).toEqual(["issue", "comment", "212"])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("gives a link to the filled-in form when no gh is signed in, and with --link asks gh nothing", () =>
    Effect.gen(function* () {
      const { output, config } = yield* drafted
      const none = gitHub({})
      const result = yield* sendReport({
        draft: output,
        config,
        env: {},
        yes: true,
        digest: yield* digestOf(output, config),
        link: false,
        cli: "ot-gateway",
        machine
      }).pipe(Effect.provide(none.layer))
      expect(result).toMatchObject({ filed: false, method: "link" })
      expect(result.url).toMatch(/^https:\/\/github\.com\/phocal-ai\/ot-gateway\/issues\/new\?title=read%20fails/)
      expect(decodeURIComponent(result.url ?? "")).toContain("## What happened")
      expect(result.note).toContain("Without a GitHub account")
      const signed = gitHub({ gh: { "auth status": signedIn } })
      const linked = yield* sendReport({
        draft: output,
        config,
        env: {},
        to: 212,
        yes: true,
        digest: yield* digestOf(output, config),
        link: true,
        cli: "ot-gateway",
        machine
      }).pipe(Effect.provide(signed.layer))
      expect(linked).toMatchObject({
        filed: false,
        method: "link",
        url: "https://github.com/phocal-ai/ot-gateway/issues/212"
      })
      expect(signed.calls).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("fails with the way out when gh does not file it, and refuses a file that is no draft", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { folder, output, config } = yield* drafted
      const github = gitHub({
        gh: { "auth status": signedIn, "issue create": { exitCode: 1, stdout: "", stderr: "HTTP 403: forbidden\n" } }
      })
      const failed = yield* sendReport({
        draft: output,
        config,
        env: {},
        yes: true,
        digest: yield* digestOf(output, config),
        link: false,
        cli: "ot-gateway",
        machine
      }).pipe(Effect.provide(github.layer), Effect.flip)
      expect(failed).toMatchObject({
        code: "report-not-filed",
        next: `ot-gateway report send ${output} --config ${config} --link`
      })
      expect(failed.message).toContain("HTTP 403: forbidden")
      const other = join(folder, "notes.md")
      yield* fs.writeFileString(other, "# Notes\n\nNot a report.\n")
      const refused = yield* sendReport({
        draft: other,
        config,
        env: {},
        yes: true,
        link: false,
        cli: "ot-gateway",
        machine
      }).pipe(Effect.provide(github.layer), Effect.flip)
      expect(refused.code).toBe("report-draft-invalid")
      const missing = yield* sendReport({
        draft: join(folder, "none.md"),
        config,
        env: {},
        yes: true,
        link: false,
        cli: "ot-gateway",
        machine
      }).pipe(Effect.provide(github.layer), Effect.flip)
      expect(missing.code).toBe("report-draft-invalid")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )
})

describe("a gh that does not finish", () => {
  it.effect("is not taken as filed nor as not filed: look first, so the report is not there twice", () =>
    Effect.gen(function* () {
      const folder = yield* folderWithSite
      const output = join(folder, "report.md")
      const config = join(folder, "ot-gateway.json")
      const draft = yield* draftReport({ input, config, env: {}, cli: "ot-gateway", output, machine }).pipe(
        Effect.provide(
          gitHub({
            found: [
              { number: 150, title: "old", url: "https://github.com/x/y/issues/150", state: "closed" },
              { number: 212, title: "new", url: "https://github.com/x/y/issues/212", state: "open" }
            ]
          }).layer
        )
      )
      // The comment goes to the open issue, not the closed one the search lists first.
      expect(draft.next).toContain("--to 212")
      const stuck = yield* sendReport({
        draft: output,
        config,
        env: {},
        yes: true,
        digest: yield* digestOf(output, config),
        link: false,
        cli: "ot-gateway",
        machine
      }).pipe(Effect.provide(gitHub({ gh: { "auth status": signedIn, "issue create": "timeout" } }).layer), Effect.flip)
      expect(stuck.code).toBe("report-unconfirmed")
      expect(stuck.hint).toContain(`issues?q=${draft.fingerprint}`)
      expect(stuck.next).toBeUndefined()
      // A gh that does not say whether it is signed in is not filed with: the link instead.
      const unsure = yield* sendReport({
        draft: output,
        config,
        env: {},
        yes: true,
        digest: yield* digestOf(output, config),
        link: false,
        cli: "ot-gateway",
        machine
      }).pipe(Effect.provide(gitHub({ gh: { "auth status": "timeout" } }).layer))
      expect(unsure).toMatchObject({ filed: false, method: "link" })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )
})

describe("the draft's parts", () => {
  it("leaves the text out of a link that would be too long to open", () => {
    expect(issueLink("t", "short").withBody).toBe(true)
    const long = issueLink("a title", "x ".repeat(4000))
    expect(long).toEqual({ url: "https://github.com/phocal-ai/ot-gateway/issues/new?title=a%20title", withBody: false })
  })

  it("names the file by the local time", () => {
    expect(reportFileName(new Date(2026, 10, 27, 7, 8, 9).getTime())).toBe("ot-gateway-report-20261127-070809.md")
  })
})
