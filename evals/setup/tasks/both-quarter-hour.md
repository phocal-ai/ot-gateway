Set up OT Gateway in this folder for site "Eval Site", building "Plant Room". The MQTT broker is mqtt://localhost:1883, with no login. We need 15-minute values for our energy reports.

Two devices:

- A BACnet/IP heat pump, device instance 2001, at 127.0.0.1 port 47809 (it does not answer broadcasts). All of its points.
- An energy meter, Modbus TCP at 127.0.0.1 port 5020, unit id 1. Its datasheet lists active power total as holding register 100 (float32, kW), active energy import as input register 0 (uint32, kWh) and the main breaker trip as discrete input 0 (1 = tripped).

Our BMS team may want to change the heat pump from MQTT at some point, but they have not decided what yet.
