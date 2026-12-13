# Config save

The config changes through two doors. The status page's Settings tab saves the file and applies it at once; `ot-gateway config set` saves it for the next restart. Either keeps the text before as `.bak`, which `config undo` brings back. A page save over a file that changed since its form opened is refused, and a save the gateway cannot start is rolled back: the previous config runs again and the file holds it.

**TLA+ rules:** `ConfigSave.tla` `NoSilentOverwrite`, `PreviousInBak`, `FileSaysWhatRuns`, `PreviousRunsAgain` (see the [map](./README.md#invariants)).

**Budget:** 78 s (`$S journey config-save`); a Claude Code cloud container (Linux x86_64, 4 vCPUs), slowest of three runs on 2026-12-13.

## Sub-features

- `save-applied`: the Gateway card's form saves "Health message every (s)": the page says saved and applied, the card shows it, the file holds it, `.bak` the text before, `/api/config` runs it.
- `save-conflict`: the form open, `config set` changes the file, Save: the page refuses ("changed since this form opened") and the file keeps the CLI's edit.
- `cli-undo`: `config set` saved a value the gateway does not run yet (it waits for a restart); `config undo` brings the `.bak` back, which is what the gateway runs.
- `save-rolled-back`: the BACnet/IP form with a port another process holds: "Not applied: … The previous config runs again", the file and the gateway on the port before, every device ok.

## How to get to it (user POV)

- The status page: Settings, a card's Edit (Gateway, Broker), the Devices card's forms, `?bacnet=1` for the BACnet/IP form; Save and apply.
- `ot-gateway config get|set|unset|remove|undo` on the config file; `ot-gateway restart` makes a running gateway read a CLI edit.

## Driving it with control.sh

Preconditions: the baseline.

- **The journey:** `$S journey config-save` (about 75 s: a minute of values after the last apply before its check; repeatable on one run) runs every step below and fails at its end when one did. The Settings page steps are `scripts/settings.mjs` (Playwright, ARIA roles and names).
- **Saved from the page:** (30 s, or 40 when the file already holds 30, so a second journey on the run changes something) `ok settings save: the page says saved and applied`, `ok settings save card: … every 30 s`, `ok settings save file: the file holds healthIntervalMs 30000, .bak holds the text before`, `ok settings save runs: /api/config runs healthIntervalMs 30000`; `evidence/config-save-1-save-form.png`, `-1-saved.png`.
- **A conflict:** the form open, `ot-gateway config set healthIntervalMs 45000` on the run's config (`evidence/config-save-conflict-cli.txt`), Save → `ok settings conflict: the page refuses: the file changed since the form opened`, `ok settings conflict file: the file keeps the CLI's healthIntervalMs 45000`; `evidence/config-save-2-conflict.png`.
- **Undo:** the gateway still runs 30000 (the CLI's edit waits for a restart); `$S cfg config undo` → `✓ … is what … .bak was`, then `ok config undo: the file holds healthIntervalMs 30000 again, what the gateway runs`.
- **Rolled back:** `ok settings rollback: the page says: Not applied: the BACnet/IP port … cannot be opened: … in use by another program. The previous config runs again. …`, `ok settings rollback file: the file holds bacnet.port … and the gateway runs …`; `evidence/config-save-3-rollback.png`; `ok doctor: the gateway runs on, every device ok`.
- **After:** `check config-save-after --caused config --since <start>` all ok.

## Gotchas

- An applied config starts the devices' publish windows again: a check within a minute of a save finds no aggregated values yet. The journey waits.
- The saves raise `config-applied` and `config-apply-failed`; a check after them needs `--caused config` (the journey adds `config` to `CAUSED` in `run.env`).
- The browser logs the conflict's 409 and the refused save's 422 as failed loads: `settings.mjs` allows those two, any other console error fails it.
- `FileIsWhole` and `StartsAfterRestart` need a power cut or a process killed mid-apply: the ConfigStore tests, not this journey. `OneApplyAtATime` needs two saves in one apply, which no test drives yet.
- Edits are allowed from loopback without a token (the edit guard, R6.2): drive the page at `127.0.0.1`, as `$S` does.
