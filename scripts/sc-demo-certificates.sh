#!/usr/bin/env bash
# The certificates of `ot-gateway simulate sc` (apps/gateway/src/ScDemoCertificates.ts), made once and committed: a
# demo CA, the simulated hub's and the simulated room's operational certificates, and one for a gateway to join the
# hub with, all signed by that CA. BACnet/SC authenticates both ends (AB.7.4), so each has client and server use.
# Everyone who has the package has these keys: they protect nothing and are for the simulator alone, never a site.
# Valid from 2020, so a Pi without a real-time clock that boots before NTP still takes them, for 100 years after
# they are made; run again to renew.
#
#   scripts/sc-demo-certificates.sh     (OpenSSL 3.4 or newer, for -not_before)
set -euo pipefail
out="$(cd "$(dirname "$0")/.." && pwd)/apps/gateway/src/ScDemoCertificates.ts"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cd "$work"
days=36500

key() { openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out "$1" 2>/dev/null; }
key ca.key
openssl req -x509 -new -key ca.key -not_before 20200101000000Z -days $days -subj "/CN=OT Gateway demo site CA (simulate sc)" -out ca.pem \
  -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign,cRLSign"
signed() { # name, subject
  key "$1.key"
  openssl req -new -key "$1.key" -subj "/CN=$2" -out "$1.csr"
  printf 'extendedKeyUsage=serverAuth,clientAuth\nkeyUsage=critical,digitalSignature\n' >"$1.ext"
  openssl x509 -req -in "$1.csr" -CA ca.pem -CAkey ca.key -CAcreateserial -CAserial ca.srl \
    -not_before 20200101000000Z -days $days -extfile "$1.ext" -out "$1.pem" 2>/dev/null
}
signed hub "OT Gateway demo hub"
signed room "OT Gateway demo room"
signed gateway "OT Gateway demo gateway"

pem() { printf '%s' "$(cat "$1")"; }
{
  echo '/**'
  echo ' * The demo certificates of `ot-gateway simulate sc`, written by scripts/sc-demo-certificates.sh: a demo CA, and'
  echo ' * operational certificates for the simulated hub, the simulated room on it and a gateway that joins it, each signed'
  echo ' * by that CA (ASHRAE 135-2020, AB.7.4). Every copy of ot-gateway holds these keys, so they protect nothing: they'
  echo ' * are for the simulator alone, never for a site, where the CA and the keys come from the integrator.'
  echo ' */'
  echo
  echo '/** The demo CA'"'"'s certificate (its key was thrown away once it had signed the three below). */'
  echo "export const DEMO_CA = \`$(pem ca.pem)\n\`"
  for name in hub room gateway; do
    upper=$(echo "$name" | tr '[:lower:]' '[:upper:]')
    echo
    echo "/** The $name's operational certificate and its key. */"
    echo "export const DEMO_${upper}_CERT = \`$(pem "$name.pem")\n\`"
    echo "export const DEMO_${upper}_KEY = \`$(pem "$name.key")\n\`"
  done
} >"$out"
echo "wrote $out"
