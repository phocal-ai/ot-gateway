Set up OT Gateway in this folder for site "Eval Site", building "Plant Room". The MQTT broker is mqtt://localhost:1883, with no login.

We have one energy meter, Modbus TCP at 127.0.0.1 port 5020, unit id 1. From its datasheet:

| Register | Description          | Format                   | Unit |
| -------- | -------------------- | ------------------------ | ---- |
| 40101    | Active power, total  | 32-bit float, big-endian | kW   |
| 30001    | Active energy import | 32-bit unsigned integer  | kWh  |
| 10001    | Main breaker tripped | bit, 1 = tripped         |      |

Measurements once a minute and states when they change is fine.
