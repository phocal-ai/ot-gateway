# @ot-gateway/history

The gateway's own history of every read, in a SQLite file of its own (`history.path`), behind the status page's charts, `GET /api/history` and `ot-gateway history`.

- Every read the pipeline hands over (through core's `HistorySink`), whatever the point's publish mode: the history is what the device said, not what went to the broker
- Kept raw for a day, and per minute (minimum, maximum, sum, count, first and last read) for `retentionDays` (7 by default); older rows are deleted every hour
- Written in batches every 30 seconds in one transaction to spare the SD card; a query merges the reads still waiting in memory, so a chart is complete up to now
- Never waits for the disk on the event loop: SQLite does no fsync of its own, `src/Checkpoint.ts` syncs its files on Node's thread pool in the order that keeps them whole through a power cut (the `history-checkpoint` TLA+ model)
- Bounded memory: while the file cannot be written (a full disk, say) the oldest waiting reads are dropped and counted
- A file that cannot be opened, or goes corrupt while running, is moved aside; the gateway runs on without history and says so once in the log and in `ot_gateway_history_disabled`. History never costs a read or a publish
- Rows are decoded with Schema on the way out: SQLite is a boundary

[docs/configuration.md](../../docs/configuration.md#history) has the `history` block.

Part of [OT Gateway](../../README.md).
