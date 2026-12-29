---
name: teardown-demo
description: Undo setup-demo in the current folder, BACnet, Modbus, BACnet/SC or all of them, including a protocol added later. Stops the gateway it left running and, after the user confirms the list, removes the files it wrote there (the config, the outbox and history files, what else it made). Leaves the broker and every other file alone. Use for "/teardown-demo", "clean up the demo", "remove the demo gateway".
license: FSL-1.1-ALv2
compatibility: Needs the ot-gateway MCP server (this plugin starts it with npx, so Node.js 22.18 or newer), or the CLI with npx -y ot-gateway.
---

Clean up what `setup-demo` made in the current folder, and nothing else. It holds the only steps the setup guide has no counterpart for. Use the ot-gateway server's tools (`otg <command>` below); without the server, `npx -y ot-gateway <command>` in the folder.

1. **Read the record.** `setup-demo` wrote `.ot-gateway-demo.json` in the folder: `files`, what it made, and `runs`, how its gateway runs now; it updates both when it adds a protocol, so one record covers the whole demo (a `protocols` list may be there too, and is not needed here). Without that file there is no demo here: say so and stop, deleting nothing.
2. **Stop the gateway** the way `runs` says: `"start"`, `otg stop` (the `stop` tool); `"container ot-gateway-test"`, `docker stop ot-gateway-test`; `"pid <n>"`, `kill <n>` once `ps` shows that process is `ot-gateway run` (never `pkill -f`). Never `otg down` or `docker compose down`: in folders made by v0.43.0 or earlier, the Compose project and its `ot-gateway_data` volume are shared with any gateway on this machine. Then `otg status --json` (the `otg` tool with args `["status"]`) must report `code: "gateway-unreachable"`; if a gateway still answers, say which and stop here.
3. **Ask once, then delete.** Show the files of `files` that are still in the folder, plus, next to the config it lists (in `config/` from this release on), `.ot-gateway.pid` if it is there, and `ot-gateway.json.bak`, `ot-gateway.json.changed-by` and `ot-gateway-run.json` (the gateway's note of its last run) if the config is listed, and `config/sc/` and then `config/` itself once each is empty, and say that the outbox may hold values the broker has not received yet. On a yes, delete exactly those and then `.ot-gateway-demo.json`. Never delete the folder, any other file, or anything outside it.
4. **Leave the broker alone.** Nothing on it is changed: the gateway's retained `$meta` and health topics stay there. Say so in one line.

End with one line: what was stopped, what was removed, and what was left.
