---
name: setup-demo
description: Demo OT Gateway on this machine in the current folder, with no questions. Finds every BACnet device and point, publishes them to the MQTT broker at mqtt://localhost:1883, checks that every point sends a value, keeps the gateway running and gives the status page link. Use for "/setup-demo", "demo the gateway on my devices". Undo it with teardown-demo.
license: MIT
compatibility: Needs the ot-gateway MCP server (this plugin starts it with npx, so Node.js 22.18 or newer), an MQTT broker on this machine at port 1883 and the building network the devices are on.
---

This is the setup guide with the answers given up front. It holds no steps of its own: they live in the ot-gateway MCP server, so they always match the version it runs.

The request, as the user would type it:

> Set up OT Gateway on this machine in the current folder. Discover all BACnet devices and points, publish them to mqtt://localhost:1883, and verify every point sends a value. Keep it running, I want to look at the status page at http://localhost:8080. Give me the link when ready.

1. Call the ot-gateway server's `setup_guide` tool and follow the guide for that request. Everything it answers counts as answered: the folder is the current one, the broker is `mqtt://localhost:1883`, the devices are every BACnet device that discovery finds with all its points, read-only, and site and building take `init`'s defaults. Skip the guide's demo step (step 2), since the user wants their own devices. When the server is not there, say so in one line and read the same guide from `npx -y ot-gateway guide setup`, or from https://ot-gateway.vercel.app/docs/setup-guide.md, and follow it with the CLI.
2. Ask the user only what the guide cannot settle without them: no broker answers at `mqtt://localhost:1883` (say so and stop, do not start one), discovery finds no BACnet device, an `ot-gateway.json` is already in the folder (replace it only after a yes), or port 8080 is taken (`init --status-port`, and give that port's link).
3. "Keep it running" is the user's yes for the guide's step 8 on this machine: `otg start` on macOS, which runs until `otg stop` or a reboot; on Linux with Docker Compose, `otg up`; on Windows, `otg run` in the background. Do not stop the test run in step 7.6; it is the one that keeps running.
4. End with the guide's wrap-up, and the status page link (http://localhost:8080 unless the port moved) on a line of its own as the first thing the user reads. Say that `teardown-demo` (`/ot-gateway:teardown-demo`) stops the gateway and removes what this made.

The guide's ground rules hold whatever else is said: never write to a device, and keep secrets out of the JSON config and out of the chat.
