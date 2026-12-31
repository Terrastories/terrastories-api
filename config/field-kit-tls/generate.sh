#!/bin/sh
# Device-local certificate authority for the field kit (SPEC-V2 §7).
# Creates the CA once, issues a server certificate for every configured host,
# and writes the nginx snippets that select HTTPS (default) or the explicit
# plain-HTTP trusted-LAN exception. Private keys are created here, on the
# device, with mode 0600 and are never printed.
#
# CA_DIR holds the CA key and is mounted only into this one-shot container.
# TLS_DIR is mounted read-only into nginx.
set -eu
set -f
umask 077

CA_DIR=${CA_DIR:-/ca}
TLS_DIR=${TLS_DIR:-/tls}
origin=${HONO_PUBLIC_ORIGIN:?HONO_PUBLIC_ORIGIN is required}

fail() {
  echo "field-kit-tls: $1" >&2
  exit 1
}

command -v openssl >/dev/null 2>&1 ||
  fail 'this image has no openssl; rebuild it (up -d --build) or load the current terrastories-api:field-kit image'

# Plain HTTP needs both halves of the opt-in (the flag and an http:// origin), so
# a flag inherited from an older env file cannot keep port 80 open behind https.
scheme=$(printf '%s' "${origin%%://*}" | tr 'A-Z' 'a-z')
plain=${HONO_ALLOW_PLAIN_HTTP:-false}
case "$scheme:$plain" in
  http:true) ;;
  https:true) fail 'HONO_ALLOW_PLAIN_HTTP=true with an https:// HONO_PUBLIC_ORIGIN; set it to false' ;;
  https:*) plain=false ;;
  *) fail 'HONO_PUBLIC_ORIGIN must be https://, or http:// with HONO_ALLOW_PLAIN_HTTP=true' ;;
esac

# Offline hardware often boots with a wrong clock, and certificates dated by it
# are useless. Refuse a clock earlier than this script or the last issue.
# FIELD_KIT_NOW exists for the tests.
now=${FIELD_KIT_NOW:-$(date -u +%s)}
floor=1796083200 # 2026-12-01, when this script was written
issued=$(cat "${CA_DIR}/last-issued" 2>/dev/null || echo 0)
[ "$issued" -le "$floor" ] || floor=$issued
[ "$now" -ge $((floor - 86400)) ] ||
  fail "the system clock is behind $(date -u -d "@$floor" +%Y-%m-%d), the latest date this kit has recorded; set the date and time on this device, then run again. If an earlier run used a wrong future date, see runbook R4 in docs/OPERATIONS-GOVERNANCE.md"

# Certificates start a day early to tolerate devices whose clocks lag the kit.
stamp() { date -u -d "@$1" +%Y%m%d%H%M%SZ; }
not_before=$(stamp $((now - 86400)))

