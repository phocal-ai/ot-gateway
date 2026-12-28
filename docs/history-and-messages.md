# History and messages

What did a point do, and did its values reach the broker? `ot-gateway history` shows a point over time, `ot-gateway messages` counts what went out per topic, and `ot-gateway watch` shows what arrives at the broker.

## History

`ot-gateway history <device>/<point>` prints what a point did lately, from the gateway's history (`history` in the config; [The history](operations.md#the-history)).

- **The range**: the last 10 minutes in about 10 buckets, unless `--since 30s|10m|2h|1d` and `--buckets N` say otherwise, ending at the gateway's own clock.
- **The points**: a device alone gives all of its points, and several are comma-separated (`meter/power,meter/energy`).
- **Each bucket** is a line in local time with the average and its unit, the minimum, the maximum and the number of reads.
- **The heading** says whether the buckets come from every read (buckets finer than a minute over at most two hours, or a range of an hour or less, that starts within the last day: so the default 10 minutes end at now) or from the per-minute rollups.
- **The newest bucket**, when it reaches past the end of the range, is still filling and is marked `so far` (`soFar: true` in `--json`).

```
plant-1/hall-a gateway main at http://127.0.0.1:8080: the last 2m, until 18:06:53

pv-inverter-1/ac-power (AC power, kW): 12 s buckets from every read
  18:04:48  no reads until the gateway started at 18:05:57
  18:05:48  avg 3.398 kW  min 2.984  max 3.812  (2 reads)
  18:06:00  avg 6.379 kW  min 4.649  max 7.746  (6 reads)
  18:06:12  avg 7.486 kW  min 6.485  max 7.993  (6 reads)
  18:06:24  avg 3.76 kW  min 1.779  max 5.777  (6 reads)
  18:06:36  avg 0.366 kW  min 0.009  max 1.135  (6 reads)
  18:06:48  avg 0.698 kW  min 0.464  max 0.932  (2 reads)  so far
```

### Stretches without reads

A stretch without reads is a line of its own, with its cause when it is known:

- **Before this run's start**: `no reads until the gateway started at 14:44:26`, however the buckets fall. Why reads stopped in an earlier run, the history alone cannot tell.
- **While the device was failing** in this run, its error from the events: `no reads for 2 min 5 s, until 14:48:01: energy-meter-1 failing: connection refused`.
- **A point read by change of value** (BACnet COV, `cov` in `/api/points`) arrives only when it changes, so a stretch without a read while its device answered is no change, not missing reads: `no change for 12 min, until 14:40:00 (it comes on change of value)`. A gap of such a point that a device failure overlaps is split: from the device's last good read to its recovery it is the failure's (`no reads for 2 min 13 s, until 18:35:20: heat-pump-1 failing: …`), before and after it is no change.

A gap runs from the last read before it to the first read after it, to the second, whatever the bucket width. Two buckets that both have reads hide a short outage between them (93 s across a minute boundary leaves both minutes with reads), so reads more than three poll intervals and 30 s apart from one bucket's last read to the next one's first are a gap too, with the same causes (`19:41:20  no reads for 1 min 33 s, until 19:42:53: energy-meter-1 failing: …`); for a point read by change of value only where a device failure overlaps it. An outage inside one bucket stays hidden, as a bucket keeps only its first and last read: `--buckets` or a shorter `--since` makes them finer.

### How buckets fall

- Every bucket is labelled with its start, a whole multiple of its width (15 s buckets at :00, :15, :30, :45), so two runs a few seconds apart give the same buckets. The first bucket can begin up to one width before the range asked for.
- The gateway's start is the `no reads until the gateway started at …` line, or, when the range begins in the bucket it fell in, a line of its own after that bucket (`14:44:26  the gateway started, inside the bucket above`).
- The gateway's answer holds every read up to its `now`, the ones not yet written to its file too (`live: true` in `/api/history`), so the newest bucket is complete. A gateway from before this answered from its file alone and printed `not written yet` for its newest half minute.

### Switches and alarms

