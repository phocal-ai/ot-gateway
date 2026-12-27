# Audit log and compliance

Every gateway keeps a record of who signed in, what changed the config and which commands came. It is on from the first start, there is nothing to set up, and one command turns it into a file for an auditor.

```bash
ot-gateway audit                        # the last 7 days
ot-gateway audit --output audit.csv     # everything, as a table to hand over
ot-gateway audit --output audit.json    # everything, in a form that can be checked again
ot-gateway audit --verify audit.json    # was an entry in that file changed or taken out?
```

```
plant-1/hall-a gateway main at http://127.0.0.1:8080: audit log, the last 7d
2026-12-27 08:02:11  ok       gateway-started     the gateway, version v0.45.0; upgraded from v0.44.1
2026-12-27 08:02:11  ok       config-changed      in the config file, writes allowed: heat-pump-1/setpoint (15 to 25)
2026-12-27 09:14:40  refused  sign-in             from the network 192.168.1.77, wrong password
2026-12-27 09:14:52  ok       sign-in             from the network 192.168.1.77
2026-12-27 09:16:03  ok       config-changed      from the network 192.168.1.77, device energy-meter-1 changed
2026-12-27 09:20:30  ok       command             heat-pump-1/setpoint, over MQTT, wrote 21.5

6 entries, none changed and none missing in between. For an auditor: ot-gateway audit --since all --output audit.csv
```

`--since 30d` sets how far back, `--json` prints the entries for scripts and agents, and `--config`, `--url` name another gateway as they do for `status`. An AI agent reads it through the MCP server (`otg` with `audit`).

## What it records

| Entry                | When                                                                                                                                                                                             |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `sign-in`            | Someone signed in to the status page (`ok`), or tried to with a wrong password (`refused`)                                                                                                       |
| `sign-out`           | Someone signed out                                                                                                                                                                               |
| `password-sent`      | A script or the CLI on another machine read the gateway with the page password: once a day for each address                                                                                      |
| `change-refused`     | A change to the config was refused: no edit token, a wrong one, or a request from another website                                                                                                |
| `config-changed`     | A config started to count, with what it changes; `failed` when it did not start and the one before was put back. A change made in the file or with the CLI is found when the gateway next starts |
| `command`            | A command on a point: `ok` with the value written, `refused` by the command guard, or `failed`, each with the reason                                                                             |
| `gateway-started`    | A start, with the release, whether an upgrade or a rollback caused it, and whether the run before ended in a crash or a power cut                                                                |
| `gateway-stopped`    | A stop: `ok` when it was asked to, `failed` when it ended by itself                                                                                                                              |
| `audit-log-off`      | A start with the audit log turned off: nothing was recorded from here until it was on again                                                                                                      |
| `audit-log-replaced` | The file was damaged, so it was moved aside and a new one begun                                                                                                                                  |
| `entries-lost`       | The disk was full for long and this many entries could not be kept                                                                                                                               |

Each entry has a number that counts up by one, the time, the result and where it came from: the network with the address, the gateway's own machine, MQTT, the config file or the gateway itself. Sign-ins, sign-outs and refusals that repeat from one address are one entry and then one a minute with their number, which names only what they had in common. Passwords and tokens the gateway holds are never in it.

It does not know everything:

- **Not the person, only the address.** The status page has one password for everybody. Behind a reverse proxy the address is the proxy's, and the one the proxy names is shown as a claim.
- **Not which MQTT client sent a command.** MQTT does not tell the gateway. Your broker's log does.
- **Not reads from the gateway's own machine**, which need no sign-in, nor a new password set in `ot-gateway.env`.
- **Not commands dropped** because too many were waiting: they reached no device, and the log and the metrics count them. Commands refused again and again are counted, not listed one by one.

## How long it is kept, and how far to trust it

The record is `ot-gateway-audit.sqlite` (named after the config file), readable by the gateway's user alone. It lies in the data folder: the container's data volume, `/var/lib/ot-gateway` with systemd, else the config's folder. Moving the outbox or the history does not move it.

It keeps five logs apart, so that many entries of one kind cannot push out another: config changes, starts and stops, sign-ins, and refused sign-ins and changes, each with its last 10,000 entries, and the last 100,000 commands. That is about 70 MB at most. On most sites the first four are years. Somebody on the network who keeps guessing passwords can fill the log of refusals, and nothing else. A building system that writes a point every 10 seconds fills the commands in about 12 days. Nothing is deleted by age, because a small machine's clock can be wrong after a power cut. A power cut takes up to about the last 7 seconds.

