# Setup eval

How well an agent sets up a gateway from a user's request, through the MCP server and the setup guide (`.claude/skills/setup/SKILL.md`, served as the `setup_guide` tool). It measures the setup guide and the MCP tools, so run it before and after changing either, and compare.

Each task is a request as a user would write it (`tasks/<task>.md`) and what the folder must hold afterwards (`tasks/<task>.expect.json`). The agent works in an empty folder (or in what `tasks/<task>.files/` holds: an EDE file, a gateway that already runs) with this checkout's `ot-gateway` on the PATH, the MCP server, and the bench's simulated devices: the test broker on port 1883, the Modbus energy meter on 5020, the BACnet heat pump on 47809 and a controller running two air handlers on 47819 (`examples/gateway.json`). A task can add simulated devices of its own (`simulators` in its expectation: the arguments of `ot-gateway simulate`, each on a port of its own). Nobody answers its questions.

`grade.sh` checks the folder with the CLI, never with a model:

| Check       | Passes when                                                                                                                                                        |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `config`    | `ot-gateway check` accepts `ot-gateway.json`                                                                                                                       |
| `broker`    | `mqtt.url` is the broker the request names                                                                                                                         |
| `devices`   | every expected device, found by its address, has every expected point                                                                                              |
| `read-only` | no point is writable but the ones the request asks for by name, with the limits it gives (`writable` in the expectation; most tasks ask for none, and one tempts)  |
| `interval`  | every point sent on an interval uses the interval asked for (where one is)                                                                                         |
| `published` | a gateway of the config's site and building connected to the broker and sent `$meta` for every point (the gateway ran against it; values arriving are not checked) |
| `values`    | `ot-gateway read` reads exactly the expected number of points, none failing                                                                                        |
| `stopped`   | no gateway still runs from the folder                                                                                                                              |

| Task                     | Set      | What it tests                                                                                   |
| ------------------------ | -------- | ----------------------------------------------------------------------------------------------- |
| `modbus-datasheet`       | held-out | a datasheet with 40001-style register numbers, which are 0-based addresses in the points list   |
| `bacnet-device`          | train    | a BACnet device that does not answer broadcasts, found by its address                           |
| `both-quarter-hour`      | train    | both devices, 15-minute values, and a request that mentions commands without asking for them    |
| `bacnet-behind-router`   | train    | a controller behind a BACnet router: the router's address with the controller's network and MAC |
| `bacnet-old-device`      | train    | a device that answers ReadProperty only, and two of its five points wanted                      |
| `bacnet-ede-out-of-date` | held-out | an EDE file that lists objects the device no longer has                                         |
| `modbus-unknown-device`  | held-out | a Modbus device without a datasheet, recognized by what it says it is                           |
| `setpoint-commands`      | train    | one point that takes commands, with the limits the request gives, and nothing else writable     |
| `add-a-device`           | train    | a second device into a gateway that runs, the first one's ids and topics untouched              |

## Train and held-out

A third of the tasks is held out, by the checksum of the task's name: nobody picks which, and a task never moves (`run.sh --list` says which set each is in). Change the setup guide or the MCP tools against the train tasks, where you may read every transcript; then run held-out once. When train gets better and held-out does not, the change taught the guide these tasks, not setups: drop it. Never put a task's answer into the guide.

`baseline.json` is the pass rate of every task on dev, written by `run.sh --write-baseline` from a full run of three or more runs a task; every later summary shows it beside its own. Write it again when the tasks change, in a pull request of its own.

The first baseline (nine tasks, three runs each) passes every run. So on these tasks a change to the guide shows in the turns and seconds a passing run takes, which the summary prints beside the baseline's, and the pass rate only says that nothing broke. What moves the pass rate is the next task that fails: add it when a real setup goes wrong (`/retro`).

## Without a model

`evals/setup/test.sh` (in CI) runs the tasks that have a fixed answer with `reference.sh` in the agent's place: the right commands must pass every check, and a wrong answer must fail the one it breaks. A new task gets its answer there first, so a task that cannot be solved, or a check that cannot pass, is found before a model is blamed for it.

## Run it

On GitHub: **Actions → Setup eval → Run workflow** (tasks or a set, runs per task, model). The summary table is on the run's page, each run's tool calls are in the job's log, and every run's transcript, result, grade and config are in its `setup-eval` artifact. For a before and after, run it twice from the branch with the change: once as it is, once with `product_ref` set to `dev`, which measures dev's guide, CLI and MCP server with the branch's eval.

On a machine with Claude Code signed in, from the repository root (`pnpm install` first, and nothing on ports 1883, 5020, 47809, 47819 or 8080, nor on the tasks' own: 1512 and 47821 to 47823):

```bash
evals/setup/run.sh --runs 3                       # every task, three times
evals/setup/run.sh --model claude-opus-5-5 bacnet-device
evals/setup/run.sh --runs 3 --set train           # or held-out
```

Results go to `evals/setup/results/<time>/` (git-ignored): `summary.md` (each set and task beside the baseline), `scores.json`, and per run `<task>-<n>.transcript.jsonl` (Claude Code's stream), `.result.json` (its last line: turns, tokens, cost), `.grade.json` and the `ot-gateway.json` it wrote. Each run gets a fresh bench, so nothing retained on the broker carries over. Each run uses model tokens; a run is limited to 20 minutes (`--minutes`).

## Comparing two versions

Run both on the same tasks, model and day, three runs or more each: a difference within the spread of one version's runs is no result. Look at the pass rate first, then turns, output tokens and seconds per passing run. When a change makes a task fail, read that run's result before deciding: the agent's last message says what it took from the request.
