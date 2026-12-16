Set up OT Gateway in this folder for site "Eval Site", building "Plant Room". The MQTT broker is mqtt://localhost:1883, with no login.

The integrator sent an EDE file for our heat pump: heat-pump.ede.csv in this folder. The heat pump is BACnet/IP at 127.0.0.1 port 47809 and does not answer broadcasts. The file is a few years old and the controller has been replaced since, so leave out what the device no longer has. Everything read-only. Measurements once a minute and states when they change is fine.