A switch or an alarm (a point whose value is true or false) reads as on or off per bucket instead of an average, followed by when it changed, from every read (within the last day; the text lists the first 20, `--json` up to 200):

```
energy-meter-1/breaker-tripped (Breaker tripped): 1 min buckets from every read
  14:22:10  on in 8 of 12 reads
  14:23:10  on in 4 of 12 reads
  14:24:10  off, all 12 reads
  ...
  14:31:10  off, all 5 reads
  changes, from every read:
    14:22:10  off at the first read in this range
    14:22:30  switched on
    14:23:30  switched off
```

### JSON

`--json` gives `{ok, gateway, now, since, series}`, each series as `/api/history` returns it plus the point's `name`, `unit` and `unitLabel`, `boolean: true` for a switch, and its `gaps` (`[{from, to, emptyFrom, emptyTo, cause?}]`, Unix ms: `from` and `to` the last read before the gap and the first after it, `emptyFrom` and `emptyTo` the edges of the empty buckets). Each gap has a `cause` when it is known: `{kind: "gateway-start", started}`, `{kind: "device-failing", since, error}` or, for a point read by change of value, `{kind: "no-change"}`. A gateway without a history, or a point it does not have, is said in words with what to do (the closest point id, or the `history` block to add).

## Messages

`ot-gateway messages [device/point]` prints, per topic, how many messages the gateway published since it started and how many reached the broker (from `/api/messages`), with the last one's time and payload:

```
plant-1/hall-a gateway main at http://127.0.0.1:8080: messages per topic since it started at 08:02:11 (6 h ago)
  energy-meter-1/active-power        4380 sent, 4380 reached the broker,  last 14:32:08  {"value":12.4,"ts":1794403928000}
  energy-meter-1/active-power/$meta     1 sent, 1 reached the broker,  last 08:02:12 retained  {"name":"Active power","unit":"unit:KiloW",…}
```

- **A point's `$meta` line** shows its publish mode instead of the JSON: `publish: every read`, or `publish: on change of value (COV)` for a point read by change of value that sends every read. `--json` adds `publish` to a point's topics.
- **A last line** adds the topics up: `total: 1434 sent (1,420 values, 0 $meta, 14 health), 1429 reached the broker (5 not sent while the broker was away: retained, not buffered, the latest goes out on reconnect)`, with command results and other topics as `other` when there are some. A topic's own line says the same for it, and what did not arrive is split as in [What the numbers mean](#what-the-numbers-mean): waiting in the buffer, retained and not sent, lost. `--json` has the same as `totals` (`{values, meta, health, other, all, delivered, waiting, notSent, lost}`), with `--since` too.
- **Without `--since`** it counts since the gateway started, and says so.
- **`--since 30s|10m|60m`** counts only the last minutes (from `/api/messages/window`), up to an hour back, in whole minutes. The heading says where the window starts (`in the last 5m (from 14:27:00, in whole minutes)`), and only the topics with a message in it are listed. For that the gateway keeps a count per topic per minute for the last hour, about half a kilobyte per topic it keeps (at most 2,000), so at most 1.1 MB; `ot-gateway history` has a point's reads over any range.

The config comes after the points (`ot-gateway messages meter site-1/ot-gateway.json`, or alone: `ot-gateway messages site-1/ot-gateway.json`), as with `status`, `events` and `history`; `--config` works too. `publish` is the one command whose config is only `--config`, since its arguments are the topic and the payload: it refuses a payload that is the path of a JSON file (`publish <topic> ot-gateway.json` would otherwise send the path, and with `--retain` keep it on the broker) and names `--config`.

## Watch the broker

`ot-gateway watch` prints what arrives at the config's broker. It says when it loses the broker and when it is back; with `--seconds` it exits with 1 when the broker was lost and did not come back.

A watch that ends by itself (`--seconds` or `--until-values`) ends with a summary (`{"event": "summary", …}` with `--json`):

- how many of the config's points sent a value, and which did not;
- which send only on change and have not changed yet;
- which are sent less often than the watch lasted and were not due yet.

