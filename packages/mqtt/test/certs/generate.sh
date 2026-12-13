#!/usr/bin/env bash
# The certificates of the TLS tests (test/Tls.test.ts), made once and committed: a private CA, a broker
# certificate it signed (localhost, broker.test, 127.0.0.1), a client certificate it signed, a client
# certificate of another CA the broker does not know, and a broker certificate that has expired.
# They are test data for a broker on 127.0.0.1 and protect nothing. Valid for 100 years; run again to renew.
#
#   packages/mqtt/test/certs/generate.sh     (OpenSSL 3)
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

signed() { # name, subject, ca, extensions, [days]
  key "$1.key"
  openssl req -new -key "$1.key" -subj "/CN=$2" -out "$work/$1.csr"
  printf '%s\n' "$4" >"$work/$1.ext"
  openssl x509 -req -in "$work/$1.csr" -CA "$3.pem" -CAkey "$3.key" -CAcreateserial -CAserial "$work/$3.srl" \
    -days "${5:-$days}" -extfile "$work/$1.ext" -out "$1.pem" 2>/dev/null
}

ca ca "OT Gateway test CA"
ca other-ca "Another test CA"
signed broker broker.test ca "subjectAltName=DNS:localhost,DNS:broker.test,IP:127.0.0.1
extendedKeyUsage=serverAuth"
signed client test-gateway ca "extendedKeyUsage=clientAuth"
signed stranger stranger other-ca "extendedKeyUsage=clientAuth"
# Expired: one day in 2020. x509 -req takes days from now only, so this one is signed with openssl ca.
key expired-broker.key
openssl req -new -key expired-broker.key -subj "/CN=broker.test" -out "$work/expired.csr"
mkdir "$work/db" && touch "$work/db/index.txt" && echo 01 >"$work/db/serial"
cat >"$work/ca.cnf" <<CNF
[ca]
default_ca = test
[test]
database = $work/db/index.txt
serial = $work/db/serial
new_certs_dir = $work/db
default_md = sha256
policy = any
copy_extensions = none
[any]
commonName = supplied
[ext]
subjectAltName = DNS:localhost,DNS:broker.test,IP:127.0.0.1
extendedKeyUsage = serverAuth
CNF
openssl ca -batch -config "$work/ca.cnf" -cert ca.pem -keyfile ca.key -in "$work/expired.csr" -extensions ext \
  -startdate 20200101000000Z -enddate 20200102000000Z -notext -out expired-broker.pem 2>/dev/null
# The CAs' keys signed what they had to: nobody needs them again.
rm ca.key other-ca.key
