# The MQTT contract

What a consumer sees on the broker is the product. This page says what that is: every topic the gateway publishes or listens on, the shape of every message, and the rules for changing them. Each message has a JSON Schema, so your software or an agent knows what arrives without reading the gateway's code.

The contract is at version **2.2**. A gateway says which version it speaks in its health message.

## Topics

Every topic of a gateway starts with its **topic prefix**, and everything after the prefix has one fixed shape, so a consumer can parse a topic whatever the prefix is. The prefix is `v1/{site}/{building}` unless the config's `topicPrefix` names another ([Topic prefix](configuration.md#topic-prefix)): a gateway with the site `demo-site` and the building `building-a` publishes under `v1/demo-site/building-a/`. The `v1` names the layout of the topics below it. A prefix is one to eight levels, none of them empty, a wildcard or starting with `$`, so the `$`-levels below it can never be mistaken for part of it.

The other variable levels are slugs from the config (lowercase letters, digits, `-` and `_`, at most 64 characters), so they are always valid topic levels.

`{device}` is the connection the gateway reads: a BACnet or Modbus controller, what it buffers, reports health for and sends commands to. It is not always the machine. One controller often runs several pieces of equipment (two air handlers on one controller), so the equipment a point belongs to is in its `$meta` (`equip`), never a topic level: grouping points is a judgement people and agents revise, and a regrouping must not rename a topic, break a dashboard or drop a retained value.

| Topic                                   | Message          | Direction          | Retained | QoS |
| --------------------------------------- | ---------------- | ------------------ | -------- | --- |
| `{prefix}/{device}/{point}`             | `value`          | gateway publishes  | no       | 1   |
| `{prefix}/{device}/{point}/$meta`       | `meta`           | gateway publishes  | yes      | 1   |
| `{prefix}/$gateway/{gateway}/health`    | `health`         | gateway publishes  | yes      | 1   |
| `{prefix}/{device}/{point}/$set`        | `command`        | gateway subscribes | never    | 1   |
| `{prefix}/{device}/{point}/$set/result` | `command-result` | gateway publishes  | no       | 1   |

Everything a gateway does is under its prefix, so one access rule on the broker, `{prefix}/#`, covers a whole gateway: read and write for the gateway, read for software that only reads values. The online health message names the prefix (`"prefix": "v1/demo-site/building-a"`), so a client that finds a gateway by its health knows where all its topics are.

Because `health` and `meta` are retained, the broker alone holds the state of every gateway on it: which are online, which devices fail and why, and every point with its name and unit. With the default prefix, a client that subscribes to `v1/+/+/$gateway/+/health` and `v1/+/+/+/+/$meta` gets all of it in one round trip, with no database or server beside the broker. `#` may only end a filter, so a client that does not know the prefixes subscribes to `$gateway/+/health` under each depth from `+` to `+/+/+/+/+/+/+/+`. `ot-gateway gateways list` and its MCP tools are such a client ([See your whole fleet](fleet.md)), and your own software can be one too.

QoS 1 is capped to what the broker allows. `{prefix}/$gateway/{gateway}/check/…` is the CLI's broker round trip (`ot-gateway broker`) and is not part of the contract; neither is any other topic under `$gateway`.

## Messages

