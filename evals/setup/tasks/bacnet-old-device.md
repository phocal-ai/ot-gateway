Set up OT Gateway in this folder for site "Eval Site", building "Plant Room". The MQTT broker is mqtt://localhost:1883, with no login.

We have one BACnet/IP room controller from the nineties, device instance 3002, at 127.0.0.1 port 47822. It does not answer broadcasts, and other tools have had trouble reading it. We only need the room temperature and whether the heating is on, read-only: the temperature once a minute, the heating when it changes.
