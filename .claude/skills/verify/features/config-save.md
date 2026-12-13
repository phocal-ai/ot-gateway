# Config save

The config changes through two doors. The status page's Settings tab saves the file and applies it at once; `ot-gateway config set` saves it for the next restart. Either keeps the text before as `.bak`, which `config undo` brings back, and so does the page's Undo, as a save of that text. A page save over a file that changed since its form opened is refused, and a save the gateway cannot start is rolled back: the previous config runs again and the file holds it.

**TLA+ rules:** `ConfigSave.tla` `NoSilentOverwrite`, `PreviousInBak`, `RolledBackKeepsBak`, `FileSaysWhatRuns`, `PreviousRunsAgain` (see the [map](./README.md#invariants)).

**Budget:** 84 s (`$S journey config-save`); a Claude Code cloud container (Linux x86_64, 4 vCPUs): 78 s as the slowest of three runs on 2026-12-13, plus the buffer, history and undo steps, measured once since (81 s).

## Sub-features

- `save-applied`: the Gateway card's form saves "Health message every (s)": the page says saved and applied, the card shows it, the file holds it, `.bak` the text before, `/api/config` runs it.
- `save-conflict`: the form open, `config set` changes the file, Save: the page refuses ("changed since this form opened") and the file keeps the CLI's edit.
- `cli-undo`: `config set` saved a value the gateway does not run yet (it waits for a restart); `config undo` brings the `.bak` back, which is what the gateway runs.
- `blocks`: the Buffer card's form saves "Holds up to (messages)" and the gateway runs it; the History card's form turns the history off after a confirmation (saved now, applied by a restart) and the card offers Turn on.
- `page-undo`: the saved note's Undo names what going back changes ("history added"), "Go back and apply" puts the text from before the last save back and its `.bak` holds what it replaced; a second undo offers the change again.
- `save-rolled-back`: the BACnet/IP form with a port another process holds: "Not applied: … The previous config runs again", the file and the gateway on the port before, every device ok, and `.bak` as it was before that save.

## How to get to it (user POV)

- The status page: Settings, a card's Edit (Gateway, Broker, Buffer, History; Turn on for a buffer or history that is off), Undo on a save's note or "Undo the last change…" on the Gateway card, the Devices card's forms, `?bacnet=1` for the BACnet/IP form; Save and apply.
- `ot-gateway config get|set|unset|remove|undo` on the config file; `ot-gateway restart` makes a running gateway read a CLI edit.

## Driving it with control.sh

Preconditions: the baseline.

- **The journey:** `$S journey config-save` (about 75 s: a minute of values after the last apply before its check; repeatable on one run) runs every step below and fails at its end when one did. The Settings page steps are `scripts/settings.mjs` (Playwright, ARIA roles and names).
- **Saved from the page:** (30 s, or 40 when the file already holds 30, so a second journey on the run changes something) `ok settings save: the page says saved and applied`, `ok settings save card: … every 30 s`, `ok settings save file: the file holds healthIntervalMs 30000, .bak holds the text before`, `ok settings save runs: /api/config runs healthIntervalMs 30000`; `evidence/config-save-1-save-form.png`, `-1-saved.png`.
- **A conflict:** the form open, `ot-gateway config set healthIntervalMs 45000` on the run's config (`evidence/config-save-conflict-cli.txt`), Save → `ok settings conflict: the page refuses: the file changed since the form opened`, `ok settings conflict file: the file keeps the CLI's healthIntervalMs 45000`; `evidence/config-save-2-conflict.png`.
- **Undo:** the gateway still runs 30000 (the CLI's edit waits for a restart); `$S cfg config undo` → `✓ … is what … .bak was`, then `ok config undo: the file holds healthIntervalMs 30000 again, what the gateway runs`.
- **Buffer and history:** `ok settings buffer: the page says saved and applied: buffer changed; the file holds buffer.maxRows 50000, /api/config runs 50000`, `ok settings history off: asked "Turn the history off? …"; the page says history removed, after a restart; the card offers Turn on; the file has no history block`; `evidence/config-save-4-buffer-form.png`, `-4-history-form.png`, `-4-history-off.png`.
- **Undo from the page:** `ok settings undo names the change: going back changes: history added`, `ok settings undo: the page says it went back; the file holds the text from before the last save, .bak what it replaced`, `ok settings undo again: a second undo offers the change back: history removed`; `evidence/config-save-5-undo.png`, `-5-undone.png`.
- **Rolled back:** `ok settings rollback: the page says: Not applied: the BACnet/IP port … cannot be opened: … in use by another program. The previous config runs again. …`, `ok settings rollback file: the file holds bacnet.port … and the gateway runs …`, `ok settings rollback backup: .bak is as it was before the save that did not start (the same text)`; `evidence/config-save-3-rollback.png`; `ok doctor: the gateway runs on, every device ok`.
- **After:** `check config-save-after --caused config --since <start>` all ok.

## Gotchas

- An applied config starts the devices' publish windows again: a check within a minute of a save finds no aggregated values yet. The journey waits.
- The saves raise `config-applied` and `config-apply-failed`; a check after them needs `--caused config` (the journey adds `config` to `CAUSED` in `run.env`).
- The browser logs the conflict's 409 and the refused save's 422 as failed loads: `settings.mjs` allows those two, any other console error fails it.
- `FileIsWhole` and `StartsAfterRestart` need a power cut or a process killed mid-apply: the ConfigStore tests, not this journey. `OneApplyAtATime` needs two saves in one apply, which no test drives yet.
- Edits are allowed from loopback without a token (the edit guard, R6.2): drive the page at `127.0.0.1`, as `$S` does.
