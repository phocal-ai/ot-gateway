#!/usr/bin/env bash
# Interop tests: OT Gateway against implementations that are not ours, so a spec
# misread the same way in our client and our simulators cannot hide.
#
#   scripts/interop.sh                 # all peers
#   scripts/interop.sh mqtt modbus     # some of them
#
# - mqtt: Mosquitto 2 and EMQX 5 (Docker): the client, and the whole gateway
#   with commands, against each broker.
# - bacnet: the BACnet Stack demo server, bacserv (Docker, built from a pinned
#   release in test/interop/bacnet), on its own bridge network so its
#   broadcast I-Am reaches the test, which binds the BACnet port 47808.
# - bacnet-sc: the BACnet Stack's BACnet/SC hub and its demo server on that hub
#   (Docker, built from the same release in test/interop/bacnet-sc), with the
#   test certificates in packages/bacnet/test/certs: mutual TLS 1.3 to a hub
#   that is not ours.
# - modbus: a pymodbus server (Python 3, a pinned version in a virtualenv).
#
# Everything started is stopped on exit. The tests are in
# apps/gateway/test/interop and run only with OT_GATEWAY_INTEROP=1.
set -euo pipefail

repo=$(cd "$(dirname "$0")/.." && pwd)
work=${INTEROP_DIR:-${TMPDIR:-/tmp}/ot-gateway-interop}
mkdir -p "$work"
peers=("$@")
[[ ${#peers[@]} -eq 0 ]] && peers=(mqtt bacnet bacnet-sc modbus)
wants() { [[ " ${peers[*]} " == *" $1 "* ]]; }

containers=()
modbus_pid=""
cleanup() {
  for container in "${containers[@]}"; do docker rm -f "$container" >/dev/null 2>&1 || true; done
  docker network rm ot-gateway-interop >/dev/null 2>&1 || true
  if [[ -n $modbus_pid ]]; then kill "$modbus_pid" 2>/dev/null || true; fi
}
trap cleanup EXIT

wait_for_port() {
  local host=$1 port=$2
  for _ in $(seq 120); do
    if (exec 3<>"/dev/tcp/$host/$port") 2>/dev/null; then return 0; fi
    sleep 1
  done
  echo "nothing listens on $host:$port" >&2
  return 1
}

export OT_GATEWAY_INTEROP=1

if wants mqtt; then
  docker run -d --name ot-gateway-interop-mosquitto -p 127.0.0.1:18831:1883 \
    -v "$repo/test/interop/mqtt/mosquitto.conf:/mosquitto/config/mosquitto.conf:ro" eclipse-mosquitto:2.0.18 >/dev/null
  containers+=(ot-gateway-interop-mosquitto)
  docker run -d --name ot-gateway-interop-emqx -p 127.0.0.1:18832:1883 emqx/emqx:5.8.6 >/dev/null
  containers+=(ot-gateway-interop-emqx)
  wait_for_port 127.0.0.1 18831
  # EMQX accepts TCP before it takes MQTT connections.
  for _ in $(seq 120); do docker logs ot-gateway-interop-emqx 2>&1 | grep -q "is running now" && break; sleep 1; done
  export OT_GATEWAY_INTEROP_BROKERS=mqtt://127.0.0.1:18831,mqtt://127.0.0.1:18832
fi

if wants bacnet; then
  docker build -q -t ot-gateway-interop-bacserv "$repo/test/interop/bacnet" >/dev/null
  docker network create --subnet 172.30.0.0/24 ot-gateway-interop >/dev/null
  docker run -d --name ot-gateway-interop-bacserv --network ot-gateway-interop --ip 172.30.0.10 ot-gateway-interop-bacserv 2002 >/dev/null
  containers+=(ot-gateway-interop-bacserv)
  export OT_GATEWAY_INTEROP_BACNET=172.30.0.10 OT_GATEWAY_INTEROP_BACNET_BROADCAST=172.30.0.255
fi

if wants bacnet-sc; then
  docker build -q -t ot-gateway-interop-bacnet-sc "$repo/test/interop/bacnet-sc" >/dev/null
  docker run -d --name ot-gateway-interop-bacnet-sc -p 127.0.0.1:50050:50050 \
    -v "$repo/packages/bacnet/test/certs:/sc/certs:ro" ot-gateway-interop-bacnet-sc >/dev/null
  containers+=(ot-gateway-interop-bacnet-sc)
  wait_for_port 127.0.0.1 50050
  export OT_GATEWAY_INTEROP_BACNET_SC=wss://127.0.0.1:50050
fi

if wants modbus; then
  [[ -x $work/venv/bin/python ]] || python3 -m venv "$work/venv"
  "$work/venv/bin/pip" install -q -r "$repo/test/interop/modbus/requirements.txt"
  "$work/venv/bin/python" "$repo/test/interop/modbus/server.py" 15020 >"$work/modbus.log" 2>&1 &
  modbus_pid=$!
  wait_for_port 127.0.0.1 15020
  export OT_GATEWAY_INTEROP_MODBUS=127.0.0.1:15020
fi

cd "$repo/apps/gateway"
if ! pnpm exec vitest run test/interop; then
  # The peers' own output, so a peer that died (the BACnet/SC hub, say) is not mistaken for a codec bug.
  for container in "${containers[@]}"; do
    echo "--- docker logs $container (last 50 lines)" >&2
    docker logs --tail 50 "$container" >&2 2>&1 || true
  done
  exit 1
fi