Each entry carries a SHA-256 hash over its text and the hash of the entry before it. `ot-gateway audit` checks them every time and says so when an entry was changed or taken out in between. `--verify` does the same with an exported `.json` file.

This finds a mistake or a careless edit. It does not prove that nobody tampered: entries cut off at the beginning or the end do not show, and somebody who can write the file, or an export of it, can work out every hash again. For that, copies have to leave the machine as they are made.

**To keep a copy elsewhere**, turn on [telemetry](telemetry.md): the gateway then sends its log to your OpenTelemetry collector, which forwards it to the system your security team uses. Sign-ins, repeated wrong passwords, config changes, commands, starts and stops are lines in that log. What cannot be sent during an outage is dropped there, and stays in the audit log. For a complete copy, run `ot-gateway audit --output` on a schedule and store the files.

**To turn it off**, set `OT_GATEWAY_AUDIT=off` in `ot-gateway.env` and restart the gateway. That is the last thing it records. The status page cannot turn it off.

The addresses in it can be personal data under the GDPR. The gateway deletes entries only when newer ones need the place. To start over, stop the gateway and delete the file. Name the audit log in your record of processing if you use the status page over the network.

## What the rules ask for

This is an overview to start from, not legal advice, and the gateway holds no certificate for any of these. It says what the audit log and the rest of the gateway give you towards each, and what stays yours.

| Rule                                                                                                 | Who it is for                                                                         | What it asks about logging                                                                                                                                                                                                                                 | What the gateway gives you                                                                                   | What stays yours                                                                |
| ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------- |
| **ISO/IEC 27001**                                                                                    | Your organization. A product cannot be certified                                      | Annex A 8.15 to 8.17: keep and protect logs, watch them, and keep clocks in step                                                                                                                                                                           | The audit log, its export, telemetry, a warning when the clock steps                                         | How long you keep logs, who reviews them, NTP on the machine                    |
| **NIS2** ([directive 2022/2555](https://eur-lex.europa.eu/eli/dir/2022/2555/oj))                     | Operators in the sectors it names, under their country's law                          | Risk management and reporting of incidents. The one detailed list of logs, in [regulation 2024/2690](https://eur-lex.europa.eu/eli/reg_impl/2024/2690/oj) (annex, 3.2), binds digital providers such as cloud services, and is a good checklist for others | From that list: sign-ins, changes made with the edit token, changes to the config, logging turned on and off | Network, physical access and broker logs, a central copy, reviews               |
| **IEC 62443-4-2**                                                                                    | The product, when a customer asks for it                                              | Events with time, source, category, type, event ID and result. At higher security levels also protection of the record and who did what                                                                                                                    | Entries with those fields (the type serves as the event ID), and a chain of hashes                           | Zones and conduits, accounts for each person (the gateway has none yet)         |
| **EU Cyber Resilience Act** ([regulation 2024/2847](https://eur-lex.europa.eu/eli/reg/2024/2847/oj)) | Whoever sells a product with digital elements in the EU, mostly from 11 December 2027 | Annex I, part I: record and monitor relevant activity, such as access to and changes of data, services or functions, and let the user opt out                                                                                                              | The audit log, on by default, and `OT_GATEWAY_AUDIT=off`                                                     | If you build the gateway into a product you sell, that product's own assessment |

[Security](security.md) has the rest an assessment asks about: what the gateway opens on the network, how writes are guarded, signed releases with a list of their components (SBOM), and how to report a vulnerability.

## For an audit, in five steps

1. Give the status page a password and HTTPS if it is on the network ([security](security.md#the-status-page-and-the-edit-guard)).
2. Give each program its own login on the broker and let only the ones that need it write ([who may send commands](security.md#who-may-send-commands)). The broker's log then says who sent a command.
3. Have the machine's clock set by NTP (`timedatectl` on Linux says whether it is). `ot-gateway doctor` finds a clock that is plainly wrong, and the gateway logs each step of it.
4. Send the log to your central system with [telemetry](telemetry.md), or export the record on a schedule.
5. Hand over `ot-gateway audit --output audit.csv`, this page and [Security](security.md).
