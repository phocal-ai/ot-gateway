#!/usr/bin/env bash
# The certificates of the BACnet/SC tests (test/WebSocket.test.ts), made once and committed: a private CA as a
# site's issuer, an operational certificate for a hub and one for a node, both signed by it, and a node certificate
# of another CA the hub does not know, and a CA that ran out in 2021 (old-ca.pem, as a CA bundle keeps one after a
# rollover). BACnet/SC authenticates both ends (AB.7.4), so each has client and server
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
# A CA certificate that ran out long ago: openssl ca, which takes dates in the past.
key "$work/old-ca.key"
mkdir -p "$work/db" && touch "$work/db/index" && echo 01 >"$work/db/serial"
printf '[ca]\ndefault_ca=d\n[d]\ndatabase=%s/db/index\nserial=%s/db/serial\nnew_certs_dir=%s/db\ndefault_md=sha256\npolicy=p\nx509_extensions=e\n[p]\ncommonName=supplied\n[e]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\n' \
  "$work" "$work" "$work" >"$work/ca.cnf"
openssl req -new -key "$work/old-ca.key" -subj "/CN=Old test site CA" -out "$work/old-ca.csr"
openssl ca -batch -config "$work/ca.cnf" -selfsign -keyfile "$work/old-ca.key" -in "$work/old-ca.csr" \
  -startdate 20200101000000Z -enddate 20210101000000Z -out "$work/old-ca.full.pem" 2>/dev/null
openssl x509 -in "$work/old-ca.full.pem" -out old-ca.pem
# The CAs' keys signed what they had to: nobody needs them again.
rm ca.key other-ca.key
