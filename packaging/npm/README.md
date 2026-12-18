# ot-gateway

A source-available OT gateway for buildings and industrial sites: Modbus TCP, BACnet/IP and BACnet/SC in, standard MQTT (5 or 3.1.1) out, safe commands back. This package is its command line, with the whole gateway inside, for people and for AI agents.

```bash
npx ot-gateway demo                      # a simulated building, a test broker and the status page on http://127.0.0.1:8080
npx ot-gateway init my-building          # a few questions → my-building/ with config/ot-gateway.json, config/ot-gateway.env and, on Linux, compose.yaml
cd my-building
npx ot-gateway discover                  # find BACnet/IP devices (or scan for Modbus TCP ones; discover sc: BACnet/SC), pick their points, save them
npx ot-gateway import points.csv         # or add the devices of a points list
npx ot-gateway read                      # read every point once, without a broker
npx ot-gateway up                        # run it under Docker Compose until every point has a value (macOS: start)
npx ot-gateway doctor                    # every check in order, and the command to run next
npx ot-gateway status                    # the running gateway's devices, one line each
npx ot-gateway gateways list --broker mqtt://broker.local:1883   # every gateway on a broker, from its retained health
```

Every command answers in `--json` with a `code`, a `hint` and the `next` command when it fails, and `ot-gateway --help` lists them all. `ot-gateway mcp` serves the same commands as MCP tools, with the setup guide as its `setup` prompt, so any agent can set a gateway up: `claude mcp add ot-gateway -- npx -y ot-gateway mcp`, or see [Set it up with any agent](https://ot-gateway.com/docs/agents) for the other clients.

Needs Node.js 22.18 or newer. With pnpm, `pnpm dlx ot-gateway` runs it as `npx` does. Installed with `npm i -g ot-gateway` (or `pnpm add -g ot-gateway`), it is `ot-gateway`, starts faster, and says once a day when a newer release is out (`OT_GATEWAY_NO_UPDATE_CHECK=1` turns that off). To run a gateway unattended, use the container image with Docker Compose (`ot-gateway up` writes its `compose.yaml`): see [Install and upgrade](https://ot-gateway.com/docs/operations).

Documentation: https://ot-gateway.com/docs. Source, changelog and issues: https://github.com/phocal-ai/ot-gateway (FSL-1.1-ALv2, Apache 2.0 two years after each release).
