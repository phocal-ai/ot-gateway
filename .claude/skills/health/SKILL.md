---
name: health
description: Check OT Gateway's observability through the Grafana MCP. Covers gateway health (stale devices, failing reads or publishes, warnings), Claude Code sessions in this repo (token usage, failing tools and hooks), and a projection of Grafana Cloud free-plan usage against its quotas. Use for "/health", "is everything healthy", "check the dashboards", "are we within the free tier", "grafana usage".
allowed-tools: mcp__grafana__query_prometheus, mcp__grafana__query_loki_logs, mcp__grafana__query_tempo_metrics, mcp__grafana__search_tempo_traces, mcp__grafana__list_prometheus_metric_names, mcp__grafana__list_prometheus_label_values
---

Check health through the read-only Grafana MCP and report findings, not raw query dumps. Run the queries in each section in parallel. All of them were verified against the stack. If one returns nothing, say what that means (see the notes) rather than guessing.

Datasource UIDs: `grafanacloud-prom` (metrics), `grafanacloud-logs` (Loki), `grafanacloud-traces` (Tempo), `grafanacloud-usage` (billing).

The window is the last 24h unless the user names another. Use `$W` below for that window.

## 1. Free-plan budget (always run; this is the priority)

The stack is on the Grafana Cloud free plan (`observability/README.md`, "Free-plan budget"). Logs and traces usage is month-to-date GB and resets on the 1st.

Instant query on `grafanacloud-usage`:

```promql
label_replace(max_over_time(grafanacloud_instance_active_series[1d]) / on() group_left grafanacloud_org_metrics_included_series, "q", "series_peak_ratio", "", "")
or label_replace(avg_over_time(sum(grafanacloud_instance_samples_per_second)[1d:5m]) * 60 / avg_over_time(sum(grafanacloud_instance_active_series)[1d:5m]), "q", "dpm_per_series_1d_avg", "", "")
or label_replace(grafanacloud_org_metrics_billable_series, "q", "billable_series", "", "")
or label_replace(grafanacloud_org_logs_usage / scalar((day_of_month() - 1) + hour() / 24 + minute() / 1440) * scalar(days_in_month()), "q", "logs_gb_month_projection", "", "")
or label_replace(clamp_min(delta(grafanacloud_org_logs_usage[1d]), 0) * scalar(days_in_month()), "q", "logs_gb_month_at_24h_rate", "", "")
or label_replace(grafanacloud_org_traces_usage / scalar((day_of_month() - 1) + hour() / 24 + minute() / 1440) * scalar(days_in_month()), "q", "traces_gb_month_projection", "", "")
or label_replace(clamp_min(delta(grafanacloud_org_traces_usage[1d]), 0) * scalar(days_in_month()), "q", "traces_gb_month_at_24h_rate", "", "")
or label_replace(grafanacloud_org_metrics_overage + grafanacloud_org_logs_overage + grafanacloud_org_traces_overage, "q", "overage", "", "")
```

Limits: 10,000 series, 1 DPM per series, 50 GB logs, 50 GB traces. **Project with the higher of the two log/trace numbers.** On days 1–2 of the month the month-to-date number is noisy, and the 24h rate is the better signal.

| Projection of a quota | Verdict                                                                                                         |
| --------------------- | --------------------------------------------------------------------------------------------------------------- |
| < 70%                 | OK                                                                                                              |
| 70–90%                | **Warn.** Name the top consumer and the cheapest fix                                                            |
| ≥ 90%, or overage > 0 | **Act now.** Propose the fix as a change; the user's rule is to optimize _before_ the quota runs out, not after |

`billable_series` is what Grafana bills; it already folds DPM in, so compare it against 10,000 too. `dpm_per_series_1d_avg` is a 1-day average because the instant sample rate is bursty (peaks above 1 are normal). An average above 1 means some job exports faster than once a minute and is billed multiple times. Find the top consumers on `grafanacloud-prom`:

- Series: `topk(10, count by (job) ({__name__=~".+"}))`
- Per-metric for one job: `topk(10, count by (__name__) ({job="<job>"}))`

Fixes, cheapest first:

1. Export interval of 60s (`OTEL_METRIC_EXPORT_INTERVAL`).
2. Trace sampling (`OTEL_TRACES_SAMPLER=traceidratio`, `OTEL_TRACES_SAMPLER_ARG`).
3. Drop a high-cardinality attribute or histogram buckets (the per-point gauge is already gone and the cycle histogram has 5 buckets).
4. Find what logs on every cycle instead of on a transition (`.claude/rules/edge.md`, "Log transitions, not states") and fix it.

