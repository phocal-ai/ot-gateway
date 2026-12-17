#!/bin/bash
# The hub on port 50050 with the test hub certificate, then device 2003
# ("interop-sc") connected to it with the test node certificate. When either
# one exits, the other is stopped and the container ends with an error, so a
# dead hub shows up in docker logs instead of as a device that never connects.
set -eu
export BACNET_SC_ISSUER_1_CERTIFICATE_FILE=certs/ca.pem
export BACNET_SC_PRIMARY_HUB_URI=wss://127.0.0.1:50050
export BACNET_SC_FAILOVER_HUB_URI=wss://127.0.0.1:50050
BACNET_SC_OPERATIONAL_CERTIFICATE_FILE=certs/hub.pem \
  BACNET_SC_OPERATIONAL_CERTIFICATE_PRIVATE_KEY_FILE=certs/hub.key \
  BACNET_SC_HUB_FUNCTION_BINDING=50050 \
  bacschub 1 hub &
hub=$!
sleep 2
kill -0 "$hub" 2>/dev/null || { echo "run.sh: the hub exited during startup" >&2; exit 1; }
# The test hub certificate names no host, so the stack's own name check is off for its node (the
# gateway checks only the chain, AB.7.4).
BACNET_SC_OPERATIONAL_CERTIFICATE_FILE=certs/node.pem \
  BACNET_SC_OPERATIONAL_CERTIFICATE_PRIVATE_KEY_FILE=certs/node.key \
  BACNET_SC_SELFSIGNED_ENABLED=1 \
  bacserv 2003 interop-sc &
device=$!
trap 'kill "$hub" "$device" 2>/dev/null || true' EXIT TERM INT
status=0
wait -n "$hub" "$device" || status=$?
echo "run.sh: the hub or the device exited (status $status)" >&2
exit 1
