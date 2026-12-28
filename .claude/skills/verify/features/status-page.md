# Status page

A person opens the gateway's status page: the Status tab with a card each for the Broker, the Devices, the Buffer and the Machine, the Alarms badge in the header, a list with a row per device, Recent events; the dialogs these open (Alarms, Devices, every event with search and a filter, a device's); the Points table; the Messages table. It is served by the gateway itself on the port of its `status` block.

**TLA+ rules:** none directly; during a broker outage the Broker and Buffer cards show `Outbox.tla`'s outbox from the user's side.

**Budget:** 4 s (`$S page`); a Claude Code cloud container (Linux x86_64, 4 vCPUs), slowest of six runs on 2026-12-14, on a run that had its first incident (see Gotchas). Raised from 3 s on purpose: the drive now also opens the Alarms, Devices and Events dialogs.

## Sub-features

- `page-cards`: `button "Broker: connected, …"`, `button "Devices: 5/5, devices answering…"`, `button "Buffer: …"`.
- `page-device-cards`: one `button "<device> … ok …"` per device, in the Devices list (rows, in config order).
- `page-alarms`: `button "Alarms: <headline>. Details"` in the header opens `dialog "Alarms"`; Esc closes it.
- `page-devices-dialog`: the Devices card opens `dialog "Devices"` with 3 Answering; Esc closes it.
- `page-events-dialog`: Recent events' `button "Show all (N)"` opens `dialog "Events"`, `list "Events, newest first"` with rows, `searchbox "Search the events"` says `No event matches.` for a search with no match; Esc closes it.
- `page-device-dialog`: `dialog "heat-pump-1"`, Answering, four point links (the run config adds a writable `setpoint`), Esc closes it.
- `page-points`: `searchbox "Search points"`, one row per point (`<point> · …`).
- `page-messages`: `searchbox "Search messages"`, the health topic and every `$meta`.
- `page-security-headers`: `/` and `/api/status` answer with `content-security-policy` (`frame-ancestors 'none'`), `x-frame-options: deny`, `x-content-type-options: nosniff`, `referrer-policy: no-referrer`, `cross-origin-opener-policy: same-origin` and `cross-origin-resource-policy: same-origin`.

## How to get to it (user POV)

- `http://127.0.0.1:<status port>/` in a browser (`pnpm demo` and an installed gateway: `:8080`; a verification run: `STATUS_PORT` in `run.env`).
- The navigation `Pages`: Status, Points, Messages, Logs, Settings.
- With `status.tls` (a certificate and key) and a LAN `bindAddress`, the page is `https://<host>:8443/` (`status.tls.port`), and plain HTTP stays on 127.0.0.1 only. The run binds to loopback without TLS, so the drive does not cover the TLS listener; see `docs/configuration.md`.

## Driving it with control.sh

Preconditions: the baseline (the page shows every `$meta` as soon as every device is ok, so no minute's wait); Playwright installed (see the skill's Gotchas).

- **The whole flow:** `$S page` → `ok    page security headers on /`, `ok    page security headers on /api/status` (the headers in `evidence/<label>-headers-*.txt`), then `ok page status broker card: connected`, `ok page status devices card: 5/5`, `ok page status device cards`, `ok page alarms dialog: badge "…", dialog opened`, `ok page devices dialog: Answering 5 of 5`, `ok page events dialog: N event(s), N row(s) drawn, a search with no match says so`, `ok page device dialog: heat-pump-1 dialog opened, Answering, 4 point(s)`, `ok page device dialog closes`, `ok page points table: 19 rows`, `ok page messages table: health topic listed, 19 $meta topic(s)`, `ok page no page or console errors`. CI runs this flow as the `page` job on pull requests that change the page, the gateway or a package it runs (`ci.yml` has the paths).
- **During a broker outage:** `$S page <label> --expect broker-down` → the Broker card not connected and the Buffer card with values waiting.
- **Evidence:** `evidence/<label>-1-status.png`, `-1b-alarms.png`, `-1c-devices.png`, `-1d-events.png`, `-2-device-heat-pump-1.png`, `-3-points.png`, `-4-messages.png`, each with its `.aria.yml`, and `<label>-page.json`.

## Gotchas

- The page is a static export of `apps/web` served by the gateway. Launch builds it through turbo every time (a cache hit when nothing changed), so the page is never older than the checkout.
- The bench's breaker raises and clears an alarm every 30 s, so the Alarms badge reads `1 alarm active` or `No alarm active, 1 raised in the last 15 min` depending on the moment; the drive checks the badge and its dialog, not the count.
- Recent events has no "Show all" until the first incident (the breaker's first alarm, within 42 s of launch: it trips within 30 s and is read every 10 s; or a fault). A drive right after launch waits for it, up to 45 s, so it takes up to that much longer than its budget.
- The Machine card says `starting` for its first minute.
