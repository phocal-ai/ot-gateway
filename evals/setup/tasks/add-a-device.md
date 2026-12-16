This folder has an OT Gateway that has been running for a year with our heat pump. Dashboards and reports read its MQTT topics, so nothing about the heat pump may change.

We now also have an energy meter, Modbus TCP at 127.0.0.1 port 5020, unit id 1. Its datasheet lists active power total as holding register 100 (float32, kW), active energy import as input register 0 (uint32, kWh) and the main breaker trip as discrete input 0 (1 = tripped). Add it, read-only: measurements once a minute, the breaker when it changes.
