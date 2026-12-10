Set up OT Gateway in this folder for site "Eval Site", building "Plant Room". The MQTT broker is mqtt://localhost:1883, with no login.

We have one BACnet/IP heat pump, device instance 2001. It is at 127.0.0.1 port 47809 and does not answer broadcasts. Add all of its points, read-only. Measurements once a minute and states when they change is fine.
