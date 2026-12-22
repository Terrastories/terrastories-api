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

host=${origin#*://}
host=${host%%/*}
case $host in
  \[*) host=${host#\[} && host=${host%%\]*} ;;
  *) host=${host%%:*} ;;
esac

san=''
for name in "$host" $(printf '%s' "${FIELD_KIT_TLS_HOSTS:-}" | tr ',' ' ') localhost 127.0.0.1; do
  case $name in
    '' | *[!A-Za-z0-9.:_-]*) fail 'HONO_PUBLIC_ORIGIN or FIELD_KIT_TLS_HOSTS holds an invalid host name' ;;
    *:*) entry="IP:$name" ;;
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
  openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out "$1" 2>/dev/null
  chmod 600 "$1"
}

if [ ! -e "$CA_DIR/ca.key" ] && [ ! -e "$CA_DIR/ca.crt" ]; then
  cat >"$work/ca.cnf" <<EOF
[req]
distinguished_name = dn
x509_extensions = v3_ca
prompt = no
[dn]
CN = Terrastories Field Kit CA $(openssl rand -hex 4)
[v3_ca]
basicConstraints = critical,CA:TRUE,pathlen:0
keyUsage = critical,keyCertSign,cRLSign
subjectKeyIdentifier = hash
EOF
  new_key "$work/ca.key"
  openssl req -x509 -new -sha256 -days 3650 -config "$work/ca.cnf" \
    -key "$work/ca.key" -out "$work/ca.crt"
  mv "$work/ca.key" "$CA_DIR/ca.key"
  mv "$work/ca.crt" "$CA_DIR/ca.crt"
fi
# Never replace half a CA silently: enrolled devices trust the old one.
[ -s "$CA_DIR/ca.key" ] && [ -s "$CA_DIR/ca.crt" ] ||
  fail 'incomplete CA in the CA volume; see runbook R4 in docs/OPERATIONS-GOVERNANCE.md'

if [ ! -s "$TLS_DIR/server.key" ] || [ ! -s "$TLS_DIR/server.crt" ] ||
  [ "$(cat "$TLS_DIR/server.san" 2>/dev/null)" != "$san" ] ||
  ! openssl x509 -checkend 2592000 -noout -in "$TLS_DIR/server.crt" >/dev/null 2>&1 ||
  ! openssl verify -CAfile "$CA_DIR/ca.crt" "$TLS_DIR/server.crt" >/dev/null 2>&1; then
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
  openssl x509 -req -sha256 -days 825 -in "$work/server.csr" \
    -CA "$CA_DIR/ca.crt" -CAkey "$CA_DIR/ca.key" \
    -set_serial "0x01$(openssl rand -hex 16)" \
    -extfile "$work/leaf.cnf" -extensions v3_leaf -out "$work/server.crt" 2>/dev/null
  cp "$work/server.key" "$TLS_DIR/server.key"
  cp "$work/server.crt" "$TLS_DIR/server.crt"
  chmod 600 "$TLS_DIR/server.key"
  printf '%s\n' "$san" >"$TLS_DIR/server.san"
fi

cp "$CA_DIR/ca.crt" "$TLS_DIR/ca.crt"

if [ "${HONO_ALLOW_PLAIN_HTTP:-false}" = 'true' ]; then
  echo 'listen 80;' >"$TLS_DIR/http-listen.conf"
  echo '# Plain HTTP opted in: port 80 is served by the main server.' >"$TLS_DIR/http-redirect.conf"
  echo 'field-kit-tls: WARNING: plain HTTP is enabled (HONO_ALLOW_PLAIN_HTTP=true)'
else
  echo '# HTTPS only.' >"$TLS_DIR/http-listen.conf"
  cat >"$TLS_DIR/http-redirect.conf" <<'EOF'
server {
    listen 80;
    server_name _;
    # The public CA certificate, so a new device can enrol before trusting it.
    location = /ca.crt {
        alias /etc/nginx/tls/ca.crt;
        default_type application/x-x509-ca-cert;
    }
    location / {
        return 301 https://$host$request_uri;
    }
}
EOF
fi
chmod 644 "$TLS_DIR/ca.crt" "$TLS_DIR/server.crt" "$TLS_DIR/server.san" \
  "$TLS_DIR/http-listen.conf" "$TLS_DIR/http-redirect.conf"

echo "field-kit-tls: certificate covers $san"
echo "field-kit-tls: CA $(openssl x509 -noout -fingerprint -sha256 -in "$CA_DIR/ca.crt")"
