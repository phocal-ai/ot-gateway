/**
 * The file paths in a config that an edit from the status page, `config set` or an MCP agent may not move: the
 * folder the page is served from (`status.webRoot`) and the SQLite files of the outbox and the history. Pointed at
 * the config's folder, the web root would serve `ot-gateway.env` to whoever opens the page; a database path
 * pointed at another file would have the gateway create, move aside or overwrite it. A person changes them by
 * editing ot-gateway.json by hand.
 */
import type { ConfigIssue } from "@ot-gateway/api"
import type { GatewayConfig } from "@ot-gateway/core"

/**
 * A database file an edit may name: a relative path in the data folder (subfolders allowed, no `..`, nothing
 * hidden) ending in `.sqlite`, `.sqlite3` or `.db`, or SQLite's in-memory database.
 */
const DATABASE_FILE = /^(\.\/)?([A-Za-z0-9_-][A-Za-z0-9._-]*\/)*[A-Za-z0-9_-][A-Za-z0-9._-]*\.(sqlite|sqlite3|db)$/

export const isEditableDatabasePath = (path: string) => path === ":memory:" || DATABASE_FILE.test(path)

/**
 * Why `candidate` may not be saved by an edit, by path: its web root differs from `current`'s, or a database path
 * that differs from `current`'s is not a file in the data folder. `resolved` is `candidate` with its paths resolved
 * as `current`'s are (the running config's are; a config read from the file is its own resolution), so a hand-set
 * path the edit leaves alone still compares equal.
 */
export const pathIssues = (
  candidate: GatewayConfig,
  resolved: GatewayConfig,
  current: GatewayConfig
): ReadonlyArray<ConfigIssue> => {
  const issues: Array<ConfigIssue> = []
  // Taken out, the page is served from the shipped web app again: nothing else comes into reach.
  const webRoot = candidate.status?.webRoot
  if (webRoot !== undefined && webRoot !== current.status?.webRoot) {
    issues.push({
      path: ["status", "webRoot"],
      message:
        "the folder the page is served from is not changed by an edit here: it would serve every file in it to whoever opens the page. Edit the config file by hand and restart the gateway"
    })
  }
  for (const block of ["buffer", "history"] as const) {
    const path = candidate[block]?.path
    if (path === undefined || resolved[block]?.path === current[block]?.path || isEditableDatabasePath(path)) continue
    issues.push({
      path: [block, "path"],
      message: `${JSON.stringify(path)} is not a database file in the gateway's data folder: give a name such as ./ot-gateway-${block}.sqlite, or edit the config file by hand for another place`
    })
  }
  return issues
}
