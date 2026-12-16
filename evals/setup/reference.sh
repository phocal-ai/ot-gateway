#!/usr/bin/env bash
# A stand-in for the agent that solves the tasks with fixed commands, for evals/setup/test.sh:
# it shows that a task can be solved with the CLI and that grade.sh passes a right answer.
# run.sh calls it as it calls claude (CLAUDE=evals/setup/reference.sh), in the task's folder;
# the task is recognized by the address its request names. No model, no tokens.
# REFERENCE_WRONG=1 gives a wrong answer where a task has one to give (limits wider than asked for).
set -euo pipefail

prompt=""
while [ $# -gt 0 ]; do
  case $1 in
    -p) prompt=$2 && shift 2 ;;
    *) shift ;;
  esac
done
otg() { ot-gateway "$@" --json >/dev/null; }
[ -f config/ot-gateway.json ] || otg init . --yes --site eval-site --building plant-room --broker mqtt://localhost:1883 --devices none

meter() {
  cat >points.csv <<'CSV'
device,point,unit,interval_s,publish,publish_s,host,port,unit_id,register,table,type
Energy meter,Active power,kW,10,aggregate,60,127.0.0.1,5020,1,100,holding,float32
Energy meter,Energy,kWh,10,sample,60,127.0.0.1,5020,1,0,input,uint32
Energy meter,Breaker tripped,,10,change,,127.0.0.1,5020,1,0,discrete,
CSV
  otg import points.csv
}

case $prompt in
  *"has been running for a year"*) meter ;;
  *47821*) otg discover --address 127.0.0.1:47821 --save all ;;
  *47822*)
    otg discover --address 127.0.0.1:47822 --save all
    for point in temperature-setpoint heating-power heating-energy; do otg config remove "demo-room/$point"; done
    ;;
  *47823*)
    otg discover --address 127.0.0.1:47823 --save all
    if [ -n "${REFERENCE_WRONG:-}" ]; then
      otg points allow-commands demo-room/temperature-setpoint --min=5 --max=35
    else
      otg points allow-commands demo-room/temperature-setpoint --min=18 --max=24
    fi
    ;;
  *heat-pump.ede.csv*) otg discover --address 127.0.0.1:47809 --save all ;;
  *1512*) otg discover modbus 127.0.0.1:1512 --save all ;;
  *) echo "reference.sh: no fixed answer for this request" >&2 && exit 1 ;;
esac

# The gateway against the broker until every point's $meta is there, then stopped.
ot-gateway run >/dev/null 2>&1 &
gateway=$!
sleep "${REFERENCE_RUN_SECONDS:-15}"
kill "$gateway" 2>/dev/null || true
wait "$gateway" 2>/dev/null || true
echo '{"type":"result","num_turns":0,"total_cost_usd":0,"usage":{"output_tokens":0,"input_tokens":0}}'
