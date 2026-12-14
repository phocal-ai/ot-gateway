import { describe, expect, it } from "@effect/vitest"
import { GatewayConfig } from "@ot-gateway/core"
import { Schema } from "effect"
import { isEditableDatabasePath, pathIssues } from "../src/ConfigPaths.ts"

const config = (extra: object) =>
  Schema.decodeUnknownSync(GatewayConfig)({
    site: "s",
    building: "b",
    mqtt: { url: "mqtt://localhost:1883" },
    devices: [],
    ...extra
  })

describe("pathIssues", () => {
  it("refuses a web root other than the running one", () => {
    const running = config({ status: {} })
    const moved = config({ status: { webRoot: "/etc/ot-gateway" } })
    expect(pathIssues(moved, moved, running).map((issue) => issue.path)).toEqual([["status", "webRoot"]])
    expect(pathIssues(running, running, running)).toEqual([])
    // Taken out: the shipped page again.
    const set = config({ status: { webRoot: "/opt/web" } })
    expect(pathIssues(running, running, set)).toEqual([])
  })

  it("takes a database file in the data folder, and keeps a hand-set path the edit leaves alone", () => {
    const running = config({ buffer: { path: "/srv/elsewhere/buffer.sqlite" } })
    const same = config({ buffer: { path: "../elsewhere/buffer.sqlite" } })
    const resolved = config({ buffer: { path: "/srv/elsewhere/buffer.sqlite" } })
    expect(pathIssues(same, resolved, running)).toEqual([])
    const env = config({ buffer: { path: "ot-gateway.env" }, history: { path: "/etc/passwd" } })
    expect(pathIssues(env, env, running).map((issue) => issue.path)).toEqual([
      ["buffer", "path"],
      ["history", "path"]
    ])
  })

  it("names the files an edit may give a database", () => {
    const taken = ["./ot-gateway-buffer.sqlite", "data/history.db", "x.sqlite3", ":memory:"]
    expect(taken.filter((path) => !isEditableDatabasePath(path))).toEqual([])
    const refused = ["../x.sqlite", "/tmp/x.sqlite", "index.html", ".hidden.sqlite", "a/../b.sqlite", "x.sqlite/"]
    expect(refused.filter(isEditableDatabasePath)).toEqual([])
  })
})