host=${origin#*://}
host=${host%%/*}
# The port clients use; the :80 redirect must keep it. 443 stays implicit.
case $host in
  \[*\]:*) port=${host##*\]:} ;;
  \[*) port='' ;;
  *:*) port=${host##*:} ;;
  *) port='' ;;
esac
case $port in
  *[!0-9]*) fail 'HONO_PUBLIC_ORIGIN holds an invalid port' ;;
  '' | 443) port='' ;;
  *) port=":$port" ;;
esac
case $host in
  \[*) host=${host#\[} && host=${host%%\]*} ;;
  *) host=${host%%:*} ;;
esac

san=''
for name in "$host" $(printf '%s' "${FIELD_KIT_TLS_HOSTS:-}" | tr ',' ' ') localhost 127.0.0.1 ::1; do
  name=${name#\[}
  name=${name%\]}
  case $name in
    '' | *[!A-Za-z0-9.:-]*) fail 'HONO_PUBLIC_ORIGIN or FIELD_KIT_TLS_HOSTS holds an invalid host name' ;;
    *:*:*) entry="IP:$name" ;;
    *:*) fail 'FIELD_KIT_TLS_HOSTS takes host names and IP addresses without a port' ;;
    *[!0-9.]*) entry="DNS:$name" ;;
    *) entry="IP:$name" ;;
  esac
  case ",$san," in
    *",$entry,"*) ;;
    *) san="${san:+$san,}$entry" ;;
  esac
done

mkdir -p "$CA_DIR" "$TLS_DIR"
chmod 700 "$CA_DIR"
chmod 755 "$TLS_DIR"
work=$(mktemp -d "$CA_DIR/.work.XXXXXX")
trap 'rm -rf "$work"' EXIT

new_key() {
  openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out "$1"
  chmod 600 "$1"
}

# sign <days> <extensions file> <section> <csr> <out> <signer args...>
sign() {
  days=$1 ext=$2 section=$3 csr=$4 out=$5
  shift 5
  : >"$work/index"
  cat >"$work/sign.cnf" <<EOF
[ca]
default_ca = local
[local]
database = $work/index
new_certs_dir = $work
serial = $work/serial
default_md = sha256
policy = any
unique_subject = no
[any]
commonName = supplied
EOF
  openssl ca -batch -notext -rand_serial -config "$work/sign.cnf" \
    -startdate "$not_before" -enddate "$(stamp $((now - 86400 + days * 86400)))" \
    -extfile "$ext" -extensions "$section" -in "$csr" -out "$out" "$@" >"$work/sign.log" 2>&1 || {
    cat "$work/sign.log" >&2
    fail 'could not sign a certificate'
  }
}

if [ ! -e "$CA_DIR/ca.key" ] && [ ! -e "$CA_DIR/ca.crt" ]; then
  cat >"$work/ca.cnf" <<EOF
[req]
distinguished_name = dn
prompt = no
[dn]
CN = Terrastories Field Kit CA $(openssl rand -hex 4)
[v3_ca]
basicConstraints = critical,CA:TRUE,pathlen:0
keyUsage = critical,keyCertSign,cRLSign
subjectKeyIdentifier = hash
EOF
  new_key "$work/ca.key"
  openssl req -new -config "$work/ca.cnf" -key "$work/ca.key" -out "$work/ca.csr"
  sign 3650 "$work/ca.cnf" v3_ca "$work/ca.csr" "$work/ca.crt" \
    -selfsign -keyfile "$work/ca.key"
  mv "$work/ca.key" "$CA_DIR/ca.key"
  mv "$work/ca.crt" "$CA_DIR/ca.crt"
  printf '%s\n' "$now" >"$CA_DIR/last-issued"
fi
# Never replace half a CA silently: enrolled devices trust the old one.
[ -s "$CA_DIR/ca.key" ] && [ -s "$CA_DIR/ca.crt" ] ||
  fail 'incomplete CA in the CA volume; see runbook R4 in docs/OPERATIONS-GOVERNANCE.md'
openssl verify -attime "$now" -CAfile "$CA_DIR/ca.crt" "$CA_DIR/ca.crt" >/dev/null 2>&1 ||
  fail 'the CA is expired or not yet valid; check the system clock, else see runbook R4 in docs/OPERATIONS-GOVERNANCE.md'

# A power cut between the two renames below can leave a key from another issue.
pair_matches() {
  [ "$(openssl pkey -in "$TLS_DIR/server.key" -pubout 2>/dev/null)" = \
    "$(openssl x509 -in "$TLS_DIR/server.crt" -noout -pubkey 2>/dev/null)" ]
}

if [ ! -s "$TLS_DIR/server.key" ] || [ ! -s "$TLS_DIR/server.crt" ] || ! pair_matches ||
  [ "$(cat "$TLS_DIR/server.san" 2>/dev/null)" != "$san" ] ||
  ! openssl verify -attime "$now" -CAfile "$CA_DIR/ca.crt" "$TLS_DIR/server.crt" >/dev/null 2>&1 ||
  ! openssl verify -attime $((now + 2592000)) -CAfile "$CA_DIR/ca.crt" "$TLS_DIR/server.crt" >/dev/null 2>&1; then
  cat >"$work/leaf.cnf" <<EOF
[req]
distinguished_name = dn
prompt = no
[dn]
CN = terrastories-field-kit
[v3_leaf]
basicConstraints = critical,CA:FALSE
keyUsage = critical,digitalSignature
extendedKeyUsage = serverAuth
subjectKeyIdentifier = hash
authorityKeyIdentifier = keyid
subjectAltName = $san
EOF
  new_key "$work/server.key"
  openssl req -new -config "$work/leaf.cnf" -key "$work/server.key" -out "$work/server.csr"
  sign 825 "$work/leaf.cnf" v3_leaf "$work/server.csr" "$work/server.crt" \
    -cert "$CA_DIR/ca.crt" -keyfile "$CA_DIR/ca.key"
  # The work directory is on another volume: copy next to the target, then
  # rename, so nginx never reads a partly written file.
  for file in server.key server.crt; do
    cp "$work/$file" "$TLS_DIR/.$file.new"
    mv "$TLS_DIR/.$file.new" "$TLS_DIR/$file"
  done
  printf '%s\n' "$san" >"$TLS_DIR/server.san"
  printf '%s\n' "$now" >"$CA_DIR/last-issued"
fi

cp "$CA_DIR/ca.crt" "$TLS_DIR/ca.crt"

if [ "$plain" = 'true' ]; then
  echo 'listen 80;' >"$TLS_DIR/http-listen.conf"
  echo '# Plain HTTP opted in: port 80 is served by the main server.' >"$TLS_DIR/http-redirect.conf"
  echo 'field-kit-tls: WARNING: plain HTTP is enabled (HONO_ALLOW_PLAIN_HTTP=true)'
else
  echo '# HTTPS only.' >"$TLS_DIR/http-listen.conf"
  cat >"$TLS_DIR/http-redirect.conf" <<EOF
server {
    listen 80;
    server_name _;
    # The public CA certificate, so a new device can enrol before trusting it.
    location = /ca.crt {
        alias /etc/nginx/tls/ca.crt;
        default_type application/x-x509-ca-cert;
    }
    location / {
        return 301 https://\$host${port}\$request_uri;
    }
}
EOF
fi
chmod 644 "$TLS_DIR/ca.crt" "$TLS_DIR/server.crt" "$TLS_DIR/server.san" \
  "$TLS_DIR/http-listen.conf" "$TLS_DIR/http-redirect.conf"

echo "field-kit-tls: certificate covers $san"
echo "field-kit-tls: CA $(openssl x509 -noout -fingerprint -sha256 -in "$CA_DIR/ca.crt")"
