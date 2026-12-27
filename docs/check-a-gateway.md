# Check on a gateway

How to see what a running gateway is doing, from a terminal on its machine or from anywhere that reaches its broker. [Troubleshooting](troubleshooting.md) goes from a symptom to its fix.

## Six questions, six commands

Run them in the gateway's folder, in this order when something looks wrong:

| Question                                     | Command                                   | Page                                                     |
| -------------------------------------------- | ----------------------------------------- | -------------------------------------------------------- |
| Is it healthy now?                           | `ot-gateway status`                       | [Status and events](status-and-events.md#status)         |
| What broke, when, and when did it come back? | `ot-gateway events --since 1h`            | [Status and events](status-and-events.md#events)         |
| What did a point do meanwhile?               | `ot-gateway history <device>/<point>`     | [History and messages](history-and-messages.md#history)  |
| Did its values reach the broker?             | `ot-gateway messages`, `ot-gateway watch` | [History and messages](history-and-messages.md#messages) |
| Who changed it, and who sent a command?      | `ot-gateway audit`                        | [Audit log](audit-log.md)                                |
| Why did it fail?                             | `ot-gateway logs --level warn`            | [Logs and bug reports](logs-and-reports.md)              |
| Is every gateway on the broker up?           | `ot-gateway gateways list`                | [Health and the machine](health-and-machine.md)          |

When you need help, `ot-gateway support` writes one redacted file for an issue report, and `ot-gateway report draft` turns a bug in ot-gateway into an issue text ([Logs and bug reports](logs-and-reports.md#a-bundle-for-an-issue-report)). Scripts read the same answers from the [HTTP API](http-api.md).

## Which gateway a command asks

`status`, `events`, `history`, `messages` and `logs` ask a running gateway over its status port:

- **The config you name**: `ot-gateway status site-1/ot-gateway.json`, or `--config site-1/ot-gateway.json`.
- **Else `ot-gateway.json` in this folder.** The address is the config's `status` block: `bindAddress` (asked on `127.0.0.1` when it is `0.0.0.0`) and `port`.
- **`--url`** asks a gateway elsewhere.
- **Neither**: they ask `http://127.0.0.1:8080`, and say so on stderr (`no ./ot-gateway.json: asking http://127.0.0.1:8080`).

Each names the gateway that answered first. When you gave a config and another gateway answers there (a second gateway on the machine, an old SSH tunnel), it says `WRONG GATEWAY` with both names and exits with 1, instead of reporting on the wrong building.

When it goes wrong, the `--json` error says which way:

- `gateway-unreachable`: nothing answers. The error has the `url` it asked and a `hint`.
- `gateway-unreadable`: an answer the CLI cannot read, from another release.

### An older gateway

The CLI reads gateways of the previous minor release, so it can be updated before the gateway. Against a v0.12 gateway, `status`, `history` and `messages` leave out what it does not keep (its events, what reached the broker) and say so. `events` and `messages --since` say `this gateway runs v0.12.0, the CLI is v0.13.0` with the two ways out: upgrade the gateway, or run the CLI at the gateway's version (`npx ot-gateway@0.12.0`).

## People and agents

Every command follows one rule, so neither has to guess:

- **A terminal** gets the short view: counts, and only what needs a look. `--all` shows every device, point, topic or column.
- **A pipe** (a script, an agent's shell) gets the same text in full, and nothing asks a question.
- **`--json`** gets the full result as one JSON document on stdout, a failure too as `{ok: false, error, code, hint, next}`. Progress and banners go to stderr. Nothing asks, and the exit code stays as it is: 1 for a failure, 2 for a usage mistake. `OT_GATEWAY_JSON=1` adds `--json` to every command that takes it, so an agent can set it once per session. `run`, `demo`, `simulate`, `mcp`, `points template` and `points from-ede` take no `--json`: they run until stopped, or what they print is a points list already.
- **`--verbose`** is the log: `run --verbose` prints the gateway's log instead of the overview, as it does under Docker or in a pipe.
- **`--yes`** answers every question with its default (`init`).

Under a coding agent (`AI_AGENT`, `CLAUDECODE`, `CURSOR_AGENT`, `GEMINI_CLI` or `CODEX_SANDBOX` set), a failure and a command's `--help` end with a line pointing at `--json` and `ot-gateway mcp`. Nothing else changes: an agent gets what a pipe gets. `ot-gateway mcp` offers the commands as MCP tools, each result the command's `--json`.

A command whose output is cut short by its reader (`ot-gateway watch | head`, `events --follow | head -5`) ends there with exit code 0, as a finished command, and closes its connections.

## Many devices

A site has hundreds of devices and thousands of points. So in a terminal every command gives a summary, however few devices there are: it counts them and names only what needs a look, the first few.

- **`status`** says `215 devices: 200 ok, 15 failing`, lists the first five that are not ok (a check said once for devices failing the same way) and `and 10 more failing`.
- **`doctor`** sums the devices up in one `devices` line (`200 of 215 devices ok, 15 failing`) and names the first five failing ones.
- **`check`** prints one aligned line each for the config, broker, buffer, history, status page and devices, as `doctor` does, with the devices and points counted in total (`--all` lists each device with its protocol) and an invalid config's mistakes grouped by what is wrong.
- **`read`** prints how many points were read and what failed (`read <device>` shows a device's values).
- **`diff`** sums topics up per device.
- **`messages`** shows the totals and the topics whose messages did not all reach the broker.
- **`gateways status`** and **`gateways points`** list the failing devices and the writable points.

`--all` lists every device, point or topic there. A pipe, `--json` and the MCP tools always get every one, so scripts and agents see the whole site.
