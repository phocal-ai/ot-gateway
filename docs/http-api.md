# HTTP API

Every gateway with a `status` block answers on a small local HTTP API: the status page and the CLI's `status`, `events`, `history`, `messages`, `logs` and `audit` read it. This page lists the answers they read; the status page's settings use more, behind the edit guard [Security](security.md) describes.

## Times

All times are Unix ms on the gateway's wall clock; `now` in an answer is the gateway's clock when it answered. The CLI's `--json` adds a local ISO string next to each (`atLocal`, see [The CLI from npm](operations.md#the-cli-from-npm)); the API does not.

## Status

`GET /api/status[?points=none][&alarms=recent|none]`

`{site, building, id, since, now, broker, buffer?, host?, devices: [{id, protocol, host?, status, pollIntervalMs, reason?, failingSince?, lastError?, failures?, lastSuccess?, pointCount, points: [{id, name, unit?, writable, value?, ts?, alarmWhen?, alarmActive?}]}], alarms?: [{device, point, alarmWhen, active?, since?, raised, flapping, pattern?}], debug?: {until, active, readOnly}, certificates?: [{use, setting, file, subject, issuer, validFrom, validTo}], commands}`; `certificates` lists the [certificate files](status-and-events.md#certificates) the config names; `debug` is there while the gateway runs with `--debug`: `until` when debug mode ends (or ended), `active` whether it is on now, `readOnly` whether commands are refused, which they stay until the gateway stops; `alarms` lists every alarm point, also with `points=none` (not with `alarms=none`; `alarms=recent`, which the status page asks for its Alarms badge, lists only those active, flapping or raised in the last 15 minutes and needs a gateway of this release or later, which an older one answers with 400), `raised` counting the last 15 minutes.

## Points

`GET /api/points`

`{points: [{device, id, name, unit?, writable, topic, source, read, cov, publish, limits?, scaling?, brick?, haystack?}]}`, every configured point in config order.

## Values

`GET /api/values?points=device/point,...`

`{readings: [{device, point, value?, ts?}]}`.

## Messages

`GET /api/messages`

`{messages: [{topic, payload, truncated, retained, at, count, delivered, notSent, lost}], droppedTopics, page}`, sorted by topic: the first 500 topics unless the request asks for another page (`offset`, `limit` up to 500) or for the topics that match (`query`, `kind`). `page` says where this one starts and how many topics there are in all.

## Messages in a window

`GET /api/messages/window?since=<ms>`

the same, with `count`, `delivered`, `notSent` and `lost` from `since` to now in whole minutes (the minute `since` falls in counts whole, at most the last 60 minutes), only the topics with a message in it, and `window: {from, to}` where the counts start and end.

## One topic's messages

`GET /api/messages/topic?topic=<topic>&since=<ms>`

the messages the gateway keeps for one topic, newest first (`messages`: `payload`, `truncated`, `at`, `afterMs`: how long after the one kept before it, on the monotonic clock), from `since` when given (measured back from now on the monotonic clock), and `kept`, how many it keeps per topic right now (100 on a site of up to 200 topics, fewer on a larger one, at least 10). An unknown topic has none.

## Events

`GET /api/events[?after=<id>|since=<ms>]`

`{now, capacity, dropped, events: [{id, at, type, ...}], valueEvents?: [...]}`, oldest first; `type` is `gateway-started`, `device-failing` (`lastReadAt?`), `device-recovered` (`lastReadAt?`, `failingSince?`, `noDataMs?`), `broker-disconnected`, `broker-connected` (`retries?`: the dials that failed during the outage it ends), `buffer-drained`, `config-applied`, `config-apply-failed`, `alarm-raised`, `alarm-cleared` (both with `afterOutage?` and `unknownMs?`), `alarm-flapping` or `alarm-settled`; `valueEvents` (present when there are any) are `counter-went-back` and `counter-jumped` (`{device, point, unit?, from, to}`, the jump with `elapsedMs` and `usualPerHour?`, absent when the gateway did not know the counter's pace yet), in the same ring and the same sequence of ids.

## Logs

`GET /api/logs[?level=info|warn|error&since=<ms>|after=<id>]`

`{now, lines: [{id, at, level, message, annotations?, cause?, cut?}], maxLines, maxBytes, dropped}`, oldest first: the gateway's recent log lines ([Logs and bug reports](logs-and-reports.md)).

`GET /api/audit?log=runs|changes|access|refused|commands[&since=<ms>][&after=<seq>]`

`{now, entries: [{record, prev, hash}], more}`, oldest first, up to 1,000 at a time: the [audit log](audit-log.md). `record` is the entry's JSON text and `hash` the SHA-256 of `prev`, a line feed and `record`. With `more`, ask again with `after` set to the last entry's `seq`. A gateway that keeps none answers 503 with the reason.

## History

`GET /api/history?device=&point=[&from=&to=&buckets=&changes=true]`

`{device, point, from, to, stepMs, resolution: "read"|"minute", buckets: [{t, min, max, avg, count, first?, last?}], changes?: {list: [{t, value}], truncated}}`, buckets without a read left out, `first` and `last` the times of the bucket's first and last read (absent for minutes rolled up before the gateway kept them), `t` a whole multiple of `stepMs`; `changes` (asked for, and a range that starts within the last day) is the first read and every read whose value differed from the one before, at most 200; 404 without a history, 400 for a point the config does not have.
