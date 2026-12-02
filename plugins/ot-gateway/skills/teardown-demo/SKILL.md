---
name: teardown-demo
description: Undo setup-demo in the current folder. Stops the gateway it left running and, after the user confirms the list, removes the files it wrote there (the config, ot-gateway.env, the outbox and history files). Leaves the broker and every other file alone. Use for "/teardown-demo", "clean up the demo", "remove the demo gateway".
license: MIT
compatibility: Needs the ot-gateway MCP server (this plugin starts it with npx, so Node.js 22.18 or newer), or the CLI with npx -y ot-gateway.
---

Clean up what `setup-demo` made in the current folder, and nothing else. Use the ot-gateway server's tools (`otg <command>` below); without the server, `npx -y ot-gateway <command>` in the folder.

1. **Stop the gateway.** With no `ot-gateway.json` in the folder, there is no demo here: say so and stop. Otherwise stop it the way it runs: `otg stop` (the `stop` tool) when `.ot-gateway.pid` is in the folder (`otg start`, macOS); `otg down` (the `down` tool) when `compose.yaml` is there and `docker compose ps` in the folder lists the gateway; a gateway started with `otg run` by its process id, with `kill <pid>`, never `pkill -f`. Then `otg status --json` (the `status` tool) must report `code: "gateway-unreachable"`; if a gateway still answers, say which and stop here.
2. **List the files.** Only these names, and only those that are in the folder: `ot-gateway.json`, `ot-gateway.json.bak`, `ot-gateway.env`, `compose.yaml`, `.ot-gateway.pid`, `ot-gateway-buffer.sqlite` and `ot-gateway-history.sqlite` (each with its `-wal` and `-shm` files), `points.csv` and `gateway.log`. Leave out `points.csv` and `compose.yaml` when this session or the user did not make them for the demo. Show the list, and say that the outbox may hold values the broker has not received yet.
3. **Ask once, then delete.** Ask the user to confirm the list, and delete exactly those files on a yes. Never delete the folder itself, any other file, or anything outside it. With Docker Compose, the outbox and history are in a Docker volume: remove it only on its own yes (`docker compose down -v` in the folder, before `compose.yaml` goes).
4. **Leave the broker alone.** Nothing on it is changed: the gateway's retained `$meta` and health topics stay there. Say so in one line.

End with one line: what was stopped, what was removed, and what was left.
