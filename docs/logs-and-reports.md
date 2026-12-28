# Logs and bug reports

The gateway's log says why something failed. Read it with `ot-gateway logs`, `docker compose logs` or `journalctl`. When you need help, `ot-gateway support` writes one file for an issue report, and `ot-gateway report` files a bug in ot-gateway itself.

This log says what went wrong. Who signed in, changed the config or sent a command is in the [audit log](audit-log.md), which outlives a restart.

## The gateway's log

The gateway logs transitions, not states: a device that stops answering logs once when it starts failing and once when it recovers, with the reason; a broker outage the same. A quiet log is a healthy gateway. Warnings and errors name the device or point.

### From the gateway, without Docker

`ot-gateway logs` prints the running gateway's recent log lines, oldest first, in this machine's clock time: the warnings and errors behind `status` and `events` (a value that did not decode, a refused write, why a config saved from the page did not start) in detail, for an operator or an agent on the gateway's machine who cannot run `docker compose logs` (no access to the Docker socket). It asks the gateway of the config, as `status`, `events`, `history` and `messages` do (`[config]`, `--config` or `--url`).

```
plant-1/hall-a gateway main at http://127.0.0.1:8080: warnings and errors
14:18:20  WARN   device failing  device=energy-meter-1 reason=connection error="could not connect: connection refused by 10.0.1.1:502"
14:20:01  ERROR  config from the status page did not start, running the previous one again  error="the broker at mqtt://10.0.0.5:1883 did not accept the connection within 10 seconds"
```

- `--level info|warn|error` sets the least severe level (default `info`, everything kept).
- `--since 10m|2h|1d|all` sets how far back (default `1h`).
- `--json` gives `{ok, gateway, now, from, maxLines, maxBytes, dropped, lines}`.
- `--follow` (`-f`) then prints each new line as it comes, asking every 2 s, until Ctrl-C or for `--seconds N` (NDJSON with `--json`), as `events --follow` does.

A line's annotations follow its message as `key=value`; a failure's cause is under it, its first 4 lines (`--json` has what the gateway kept).

The gateway keeps the lines in memory since it started, next to the log it writes to stdout (which `docker compose logs` reads and the telemetry exports), never instead of it:

- **300 warnings and errors in 160 KB**, and apart from them **200 info lines in 96 KB**, so a busy start cannot push a warning out. 500 lines and 256 KB at most, under half a megabyte of memory at its fullest. As the gateway logs a problem when it starts and when it ends, not on every read, that is days of warnings.
- **Debug lines are not kept.** A message is cut at 1,000 characters, a cause at 2,000 and an annotation at 200 (`cut: true` says so); `dropped` counts the lines let go.
- **Secrets never reach it**: a value the gateway holds as secret prints as `<redacted>` there as on stdout, and the broker password (`mqtt.passwordEnv`) and `OT_GATEWAY_EDIT_TOKEN` are replaced wherever they appear.

A gateway older than the command answers `ot-gateway logs` with a line that says so and how to read its log instead.

### With Docker or systemd

The log the gateway writes to stdout, as far as Docker or journald kept it:

```bash
docker compose logs -f gateway   # in the gateway's folder, under Docker Compose
docker logs -f ot-gateway        # the container by its name (docker ps lists them), with or without Compose
journalctl -u ot-gateway -f      # under systemd
```

The first line names the build (`version` on the status page and in telemetry): the release tag in an image, `git describe` for `install.sh`, `dev` from a checkout.

## A bundle for an issue report

`ot-gateway support` in the gateway's folder writes one Markdown file, `ot-gateway-support-<date>-<time>.md`, with what a report needs first: the CLI's version and the host (OS, CPUs, memory, whether it runs in a container, the time zone), the config file and whether it is valid, which `OT_GATEWAY_*` and `OTEL_*` variables are set (names only), and from the running gateway its status, the events of the last 24 hours and every log line it keeps. A section it cannot fill says why (no config, the gateway not running), so it works while something is broken. `--output report.md` names the file, `--output -` prints it, `--url` asks a gateway elsewhere, `--json` says where it went and what each section holds.

