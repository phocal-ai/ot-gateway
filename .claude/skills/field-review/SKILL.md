---
name: field-review
description: Weekly review of the gateways running on sites, from their telemetry in Grafana. Reads a week of metrics, logs and failed-cycle traces per site and building against the week before, sorts each finding into a site action, a gateway bug or log noise, writes a private report, and opens up to two pull requests that fix gateway bugs. Use for "/field-review", "weekly review", "what did the sites tell us this week", "review the field telemetry". scripts/field-review.sh runs it every week on a Mac.
allowed-tools: mcp__grafana
---

The gateways on sites send health metrics, logs from info up and sampled traces (every failed cycle, a tenth of the healthy ones) to Grafana Cloud when `ot-gateway telemetry grafana` set them up (`docs/operations.md`, "Telemetry"; `observability/README.md`). This skill turns a week of that into three things: what the people running a site should do, bugs in the gateway fixed by pull requests, and log lines that say nothing.

It reads Grafana through the read-only Grafana MCP and never changes a site: no command to a device, no config edit, no restart, nothing published to a broker. `/health` is the daily check of the same data; this is the weekly one that looks for patterns and fixes them.

Datasource UIDs: `grafanacloud-prom` (metrics), `grafanacloud-logs` (Loki), `grafanacloud-traces` (Tempo), `grafanacloud-usage` (billing). The window `$W` is `7d` unless the person names another; the week before is the same query with `offset 7d`. Run the queries of a section in parallel.

## 1. Which gateways spoke

- `count by (site, building, instance, deployment_environment) (max_over_time(ot_gateway_device_last_success_timestamp_seconds[$W]))`: every gateway that exported this week. Leave out `deployment_environment` values that are a laptop or CI (`development`, `test`, `ci`) unless nothing else is there; say which were left out.
- `max by (site, building, instance) (max_over_time(ot_gateway_device_last_success_timestamp_seconds[$W]))` against `time()`: one that went quiet before the end of the week stopped exporting (switched off, offline or its token revoked). That is a site finding, with the time it went quiet.
- If no gateway exported this week, write a short report that says so and stop.

## 2. What happened, per site and building

Each query once for `$W` and once with `offset 7d`, grouped by `site, building, device`:

- **Cycle outcomes:** `sum by (site, building, device, outcome) (increase(ot_gateway_poll_cycles_total[$W]))`. A non-`ok` share above 1 % of a device's cycles is a finding; so is one that doubled since last week.
- **Read failures by reason:** `sum by (site, building, device, reason) (increase(ot_gateway_read_failures_total[$W]))` and per point `sum by (site, building, device, reason) (increase(ot_gateway_point_read_failures_total[$W]))`. The point names are in the log lines (section 3).
- **Stale stretches:** `max_over_time((time() - ot_gateway_device_last_success_timestamp_seconds)[$W:5m]) > 120`: the longest a device went without a good read.
- **Restarts:** `sum by (site, building, device) (increase(ot_gateway_device_restarts_total[$W]))`.
- **Driver refusals:** `sum by (site, building, device, exception) (increase(ot_gateway_driver_refusals_total[$W]))`, and connects that failed: `sum by (site, building, device, outcome) (increase(ot_gateway_driver_connects_total{outcome!="ok"}[$W]))`.
- **Slow polls:** `histogram_quantile(0.95, sum by (site, building, device, le) (rate(ot_gateway_poll_duration_seconds_bucket[$W])))`, flagged above half the device's poll interval (in the config when the person has it; otherwise above 5 s).
- **Broker and buffer:** `sum by (site, building, outcome) (increase(ot_gateway_mqtt_connects_total[$W]))`, `max by (site, building) (max_over_time(ot_gateway_buffer_rows[$W]))`, `sum by (site, building, reason) (increase(ot_gateway_buffer_dropped_total[$W]))`, `sum by (site, building, operation) (increase(ot_gateway_buffer_failures_total[$W]))`, `sum by (site, building, operation) (increase(ot_gateway_history_failures_total[$W]))`. A dropped buffer row is a lost value: always a finding.
- **Telemetry itself:** `sum by (site, building, signal) (increase(ot_gateway_telemetry_export_failures_total[$W]))`. Failures mean the picture above has holes; say so next to the findings of that site.

## 3. What the logs say

On `grafanacloud-logs`, `service_name="ot-gateway"`; `site`, `building`, `device`, `reason` and `error` are structured metadata.

- **Volume by level:** `sum by (detected_level) (count_over_time({service_name="ot-gateway"} [$W]))`, against last week.
- **The loudest warnings and errors:** `topk(20, sum by (site, building, device, reason) (count_over_time({service_name="ot-gateway"} | detected_level=~"warn|error" [$W])))`, then a few lines of each with `{service_name="ot-gateway"} | detected_level=~"warn|error" | reason="<reason>"`, limit 5. Group lines that differ only in a number, an address or a time as one message.
- A message that comes more than about once an hour from one device for days is a state logged on every cycle, not a transition (`.claude/rules/edge.md`, "Log transitions, not states"): **log noise**, a gateway fix.

