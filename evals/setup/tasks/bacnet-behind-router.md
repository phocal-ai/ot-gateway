Set up OT Gateway in this folder for site "Eval Site", building "Plant Room". The MQTT broker is mqtt://localhost:1883, with no login.

We have one room controller on an MS/TP line behind a BACnet router. The router is at 127.0.0.1 port 47821 and does not answer broadcasts; the integrator says the controller is device 3001 on network 2001. Add all of its points, read-only. Measurements once a minute and states when they change is fine.
