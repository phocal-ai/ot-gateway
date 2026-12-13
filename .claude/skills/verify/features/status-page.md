# Status page

A person opens the gateway's status page: the Status tab with a card each for the Broker, the Devices, the Buffer and the Machine, a card per device with its points, Recent events; a device's dialog; the Points table; the Messages table. It is served by the gateway itself on the port of its `status` block.

**TLA+ rules:** none directly; during a broker outage the Broker and Buffer cards show `Outbox.tla`'s outbox from the user's side.

**Budget:** 3 s (`$S page`); a Claude Code cloud container (Linux x86_64, 4 vCPUs), slowest of three runs on 2026-12-13.

## Sub-features

- `page-cards`: `button "Broker: connected, …"`, `button "Devices: 3/3, devices answering…"`, `button "Buffer: …"`.
- `page-device-cards`: one `button "<device> … ok …"` per device.
- `page-device-dialog`: `dialog "heat-pump"`, Answering, four point links (the run config adds a writable `setpoint`), Esc closes it.
- `page-points`: `searchbox "Search points"`, one row per point (`<point> · …`).
- `page-messages`: `searchbox "Search messages"`, the health topic and every `$meta`.

## How to get to it (user POV)

- `http://127.0.0.1:<status port>/` in a browser (`pnpm demo` and an installed gateway: `:8080`; a verification run: `STATUS_PORT` in `run.env`).
- The navigation `Pages`: Status, Points, Messages, Settings.

## Driving it with control.sh

Preconditions: the baseline (the page shows every `$meta` as soon as every device is ok, so no minute's wait); Playwright installed (see the skill's Gotchas).

- **The whole flow:** `$S page` → `ok page status broker card: connected`, `ok page status devices card: 3/3`, `ok page status device cards`, `ok page device dialog: heat-pump dialog opened, Answering, 4 point(s)`, `ok page device dialog closes`, `ok page points table: 9 rows`, `ok page messages table: health topic listed, 9 $meta topic(s)`, `ok page no page or console errors`. CI runs this flow as the `page` job on pull requests that change the page, the gateway or a package it runs (`ci.yml` has the paths).
- **During a broker outage:** `$S page <label> --expect broker-down` → the Broker card not connected and the Buffer card with values waiting.
- **Evidence:** `evidence/<label>-1-status.png`, `-2-device-heat-pump.png`, `-3-points.png`, `-4-messages.png`, each with its `.aria.yml`, and `<label>-page.json`.

## Gotchas

- The page is a static export of `apps/web` served by the gateway: a change to `apps/web` needs `pnpm --filter @ot-gateway/web build` (launch builds only when `apps/web/out` has no page at all).
- The Machine card says `starting` for its first minute.