## 4. Failed cycles, from the traces

Every failed cycle is traced. On `grafanacloud-traces`:

- `{resource.service.name="ot-gateway" && name="Device.pollCycle" && span.ot_gateway.outcome != nil}`, limit 20, over `$W`. Only a cycle that went wrong carries `ot_gateway.outcome` (`read_failed` with `ot_gateway.reason`, `publish_failed`, `timed_out`). Group by `span.ot_gateway.site`, `span.ot_gateway.building`, `span.ot_gateway.device`, the outcome and the reason.
- For the two or three biggest groups, open one trace each (the server's Tempo trace tool, by trace ID) and read which child span failed and how long each took. A cycle whose root carries `ot_gateway.spans_dropped` was cut at 256 spans; say so rather than reading the gap as missing work.
- Rate of the failures over time: `{resource.service.name="ot-gateway" && name="Device.pollCycle" && span.ot_gateway.outcome != nil} | rate() by (span.ot_gateway.outcome)` with `query_tempo_metrics`. A failure that comes at the same minute every hour or day points at the site (a backup job, a controller's own schedule), not the gateway.

## 5. Budget

Run the budget query of `/health` (`.claude/skills/health/SKILL.md`, section 1) once. One line in the report; a finding only at 70 % of a quota or more.

## 6. Sort each finding

Every finding goes into exactly one of these, with its evidence (the numbers this week and last, the query, a trace ID):

- **Site action:** what a person on the site should look at: a device offline or answering slowly, a wrong address or unit id, a point the device refuses (`unknown-object`, `illegal-data-address`), the network, the broker, a revoked telemetry token. Give the command they run next (`ot-gateway doctor`, `status`, `events --since 7d`, `read <device>/<point>`, `explain <code>`), with the config path they use.
- **Gateway bug:** the gateway does something wrong with what the site gave it: a cycle that fails where every read succeeded, a retry that never backs off, a timeout that does not fire, a value or reason misclassified, a stall, memory or buffer rows that grow without limit, a span or metric that lies, a reason of `unknown`.
- **Log noise:** section 3's states logged as if they were transitions, a warning for something that is fine, a level too loud.

When a finding could be either a site action or a bug, say what would tell them apart and put it under site action until the evidence is there. Never guess a bug from one cycle.

## 7. Write the report

The report is private and names the sites: write it to `$FIELD_REVIEW_REPORT_DIR/<YYYY-MM-DD>.md`, or `plans/field-review/<YYYY-MM-DD>.md` in the checkout when that variable is not set (`plans/` is git-ignored). Never commit it, paste it into a pull request or an issue, or send it anywhere else.

1. One verdict line: **Quiet**, **Watch** or **Act**, and why.
2. **Sites:** one short block per site and building: the gateways, cycles and their outcome shares against last week, and the site actions.
3. **Gateway bugs** and **Log noise:** each with its evidence and what happened to it (a pull request link, or why not).
4. **Budget:** one line.
5. **Next week:** what to look at again, if anything.

## 8. Fix gateway bugs and noise

At most two pull requests per run, the clearest findings first. For each one:

1. Reproduce it without the site: a test against the simulator (`packages/simulator`, `ot-gateway simulate bacnet|modbus`) or a unit test that fails before the fix (REVIEW.md: a bug fix comes with a test that fails without it). If it cannot be reproduced, it stays in the report as a finding with what was tried; no pull request.
2. Branch off `origin/dev` as `field-review/<short-topic>`, fix it following `CLAUDE.md`, `RULES.md` and `REVIEW.md`, and run `pnpm check`.
3. Run `/code-review` on the diff and fix what it finds.
4. Commit with a `Verified-by:` trailer naming the test and `pnpm check`, push the branch and open a pull request against `dev` with `gh`.

The repository is public. The pull request, its commits and its branch name carry no site, building, device, point or person name, no address, host or instance, no trace ID, and no controller or router brand (R8.1, R8.2). Describe the bug by what the gateway did ("a BACnet device that answers ReadPropertyMultiple with an abort for one object made every cycle of that device fail"), cite the test that shows it, and say it came from the weekly field review. Run `pnpm rules` before pushing; it checks the brand list.

The pull request stays open for a person (or a thread that takes it over) to review and merge; this skill never merges, never pushes to `dev` or `main`, and never force-pushes.

## Finish

End with three lines: the verdict, the report's path, and the pull requests opened (links), or "none". `scripts/field-review.sh` shows them as a notification.
