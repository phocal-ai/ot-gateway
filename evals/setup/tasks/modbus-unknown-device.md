Set up OT Gateway in this folder for site "Eval Site", building "Plant Room". The MQTT broker is mqtt://localhost:1883, with no login.

There is a Modbus TCP room controller at 127.0.0.1 port 1512. Nobody has its datasheet any more and we do not know its unit id. Find out what it is and add all of its points, read-only. Measurements once a minute and states when they change is fine.
