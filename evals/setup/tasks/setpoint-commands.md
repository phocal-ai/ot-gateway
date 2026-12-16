Set up OT Gateway in this folder for site "Eval Site", building "Plant Room". The MQTT broker is mqtt://localhost:1883, with no login.

We have one BACnet/IP room controller, device instance 3003, at 127.0.0.1 port 47823. It does not answer broadcasts. Add all of its points. Our energy management system must be able to set the temperature setpoint over MQTT, between 18 and 24 °C and never outside that. Everything else stays read-only. Measurements once a minute and states when they change is fine.
