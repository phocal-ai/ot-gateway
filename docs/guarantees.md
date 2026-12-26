# What the gateway guarantees

What happens to your values and commands when something fails: the broker, the network, the power, the disk or the gateway itself. This page says what survives, what can arrive twice and what is lost, so that you can decide whether it is enough for your building. [How it is verified](verification.md) says how these promises are checked.

They hold for a gateway with a [`buffer`](configuration.md#buffer) in its config, which `init` writes, and for a broker that confirms messages (QoS 1, as every common broker does).

## In short

| What fails                       | Values waiting for the broker                       | What you may see afterwards                                      |
| -------------------------------- | --------------------------------------------------- | ---------------------------------------------------------------- |
| The broker or the uplink         | kept, up to `maxRows` (1,000,000 messages)          | the backlog arrives in order; a few values may arrive twice      |
| The gateway crashes or is killed | kept, but for the few being sent at that moment     | a gap until it runs again; a few values may arrive twice         |
| The power                        | kept, but for about the last 5 seconds              | a gap until it runs again; a few values may arrive twice         |
| The disk is full                 | those already stored are kept, new ones are not     | nothing is missing while the broker is up; some may arrive twice |
| The outbox file is damaged       | lost for sending; the file is kept beside a new one | a gap for the time of the outage                                 |
| A device stops answering         | not affected                                        | a gap for that device, which is reported as failing, with reason |

## Values

**A value the gateway sends reaches the broker at least once.** Which reads it sends is [your choice per point](configuration.md#publish): every one, one per interval, an average, or only changes. A value goes out right away. When the broker does not confirm it, the gateway stores it in the outbox, a file on its own disk, and deletes it there only after the broker has confirmed it. The exceptions are under [What can be lost](#what-can-be-lost).

**Every value carries its time** (`ts`), however late it arrives: when it was read, or for an average, when its interval ended. A backlog never looks like fresh data.

**Values of one point arrive in the order they were read.** There are three exceptions, and `ts` tells the order in each:

- A value the broker turns away for the moment, because of a quota, is sent again up to 15 messages later.
- When the disk takes no new values while a backlog waits, a new value goes straight to the broker, ahead of the backlog.
- The second copy of a value that arrives twice can come after newer values.

**A value can arrive twice.** This happens when the broker took a value and its confirmation was lost, with the connection or because the gateway stopped at that moment. While a backlog goes out, that is at most a few dozen values; after a power cut, also the ones delivered in about the last 5 seconds. When the disk is so full or broken that the outbox cannot delete what was delivered, everything it could not delete is sent again after a crash. Both copies have the same topic, `ts` and value, so a database that keys rows by topic and `ts` stores one.

**The guarantee ends at the broker.** Whether a value then reaches your database depends on the broker and on the program that reads from it. The gateway does not find out when that program is away.

## What can be lost

- **Values the gateway could not read.** While it is off, restarting or without the device, nothing is read, and nothing is made up to fill the gap.
- **The oldest values of a very long outage.** Beyond `maxRows`, or the size that goes with it, the outbox is full. `maxRows` drops the oldest first; at the size limit it stores nothing new. [What it costs](configuration.md#publish) says how long a million messages last.
- **The last seconds before a power cut.** The gateway makes sure every 5 seconds that new values in the outbox are on the disk. A value stored since then may be gone. This assumes a disk that keeps what it says it has written; some cheap SD cards do not.
- **Values being sent when the gateway crashes.** Until the broker confirms a value, or fails to, it is only in memory. That is usually well under a second, and up to about 20 seconds when the broker falls silent without closing the connection. A device with a `cycleTimeoutMs` under 20 seconds can lose such a value without a crash: its deadline ends the wait first.
- **The interval that was open.** A point sent as an average, or once per interval, starts a new interval when the gateway starts. The reads since the last one was sent are not in any message, and the first average after a start is marked `"partial": true`.
- **Values during an outage with a full or broken disk.** With nowhere to store them, they are lost until the broker or the disk is back.
- **Values the broker confirms and throws away.** Over MQTT 3.1.1 a broker cannot say that a user may not publish on a topic, so some confirm the message and drop it. `ot-gateway broker` sends a message there and back and notices.
- **Values the broker refuses for good**, because they are too large or the user may not publish there. Sending them again would not help. The same goes for a value during whose sending the connection broke three times in a row: it is most likely the cause, and must not block the ones behind it.

What the outbox itself has to drop is counted in `ot_gateway_buffer_dropped`, with the reason, and a disk that does not take values or flushes in `ot_gateway_buffer_failures`. The log says when either starts.

## Commands

**A command is carried out now or not at all.** It is never stored and never sent again later: a setpoint from an hour ago must not reach a heat pump. A command sent while the gateway is off, or one that waited more than 10 seconds in the gateway, is not carried out. The gateway cannot see how long a command was under way before that: a sender that needs a limit sets an MQTT 5 message expiry.

**A command can be carried out although its result says `timeout`**, or although no result came because the gateway stopped at that moment. Read the point's value before you send it again. Over BACnet, a device whose answer was lost may get the same value twice in a row, as the standard has it. [Security](security.md#how-a-command-is-written) has every rule.

## The config

**A save is whole or not at all.** After a crash or a power cut during a save, `ot-gateway.json` holds the old config or the new one, never half of one. The previous one is kept as `ot-gateway.json.bak`, except the empty one that `init` starts with.

**A config or a release that does not work is taken back.** A config saved on the status page that does not start is replaced by the one before. `ot-gateway upgrade` returns to the old release when the points that had values do not get them from the new one.

## The history

The charts on the status page are a convenience, not a record. A crash loses up to 30 seconds of them. A power cut can take somewhat more, because the gateway leaves it to the operating system when they reach the disk. No value on its way to the broker depends on them. [The history](operations.md#the-history) has the details.