## 2. Gateway health

Metrics are `ot_gateway_*` on `grafanacloud-prom`, labelled `site`, `building`, `device` and `deployment_environment`. Instant queries, each over the window: a gateway that stopped exporting sends nothing, so a query without a range shows it as no data, which reads as healthy.

- **Gateways and when each last exported:** `time() - max by (site, building, instance, deployment_environment) (max_over_time(timestamp(ot_gateway_device_last_success_timestamp_seconds)[$W:5m]))`: one row per gateway that exported in the window, with the seconds since it last did. Under about 600 it is exporting now. More is a gateway **gone quiet**: switched off, off the network or with a revoked token. That is a finding with the time, and nothing else about that gateway can be judged from now on (normal for a dev laptop, or a field-test laptop that left the building). No rows at all means no gateway exported in the window: report "no gateway exported", never "healthy".
- **Stale devices** (no successful read for over 2 min): `time() - max by (site, building, device) (max_over_time(ot_gateway_device_last_success_timestamp_seconds[$W])) > 120`. For a gateway that exports now, this is a device that stopped reading. For one gone quiet, the age only says when it was last seen; report the gateway, not each device.
- **An empty or failed answer is not a pass.** A query that errors, times out or returns nothing where the first query showed gateways means the check could not be made; say so.
- **Cycle outcomes:** `sum by (device, outcome) (increase(ot_gateway_poll_cycles_total[$W]))`. Any non-`ok` outcome is a finding; give its share of the device's cycles.
- **Read failures by reason:** `sum by (device, reason) (increase(ot_gateway_read_failures_total[$W]))`
- **Publish failures:** `sum by (device) (increase(ot_gateway_publish_failures_total[$W]))`
- **Slow polls:** `histogram_quantile(0.95, sum by (device, le) (rate(ot_gateway_poll_duration_seconds_bucket[$W])))`. Flag p95 above half the poll interval.

Logs on `grafanacloud-logs` (`service_name="ot-gateway"`; `device`, `reason` and `error` are structured metadata):

- **Warning counts:** `sum by (detected_level) (count_over_time({service_name="ot-gateway"} [$W]))`
- **The latest warnings**, limit 10: `{service_name="ot-gateway"} | detected_level=~"warn|error"`

Traces on `grafanacloud-traces`: failed cycles carry `span.ot_gateway.outcome`. To get an example trace ID for a finding, run `{resource.service.name="ot-gateway" && span.ot_gateway.outcome != nil}`. Traces are sampled, so a missing trace is not proof that nothing failed; use the metrics for that.

## 3. Claude Code in this repo

Loki, `{service_name="claude-code"}`. The repo is structured metadata, so filter after the selector. It is `ot-gateway`, and `plenum` before the repo was renamed, hence `vcs_repository_name=~"ot-gateway|plenum"`:

- **Failing tools:** `sum by (tool_name, success) (count_over_time({service_name="claude-code"} | event_name="tool_result" | vcs_repository_name=~"ot-gateway|plenum" [$W]))`. Report the failure rate per tool. For failures, pull a few lines with `| success="false"` to show the error.
- **Hooks:** `sum by (hook_name) (count_over_time({service_name="claude-code"} | event_name="hook_execution_complete" | vcs_repository_name=~"ot-gateway|plenum" [$W]))`. A Stop hook that keeps blocking means `pnpm check` keeps failing at the end of turns.
- **Usage by model:** `sum by (model) (sum_over_time({service_name="claude-code"} | event_name="api_request" | vcs_repository_name=~"ot-gateway|plenum" | unwrap output_tokens [$W]))`. Swap in `input_tokens`, `cache_read_tokens` or `cache_creation_tokens` for the other token types.
  We use Claude Code on an Anthropic subscription, so nothing is billed per token. What a subscription limits is usage per time window, which tokens measure. Each event's `cost_usd` is Claude Code's estimate at pay-as-you-go API prices. If you report it, label it "API-equivalent estimate, not billed", never as spend.
- **API errors:** `count_over_time({service_name="claude-code"} | event_name="api_error" | vcs_repository_name=~"ot-gateway|plenum" [$W])`

## Report

Lead with a single verdict line: **OK**, **Warn** or **Act now**, plus the reason. Then three short sections:

- **Budget:** one row per quota showing usage, projection and the percentage.
- **Gateway**
- **Claude Code**

Each finding states the evidence (the number, plus the query or a trace ID) and the next step. Leave out sections that are fine beyond one line. Do not change code or config from this skill; propose the change and let the user (or the calling agent) decide.
