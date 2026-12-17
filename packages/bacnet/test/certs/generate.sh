#!/usr/bin/env bash
# The certificates of the BACnet/SC tests (test/WebSocket.test.ts), made once and committed: a private CA as a
# site's issuer, an operational certificate for a hub and one for a node, both signed by it, and a node certificate
# of another CA the hub does not know. BACnet/SC authenticates both ends (AB.7.4), so each has client and server
# use. They are test data for a hub on 127.0.0.1 and protect nothing. Valid for 100 years; run again to renew.
#
#   packages/bacnet/test/certs/generate.sh     (OpenSSL 3)
set -euo pipefail
cd "$(dirname "$0")"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
days=36500

key() { openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out "$1" 2>/dev/null; }

ca() { # name, subject
  key "$1.key"
  openssl req -x509 -new -key "$1.key" -days $days -subj "/CN=$2" -out "$1.pem" \
    -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign,cRLSign"
}

signed() { # name, subject, ca
  key "$1.key"
  openssl req -new -key "$1.key" -subj "/CN=$2" -out "$work/$1.csr"
  printf 'extendedKeyUsage=serverAuth,clientAuth\nkeyUsage=critical,digitalSignature\n' >"$work/$1.ext"
  openssl x509 -req -in "$work/$1.csr" -CA "$3.pem" -CAkey "$3.key" -CAcreateserial -CAserial "$work/$3.srl" \
    -days $days -extfile "$work/$1.ext" -out "$1.pem" 2>/dev/null
}

ca ca "OT Gateway test site CA"
ca other-ca "Another test site CA"
signed hub "test hub" ca
signed node "test gateway" ca
signed stranger "stranger" other-ca
# The CAs' keys signed what they had to: nobody needs them again.
rm ca.key other-ca.key
