# Setup eval

How well an agent sets up a gateway from a user's request, through the MCP server and the setup guide (`.claude/skills/setup/SKILL.md`, served as the `setup_guide` tool). It measures the setup guide and the MCP tools, so run it before and after changing either, and compare.

Each task is a request as a user would write it (`tasks/<task>.md`) and what the folder must hold afterwards (`tasks/<task>.expect.json`). The agent works in an empty folder with this checkout's `ot-gateway` on the PATH, the MCP server, and the bench's simulated devices: the test broker on port 1883, the Modbus energy meter on 5020 and the BACnet heat pump on 47809 (`examples/gateway.json`). Nobody answers its questions.

`grade.sh` checks the folder with the CLI, never with a model:

| Check       | Passes when                                                                                                                                                        |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `config`    | `ot-gateway check` accepts `ot-gateway.json`                                                                                                                       |
| `broker`    | `mqtt.url` is the broker the request names                                                                                                                         |
| `devices`   | every expected device, found by its address, has every expected point                                                                                              |
| `read-only` | no point is writable (no task asks for commands, and one tempts)                                                                                                   |
| `interval`  | every point sent on an interval uses the interval asked for (where one is)                                                                                         |
| `published` | a gateway of the config's site and building connected to the broker and sent `$meta` for every point (the gateway ran against it; values arriving are not checked) |
| `values`    | `ot-gateway read` reads exactly the expected number of points, none failing                                                                                        |
| `stopped`   | no gateway still runs from the folder                                                                                                                              |

| Task                | What it tests                                                                                 |
| ------------------- | --------------------------------------------------------------------------------------------- |
| `modbus-datasheet`  | a datasheet with 40001-style register numbers, which are 0-based addresses in the points list |
| `bacnet-device`     | a BACnet device that does not answer broadcasts, found by its address                         |
| `both-quarter-hour` | both devices, 15-minute values, and a request that mentions commands without asking for them  |

## Run it

On GitHub: **Actions → Setup eval → Run workflow** (tasks, runs per task, model). The summary table is on the run's page, each run's tool calls are in the job's log, and every run's transcript, result, grade and config are in its `setup-eval` artifact. For a before and after, run it twice from the branch with the change: once as it is, once with `product_ref` set to `dev`, which measures dev's guide, CLI and MCP server with the branch's eval.

On a machine with Claude Code signed in, from the repository root (`pnpm install` first, and nothing on ports 1883, 5020, 47809 or 8080):

```bash
evals/setup/run.sh --runs 3                       # every task, three times
evals/setup/run.sh --model claude-opus-5-5 bacnet-device
```

Results go to `evals/setup/results/<time>/` (git-ignored): `summary.md`, and per run `<task>-<n>.transcript.jsonl` (Claude Code's stream), `.result.json` (its last line: turns, tokens, cost), `.grade.json` and the `ot-gateway.json` it wrote. Each run gets a fresh bench, so nothing retained on the broker carries over. Each run uses model tokens; a run is limited to 20 minutes (`--minutes`).

## Comparing two versions

Run both on the same tasks, model and day, three runs or more each: a difference within the spread of one version's runs is no result. Look at the pass rate first, then turns, output tokens and seconds per passing run. When a change makes a task fail, read that run's result before deciding: the agent's last message says what it took from the request.
