# @ot-gateway/modbus

Effect-native Modbus TCP, implemented in-house.

- **Codec** (`Frame.ts`): pure MBAP/PDU encoding and decoding. A response must come from the requested unit (or unit 0 or 255, which some devices answer with whatever was asked), repeat the request's function code (or carry it with the high bit set, for an exception) and carry exactly the requested number of registers or bits; anything else is a `ModbusFrameError`, never padded values.
  - Reads: FC 01–04, coils, discrete inputs, holding and input registers.
  - Exception responses.
  - Stream framing: `takeFrame` splits a TCP byte stream into frames.
  - Values: 16-, 32- and 64-bit integers, `float32`, `float64` and `bool`, in the point's `byteOrder` (`ABCD`, high word first, by default; `CDAB`, `BADC`, `DCBA`). One function reorders registers both ways (`reorderRegisters`), since word reversal and byte swapping each undo themselves.
- **Planner** (`Plan.ts`): groups a device's points into as few requests as the protocol allows (125 registers or 2,000 bits per request). It only merges adjacent addresses unless `maxGap` allows more.
- **Client** (`Client.ts`): one connection per device, opened on first use.
  - Requests go out one at a time, with a request timeout (default 2 s).
  - A reader fiber per connection takes every frame off the stream. A response is paired with its request by transaction ID; stale and unsolicited frames are dropped, and stray bytes are discarded before the next request goes out.
  - A timeout, socket error or unreadable frame drops the connection, and the next request reconnects.
  - A connection the device closes while idle is noticed at once, and the next request dials again instead of waiting out the timeout on a dead socket.
  - Devices that close the connection after every response work: a request on a reused connection that closes before any byte of the response arrived is sent once more on a new connection. Each reconnect shows in `ot_gateway_driver_connects_total`.
  - Takes an `effect/socket` `Socket`, so tests can supply their own.
- **Driver** (`Driver.ts`): `makeModbusDriver(device)` turns a `modbus-tcp` config into a `Driver`. If the device refuses one block (a Modbus exception), only that block's points are lost. A block refused for its addresses (02, 03) is halved until the refused ones stand alone, and only their points are lost: at most 32 requests a read for the search and 64 parts per device, and what would need more is left out. The refused addresses are asked again after 10 seconds, then twice as late each time, up to ten minutes; what answered once is read at every read meanwhile, neighbouring parts as one read where the device takes it, and is halved in its turn only after a minute of refusals (ten when the rest of the block is refused too). A block refused only for its length makes all later reads as short as what answered (not below 8), with a warning that names `maxRegistersPerRead` or `maxBitsPerRead`, unless a read of that length across the middle is refused too: then no read may cross that address, and the block stays divided there. Timeouts and connection problems fail the whole read.
  - A refusal is counted every time, but logged only when the block starts being refused and when it reads again, so a wrong address does not log on every cycle.
  - Transient exceptions (05 acknowledge, 06 busy, 0A and 0B gateway) are retried twice within the read. Permanent ones (01 illegal function, 02 illegal address, 03 illegal value) are not: asking again gets the same answer.
- **Simulator** (`Simulator.ts`): a real Modbus TCP server over an in-memory register bank (`serveModbus`, `setPointValue`). It answers like a strict device, and `SimulatorControl` can make it silent to test timeouts.

Metrics: `ot_gateway_driver_requests_total{outcome}`, `ot_gateway_driver_connects_total{outcome}`, `ot_gateway_driver_refusals_total{exception}` (requests refused) and `ot_gateway_point_read_failures_total{reason="refused"}` (points without a value, also those whose address is left out). The driver adds no span per request; the cycle span carries `ot_gateway.requests` and `ot_gateway.refused`.

- **Writes** (`Driver.write`, behind the command guard in `@ot-gateway/core`): FC 05 for coils, FC 06 for one-register values and FC 16 for wider ones, so every register of a value changes in one request, in the point's byte order. The client never resends a write, not even on a connection it finds closed, since a device that took it would apply it twice. Values that do not fit their type, and input registers or discrete inputs, are refused before anything is sent. The simulator applies writes and records them in `SimulatorControl.writes`; `refuseWrites` makes it answer with an exception.

Part of [OT Gateway](../../README.md).
