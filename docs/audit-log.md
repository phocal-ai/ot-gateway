# Audit log

Every gateway keeps a record of who signed in, what changed the config and which commands came. It is on from the first start, and there is nothing to set up.

```bash
ot-gateway audit                # the last 7 days
ot-gateway audit --since all    # everything it keeps
```

```
plant-1/hall-a gateway main at http://127.0.0.1:8080: audit log, the last 7d
2026-12-27 08:02:11  ok       gateway-started     the gateway, version v0.46.0; upgraded from v0.45.0
2026-12-27 08:02:11  ok       config-changed      in the config file, writes allowed: heat-pump-1/setpoint (15 to 25)
2026-12-27 09:14:40  refused  sign-in             from the network 192.168.1.77, wrong password
2026-12-27 09:14:52  ok       sign-in             from the network 192.168.1.77
2026-12-27 09:16:03  ok       config-changed      from the network 192.168.1.77, device energy-meter-1 changed
2026-12-27 09:20:30  ok       command             heat-pump-1/setpoint, over MQTT, wrote 21.5
2026-12-27 10:41:07  ok       config-edited       by an AI agent, device heat-pump-1 changed

7 entries, none changed and none missing in between
```

`--since 30d` sets how far back, `--json` prints the entries for scripts and agents, and `--config`, `--url` name another gateway as they do for `status`. An AI agent reads it through the MCP server (`otg` with `audit`).

## What it records

| Entry                | When                                                                                                                                                                                                                                               |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sign-in`            | Someone signed in to the status page (`ok`), or tried to with a wrong password (`refused`)                                                                                                                                                         |
| `sign-out`           | Someone signed out                                                                                                                                                                                                                                 |
| `password-sent`      | A script or the CLI on another machine read the gateway with the page password: once a day for each address                                                                                                                                        |
| `change-refused`     | A change to the config was refused: no edit token, a wrong one, or a request from another website                                                                                                                                                  |
| `config-edited`      | The config file was changed outside the status page while the gateway ran, with what the change does, within about 10 seconds. `failed` when the file is not a valid config now. The gateway goes on with the config it runs until it is restarted |
| `config-changed`     | A config started to count, with what it changes: a save on the status page, or the start after the file was changed. `failed` when it did not start and the one before was put back                                                                |
| `command`            | A command on a point: `ok` with the value written, `refused` by the command guard, or `failed`, each with the reason                                                                                                                               |
| `gateway-started`    | A start, with the release, whether an upgrade or a rollback caused it, and whether the run before ended in a crash or a power cut                                                                                                                  |
| `gateway-stopped`    | A stop: `ok` when it was asked to, `failed` when it ended by itself                                                                                                                                                                                |
| `audit-log-off`      | A start with the audit log turned off: nothing was recorded from here until it was on again                                                                                                                                                        |
| `audit-log-replaced` | The file was damaged, so it was moved aside and a new one begun                                                                                                                                                                                    |
| `entries-lost`       | The disk was full for long and this many entries could not be kept                                                                                                                                                                                 |

Each entry has a number that counts up by one, the time, the result and where it came from: the network with the address, the gateway's own machine, MQTT, an `ot-gateway` command run by an AI agent or on the command line, the config file edited by hand, or the gateway itself. Sign-ins, sign-outs and refusals that repeat from one address are one entry and then one a minute with their number, which names only what they had in common. Passwords and tokens the gateway holds are never in it.

It does not know everything:

- **Not the person, only the address.** The gateway has no users, and the status page has one password for everybody. Behind a reverse proxy the address is the proxy's, and the one the proxy names is shown as a claim.
- **Not a proof that an AI agent made a change, or that none did.** An `ot-gateway` command that saves the config says of itself whether an agent runs it: through the MCP server, or by the variables coding agents set (`AI_AGENT`, `CLAUDECODE` and others). It leaves that beside the config in `ot-gateway.json.changed-by`, with the last ten saves. An agent that edits the file itself shows as the config file, and so does a change that is put back after a save from the status page did not start.
- **Not each of several edits within 10 seconds.** They are one entry, with what they change together. Edits made while the gateway is stopped are one `config-changed` at its start.
- **Not which MQTT client sent a command.** MQTT does not tell the gateway. Your broker's log does.
- **Not reads from the gateway's own machine**, which need no sign-in, nor a new password set in `ot-gateway.env`.
- **Not commands dropped** because too many were waiting: they reached no device, and the log and the metrics count them. Commands refused again and again are counted, not listed one by one.

## How long it is kept, and how far to trust it

The record is `ot-gateway-audit.sqlite` (named after the config file), readable by the gateway's user alone. It lies in the data folder: the container's data volume, `/var/lib/ot-gateway` with systemd, else the config's folder. Moving the outbox or the history does not move it.

It keeps five logs apart, so that many entries of one kind cannot push out another: config changes, starts and stops, sign-ins, and refused sign-ins and changes, each with its last 10,000 entries, and the last 100,000 commands. That is about 70 MB, or 100 MB when most of those commands failed. On most sites the first four are years. Somebody on the network who keeps guessing passwords can fill the log of refusals, and nothing else. A building system that writes a point every 10 seconds fills the commands in about 12 days. Nothing is deleted by age, because a small machine's clock can be wrong after a power cut. A power cut takes up to about the last 7 seconds.

Each entry carries a SHA-256 hash over its text and the hash of the entry before it. `ot-gateway audit` checks them every time and says so when an entry was changed or taken out in between.

This finds a mistake or a careless edit. It does not prove that nobody tampered: entries cut off at the beginning or the end do not show, and somebody who can write the file can work out every hash again. For that, copies have to leave the machine as they are made.

**To keep a copy elsewhere**, turn on [telemetry](telemetry.md): the gateway then sends its log to your OpenTelemetry collector, which forwards it to the system your security team uses. Sign-ins, repeated wrong passwords, config changes, commands, starts and stops are lines in that log. What cannot be sent during an outage is dropped there, and stays in the audit log.

**To turn it off**, set `OT_GATEWAY_AUDIT=off` in `ot-gateway.env` and restart the gateway. That is the last thing it records. The status page cannot turn it off.

The addresses in it can be personal data under the GDPR. The gateway deletes entries only when newer ones need the place. To start over, stop the gateway and delete the file. Name the audit log in your record of processing if you use the status page over the network.