Each message in short. [The schemas](#the-schemas) have every field.

- **`value`**: `{"value": 21.5, "unit": "unit:DEG_C", "ts": 1764075600000}`. `value` is a finite number in engineering units, `true`/`false`, or text for a point that reads a string; a multi-state point sends its state as a whole number from 1, with the state's name in `text` (`{"value": 2, "text": "Auto", …}`). `quality` is there only when the device says something is off about the value: `["fault"]`, `["overridden"]`, `["out-of-service"]` or several of them ([Quality and text](#quality-and-text)). `ts` is when the device was read, so a value buffered through an outage arrives late with its own time. A point in publish mode `aggregate` sends one message per clock-aligned window instead: `value` (the time-weighted average), `min`, `max`, `avg`, `last`, `count`, `from`, `to`, `ts` (= `to`), `partial: true` when the gateway started inside the window, and `quality` with every flag a value of the window carried.
- **`meta`**: `name` (what the site calls the point: its own key or plain words), `unit`, `writable`, `publish` (the point's mode and its settings), and when they apply `description` (what the point is, in a sentence), `cov: true`, `semantics` (what the point is: a Brick class and Haystack tags), `equip`, `alarmWhen` and `gateway` (the id of the gateway that owns it). `equip` is the equipment the point belongs to, `{"id": "ahu-1", "name": "AHU 1", "semantics": {"brick": "AHU", "haystack": ["ahu", "equip"]}}`: one of its device's equipment, or the device itself (its id, also as `name`, and the device's own `semantics`) when the device lists none ([Equipment](configuration.md#equipment)). A point's `semantics` are its own, never inherited from its equipment: what it inherits is which equipment it belongs to. Brick classes are of Brick 1.5.0 and Haystack tags of the Haystack 4.0.0 defs, as `ot-gateway check` holds them; spaces, zones and what feeds or meters what belong to the building model upstream, not to `$meta`. [Equipment as assets](equipment-assets.md) says how a consumer turns `equip` into assets. An empty retained message clears it when the point leaves the config.
- **`health`**: `{"status": "online", "contract": "2.2", "prefix": "v1/demo-site/building-a", "since", "ts", "devices": {id: {status, lastSuccess, reason, failingSince}}, "host": {…}}`, refreshed every `health.intervalMs` and about a second after a device's status changes; `{"status": "offline", "reason": "shutdown" | "connection-lost"}` on a clean stop or as the MQTT last will. Error text stays on the gateway (`/api/status`): it names addresses on the building's network.
- **`command`**: exactly `{"value": …}` (a number, `true`/`false`, or `null` to release a BACnet priority slot), sent live, never retained. Anything else is rejected.
- **`command-result`**: `{"status": "written", "value", "ts"}`, `{"status": "rejected", "reason", "message", "ts"}` (the gateway refused it; no device saw it) or `{"status": "failed", "reason", "message", "ts"}` (the write did not succeed; `timeout` means it may still have been applied). It carries the command's MQTT 5 correlation data and is never buffered.

All times are Unix milliseconds, whole numbers, from the gateway's wall clock.

On an MQTT 3.1.1 broker (`mqtt.version`), commands lose the two MQTT 5 features: correlation data and message expiry. A result can then be matched to its command only by its topic and its time, and a command waits at most the gateway's own 10 seconds.

### Quality and text

Added in 1.1. All three are additions: a consumer of 1.0 that ignores fields it does not know reads the same numbers as before.

- **`quality`** is what the device itself says is off about a value it still delivers, from a BACnet object's status flags. `fault`: the object or its sensor reports a fault, so the number is not to be trusted (an open sensor circuit that still reads 21.5). `overridden`: the value is held at the device (a hand switch, a local override), so it follows neither the process nor a command. `out-of-service`: the object is decoupled from its input or output (commissioning, a test), so the value is whatever was written last. The field is a list because a device can set several. It is absent when none is set, so most messages are byte for byte what they were. Absent is not a promise that the value is good: Modbus has no such flags, and neither has a BACnet object without status flags. The fourth BACnet flag, in alarm, is left out: it says the value crossed a limit, not that it is wrong. A later minor version may add flags, so treat one you do not know as "something is off".
- **`text`** is what a number stands for, in the device's words: the name of a multi-state point's state (`Auto` for 2). `value` stays the state number, so nothing that reads it changes, and a command still takes the number. The gateway reads the names from the device once per object and again every hour; a value read before then, or a state the device has no name for, goes out without `text`.
- **A text value**: a point that reads a string (a BACnet character string: a message, a mode a device gives as a word, an object's name or description) sends it as `value`, an empty string included. Before 1.1 such a point failed to read, so no existing topic changes its type, and a point keeps one type. Text has no scaling and no deadband: in publish mode `change` it is sent when it differs from the last one. It has no average either: a point that reads text in mode `aggregate` publishes nothing and is counted as a point read failure (`not_aggregated`).

A point in publish mode `change` is sent again when its `quality` or `text` changes, also inside its deadband: a value that turns faulty, or recovers, has changed for whoever reads it.

## The schemas

One JSON Schema (draft 2020-12) per message, at a stable address:

| Message          | Schema                                                                                           |
| ---------------- | ------------------------------------------------------------------------------------------------ |
| `value`          | [value.schema.json](https://ot-gateway.com/mqtt-contract/v2/value.schema.json)                   |
| `meta`           | [meta.schema.json](https://ot-gateway.com/mqtt-contract/v2/meta.schema.json)                     |
| `health`         | [health.schema.json](https://ot-gateway.com/mqtt-contract/v2/health.schema.json)                 |
| `command`        | [command.schema.json](https://ot-gateway.com/mqtt-contract/v2/command.schema.json)               |
| `command-result` | [command-result.schema.json](https://ot-gateway.com/mqtt-contract/v2/command-result.schema.json) |

Each schema's `$id` names the same file at ot-gateway.vercel.app, which serves it too.

The same files are in the repository under [`docs/mqtt-contract/v2/`](mqtt-contract/v2/), under the [Apache License 2.0](mqtt-contract/LICENSE) unlike the rest of OT Gateway, and the CLI prints them without a config or a broker:

```bash
ot-gateway contract                  # the topic table and each message in short
ot-gateway contract health           # one message's fields: type, optional or not, what each is
ot-gateway contract --json           # {ok, version, url, topics, schemas}: everything, for agents
ot-gateway contract value --json     # one message's JSON Schema, the same document as value.schema.json
```

The schemas for what the gateway sends are open: they allow fields they do not name, so a field added in 1.1 does not fail a consumer that validates against 1.0. The `command` schema is closed, because it is input and the gateway refuses anything but `{"value": …}`.

## Check a live broker

```bash
ot-gateway watch --check             # one line per message that is off the contract
```

`watch --check` decodes every message under the config's site and building as strictly as the gateway's own tests do, and prints only the ones that do not fit. It is the quickest way to tell whether a second publisher or a consumer is sending something odd on your topics. It leaves other applications' topics alone, and an empty message that clears a retained topic too. With `--seconds` it exits with 1 when a message was off (`off-contract`) or none arrived to check (`nothing-checked`). A gateway newer than the CLI can trip it with a field a later minor version added. The health message's `contract` field shows that.

## How it is kept true

The contract is code, not this page. `packages/core/src/Contract.ts` holds one Effect Schema per message and the topic table, and the JSON Schemas are generated from it. Two checks run in every test run:

1. The gateway's own message builders must decode strictly against the schemas, and the checked-in JSON Schemas must equal the generated ones. A field the gateway starts sending without adding it to the contract fails CI.
2. In the simulation of the whole gateway, every message the broker received through broker, device, network, disk and clock faults must decode strictly by its topic.

The status page names topics with the same table, so the page and the contract cannot disagree on what a topic carries.

## Versioning

The contract has its own version, `major.minor` (`contractVersion`, now `2.2`), separate from the gateway's release: most releases change no topic or payload.

- **Minor** (1.0 → 1.1): only additions a consumer can ignore. A new optional field, a new value of a `reason`, a new topic under `$gateway` or a new `$`-suffix.
- **Major** (1.x → 2.0): anything else. Removing or renaming a field or topic level, changing a type, unit or meaning, making a field required, or a new required topic level.
- A consumer treats an unknown `reason` as "failing" or "rejected for another reason", and ignores fields it does not know. So the published schemas take any string as a `reason` and list the known ones as `examples`, while the gateway's own strict tests keep the closed list. The flags in a `quality` are open in the same way. Statuses (`online`, `ok`, `written`, …) stay closed: a new one is a major version.
- The JSON Schemas of the current major live in their own folder (`v2/`), each carrying `x-ot-gateway-contract` with the exact version.
- A gateway says which version it speaks in its online health message (`"contract": "2.2"`): one retained field per gateway, readable on MQTT 3.1.1 too. A consumer checks the major and ignores the minor. An MQTT 5 user property on every message was the alternative; it costs bytes on every value and does not exist on 3.1.1.
- A major version is announced in the release notes and on this page. A gateway publishes one major and reads nothing of an older one.
- The `v1` level of the default prefix names the layout of the topics, not the contract's version: a contract version that changes no topic keeps it.

### Versions

- **2.2**: `description` on `$meta`, what the point is in a sentence, when the config gives one ([Points](configuration.md#points)). A 2.1 consumer ignores it. Topics do not change.
- **2.1**: `equip` on `$meta`, the equipment the point belongs to, with its id, name and semantics ([Equipment](configuration.md#equipment), [Equipment as assets](equipment-assets.md)). A 2.0 consumer ignores it. Topics do not change.
- **2.0**: every topic starts with the gateway's topic prefix, `v1/{site}/{building}` by default or the config's `topicPrefix`, instead of `{site}/{building}`; the online health message names it (`prefix`, required). Payloads are otherwise those of 1.1. One broker rule, `{prefix}/#`, covers everything a gateway publishes and subscribes to ([Topic prefix](configuration.md#topic-prefix)).
- **1.1**: `quality` on a value and on an aggregate, `text` on a value, and text as a `value` ([Quality and text](#quality-and-text)).
- **1.0**: the first version.