`--until-values` stops as soon as every point due on a timer within the watch has sent a value, and exits with 1 naming the rest when they have not within `--seconds` (by default the slowest point due within two minutes and 30 s, at least 60 s).

- A point due only after the watch ends, and later than two minutes, is not waited for and not missing (`later`): a 15-minute value does not hold back the answer about every other point, and `status` shows what the gateway read for it. `--seconds` as long as its interval waits for it.
- A watch that saw no value because none was due exits with 1 and `values-not-due`.

When `watch`, `broker` or `publish` cannot connect, the `--json` error has a `hint`, what to check, and a `code`:

- `broker-unreachable`, `broker-timeout`, `broker-login-refused`, `broker-refused`;
- `password-unset` when the config's password variable is empty;
- `tls-file-unusable`, `broker-certificate` and `client-certificate` for an `mqtts://` broker ([tls](configuration.md#tls));
- `no-round-trip` from `broker`, `broker-lost` from `watch`.

A retained message the broker keeps from another gateway, or for a device or point the config does not have (an older config's), is marked `retained (from gateway old-pi)` or `retained (point not in this config)` (`"stale"` in `--json`), and the first one prints, once, how to clear it: `ot-gateway publish <topic> --retain`. The gateway clears the `$meta` of its own points that are gone by itself; the rest it leaves, as nothing says whose they are now.

## What the numbers mean

"Reached the broker" means one thing everywhere: `delivered` in `/api/messages`, per topic and in `ot-gateway messages`' total, and on the Messages tab. `broker.published` is not that number: it counts values sent on, also into the buffer, and no `$meta` or health. After an outage it can be lower than the messages' "reached the broker" (which counts `$meta` and health too) or higher (values still in the buffer); compare it with the messages' `values` instead.

- **`broker.published`** (`/api/status`, gateway-wide): point values the pipeline sent on since start, to the broker or into the buffer; values only, and not "reached the broker". The status page's Broker card calls it "Values sent (to broker or buffer)".
- **`broker.publishFailures`**: publishes that failed with nothing keeping the message: health and `$meta` while the broker was away (retained, so never buffered; the latest goes out again on reconnect), values without a buffer or that the buffer could not store, and messages the broker refused. It is not a loss count: a failed polling cycle or `$meta` batch counts once, and the retained ones are sent again. `buffer.droppedBy.lost` is something else, rows lost with a corrupt or replaced buffer file. Per message, `/api/messages` tells these apart (`notSent`, `lost`).
- **`buffer`**: `written` went into the outbox while the broker was away (or behind older rows), `delivered` came out of it to the broker, `dropped` were given up on, by reason in `droppedBy`; `rows` wait now.
- **`/api/messages` `count`** (per topic): messages the gateway published on that topic since it started, also while the broker was down.
- **`delivered`**: of those, and of ones the buffer kept from before a restart, how many reached the broker (QoS 1 acknowledged by it, QoS 0 written to its connection), straight or from the buffer.
- **`notSent`**: retained messages (health, `$meta`) not sent because the broker was away. They are never buffered, and nothing is missing: the broker gets the latest when the gateway reconnects.
- **`lost`**: messages not sent and kept nowhere (a value without a buffer or one the buffer could not store, a command result, one the broker refused). The rest, `count - delivered - notSent - lost`, waits: in the buffer (or dropped by it, when `buffer.dropped` is above 0), or for the broker without a buffer. `ot-gateway messages` and the Messages tab say each part in words: `12 waiting in the buffer`, `5 not sent while the broker was away: retained, not buffered, the latest goes out on reconnect`, `2 lost: not sent, not buffered`. After an outage with a buffer, once it drained, only the `notSent` of health and `$meta` is left, and it is no loss.
- **`broker-connected` `buffered`**: rows waiting at the moment of the reconnect.
- **`buffer-drained` `delivered`**: messages that went from the buffer to the broker since that reconnect; `buffered` repeats the reconnect's count and `queued` is how many values were stored behind them meanwhile, so `delivered = buffered + queued`, less any the buffer dropped. When the buffer fills and drains again on the same connection, the next event counts from the last drain (`buffered` 0).