The broker password, `OT_GATEWAY_EDIT_TOKEN`, `OT_GATEWAY_PAGE_PASSWORD`, the values in `ot-gateway.env` whose names say they are secret (`*PASSWORD*`, `*TOKEN*`, `*SECRET*`, `*KEY*`), the OTLP headers, credentials in a URL and config keys that hold a secret are replaced by `<redacted>`. Device addresses, ids and names stay, as they are what the report is about: read the file before you attach it.

## Report a bug

When ot-gateway itself does something wrong, `ot-gateway report` turns it into an issue on GitHub. It is made for the agent that set the gateway up: the agent hits the bug, writes it up, shows you the text, and files it only after your yes. Nothing is sent on its own, there is no setting that files without asking, and ot-gateway sends no usage data.

```bash
ot-gateway report draft --title "read fails on a float64 input register" \
  --what "$(cat output.txt)" --command "ot-gateway read meter/energy" --code invalid-response \
  --ruled-out "the same register reads correctly with probe"
ot-gateway report send ot-gateway-report-20261127-101500.md         # what it would file, and how
ot-gateway report send ot-gateway-report-20261127-101500.md --yes --digest 3f9a0c51d27be846   # file the text it showed
```

`report draft` writes the issue text to `ot-gateway-report-<date>-<time>.md` and files nothing. Besides `--title` and `--what` (the lines that show the failure) it takes `--expected`, `--steps`, `--ruled-out`, the failing `--command` with its `--code` and `--error`, and for a bug about one device `--device <id>` (its protocol is added) and `--model` (vendor, model, firmware). It adds the versions of ot-gateway and Node and the OS, and tells you three things before you file: whether a newer release is out, what the code means when it is one `explain` covers (most failures on a site are wiring, an address or the config, not a bug), and which issues carry the same fingerprint already.

An issue is public, so the text is stricter than the support bundle's. Replaced by placeholders, in everything the draft holds:

| What                                                                                                                              | Becomes                                                       |
| --------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| the config's site, building, gateway id (unless `main`), device ids, point ids and names                                          | `site-1`, `building-1`, `gateway-1`, `device-1`, `point-1`    |
| IP addresses (not loopback), MAC addresses                                                                                        | `ip-1`, `mac-1`                                               |
| host names: the broker's, a device's, the status page's, this machine's, and any URL's host                                       | `host-1`, `this-machine`                                      |
| the broker's login and client id, e-mail addresses                                                                                | `broker-login`, `client-id`, `email`                          |
| the home folder in a path, and the folders below it but the last (a customer's, a site's); a file in the home folder itself stays | `~/…/data/buffer.sqlite`, `/home/user/…`, `~/ot-gateway.json` |
| secrets, as in the support bundle, and a URL's credentials                                                                        | `[redacted]`                                                  |

What stays is what a bug is about: the protocol, register addresses and types, BACnet object types and instances, the device's vendor and model, versions. A frame's bytes (`response 00:01:00:00:00:05:01:03`) and a version with four parts (`firmware 2.1.0.14`) are left as they are, although they look like addresses. A name the config does not hold (a person, a street, a customer in a sentence) cannot be found, which is why you read the text first. A word of yours that happens to be an id in the config is replaced too: a device called `meter` turns "the meter" into "the device-1".

The fingerprint is twelve hex digits made from the code, the command and the error with numbers and placeholders taken out, so the same bug has the same fingerprint on another site. `draft` searches the repository's issues for it (the one request it makes, without a login) and lists what it finds; `report send <draft> --to <number>` then adds your report to that issue as a comment instead of opening a second one.

`report send` runs the same replacements over the draft once more, so a line you added by hand is covered, and then:

- with the [GitHub CLI](https://cli.github.com) signed in (`gh auth login`) it says what it would file, where and under which account, and with `--yes` and the `--digest` it printed files it: the digest stands for the text you read, so a draft that changed since is shown again instead (when `gh` does not finish within 30 seconds, the code is `report-unconfirmed`: look at the repository's issues before sending again);
- without it, or with `--link`, it prints a link that opens GitHub's issue form with the text filled in, for you to submit in a browser;
- without a GitHub account, the file is the report: pass it on to whoever supports the gateway.

The same two steps are the MCP tools `report_draft` and `report_send`, which files only with `confirmed: true` and the `digest` of the text you read. The setup guide's "Report a bug" tells an agent when to offer a report and to ask first.
