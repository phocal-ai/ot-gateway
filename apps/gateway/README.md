# @ot-gateway/gateway

The ready-to-run OT Gateway and its command line, `ot-gateway`: every command from `demo` and `init` to `up`, `doctor` and `mcp` lives here (`src/Cli.ts`; the README's command table and `ot-gateway --help` list them).

- `pnpm gateway` from the repo root runs the gateway with `examples/gateway.json`; `pnpm bench` runs the test broker and simulated devices for it
- `pnpm ot-gateway <command>` runs the CLI from the checkout; `pnpm demo` is `ot-gateway demo`
- Or: `apps/gateway/src/main.ts path/to/config.json`, or `node --max-semi-space-size=4 apps/gateway/src/main.ts path/to/config.json`
- What ships is a bundle: `scripts/bundle.sh` builds `src/main.mjs` with esbuild for the container image and the npm package (`scripts/build-package.sh`), since one file starts about three times faster on a Pi

Keep `--max-semi-space-size=4` (the script's shebang and `pnpm gateway` pass it): V8's default young generation makes the gateway reserve about 40 MB more memory, which a Raspberry Pi can use better, and the smaller one costs no measurable CPU at the gateway's allocation rate. Measured with every device polled every 100 ms: about 174 MB resident without it, 132 MB with it.

Where to look:

- `src/Codes.ts`: every code a command reports, with what it means and what to do (`ot-gateway explain`, and docs/troubleshooting.md's "Codes" table, which a test keeps the same)
- `src/McpTools.ts`: the commands as MCP tools (`ot-gateway mcp`)
- `src/Deploy.ts` and `src/Background.ts`: `up`, `down`, `restart`, `upgrade`, and `start`/`stop` on macOS
- `src/EditGuard.ts`: who may save the config from the status page
- The simulation (`test/Simulation*.test.ts`, with `test/sim/`): the whole gateway on an in-memory network under virtual time (`pnpm --filter @ot-gateway/gateway sim`)

Part of [OT Gateway](../../README.md).
