#!/usr/bin/env bash
# Installs the msb-gateway as a systemd service on the msb host (after msb-host-setup.sh and msb-gateway-ca.sh).
# Run as root. Without --yes it only checks prerequisites and prints the plan; nothing is changed.
# The API key is never printed: read it with 'sudo cat /etc/msb-gateway/api_key' if needed.
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: install-msb-gateway.sh --checkout DIR --public-url https://NAME:PORT --cert-dir DIR [--yes]

  --checkout DIR     checkout of this repo (readable by msb-gateway, not under /home or /root), e.g. /opt/msb-gateway
  --public-url URL   origin under which TrueForge reaches the gateway (https, no path, PORT >= 1024; the service
                     listens there); NAME must be in the certificate
  --cert-dir DIR     output of msb-gateway-ca.sh (server.crt, server.key, ca.crt); ca.key is not touched
  --yes              actually execute
EOF
}

CHECKOUT="" PUBLIC_URL="" CERT_DIR="" APPLY=0
while [ $# -gt 0 ]; do
  case "$1" in
    --checkout) CHECKOUT="$2"; shift 2 ;;
    --public-url) PUBLIC_URL="$2"; shift 2 ;;
    --cert-dir) CERT_DIR="$2"; shift 2 ;;
    --yes) APPLY=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage; exit 2 ;;
  esac
done
[ -n "$CHECKOUT" ] && [ -n "$PUBLIC_URL" ] && [ -n "$CERT_DIR" ] || { usage; exit 2; }

MSB_USER="msb-gateway"
MSB_HOME_DIR="/var/lib/msb-gateway-home"
ETC_DIR="/etc/msb-gateway"
TLS_DIR="${ETC_DIR}/tls"
ENV_FILE="${ETC_DIR}/env"
KEY_FILE="${ETC_DIR}/api_key"
STATE_DB="/var/lib/msb-gateway/state.db"
UNIT_DIR="/etc/systemd/system"
UNITS="msb-sandboxes-shutdown.service msb-gateway.service"

fail() { echo "$1" >&2; exit 1; }

[ "$(id -u)" = 0 ] || fail "Run as root."
for tool in node corepack openssl jq curl systemctl runuser realpath; do
  command -v "$tool" >/dev/null || fail "$tool is missing (run msb-host-setup.sh first)."
done
id "$MSB_USER" >/dev/null 2>&1 || fail "User $MSB_USER is missing (run msb-host-setup.sh first)."
[ -x "${MSB_HOME_DIR}/.microsandbox/bin/msb" ] || fail "microsandbox for $MSB_USER is missing (${MSB_HOME_DIR}/.microsandbox/bin/msb)."

CHECKOUT="$(realpath -e "$CHECKOUT")" || fail "Checkout not found."
# The path ends up in the units via sed: only harmless characters.
[[ "$CHECKOUT" =~ ^/[A-Za-z0-9._/-]+$ ]] || fail "Checkout path contains special characters: $CHECKOUT"
case "$CHECKOUT/" in
  /home/*|/root/*) fail "A checkout under /home or /root is invisible to the service (ProtectHome=yes)." ;;
esac
PKG="${CHECKOUT}/packages/msb-gateway"
for f in pnpm-lock.yaml packages/msb-gateway/src/main.ts packages/msb-gateway/deploy/msb-gateway.service \
  packages/msb-gateway/deploy/msb-sandboxes-shutdown.service packages/msb-gateway/deploy/stop-sandboxes.sh; do
  [ -f "${CHECKOUT}/$f" ] || fail "Checkout is missing $f."
done
runuser -u "$MSB_USER" -- test -r "${PKG}/src/main.ts" || fail "$MSB_USER cannot read the checkout: $CHECKOUT"
# root runs pnpm in the checkout (which loads .npmrc/.pnpmfile.cjs there): only a root-owned tree that others cannot write is acceptable.
FOREIGN="$(find "$CHECKOUT" -name node_modules -prune -o ! -type l \( ! -user root -o -perm /022 \) -print -quit)"
[ -z "$FOREIGN" ] || fail "Checkout must be owned by root and must not be group- or world-writable (e.g. ${FOREIGN})."

[[ "$PUBLIC_URL" =~ ^https://([A-Za-z0-9.-]+):([0-9]+)/?$ ]] || fail "--public-url must be https://NAME:PORT (no path)."
URL_HOST="${BASH_REMATCH[1]}"
URL_PORT="${BASH_REMATCH[2]}"
# The service listens on this port directly and, running as msb-gateway, cannot bind privileged ports.
[ "$URL_PORT" -ge 1024 ] && [ "$URL_PORT" -le 65535 ] || fail "PORT in --public-url must be between 1024 and 65535."
PUBLIC_URL="https://${URL_HOST}:${URL_PORT}"

CERT_DIR="$(realpath -e "$CERT_DIR")" || fail "Certificate directory not found."
for f in server.crt server.key ca.crt; do
  [ -f "${CERT_DIR}/$f" ] || fail "${CERT_DIR} is missing $f (msb-gateway-ca.sh)."
done
if [[ "$URL_HOST" =~ ^[0-9.]+$ ]]; then CHECK="-checkip"; else CHECK="-checkhost"; fi
openssl x509 -in "${CERT_DIR}/server.crt" -noout "$CHECK" "$URL_HOST" | grep -q 'does match' \
  || fail "server.crt is not valid for ${URL_HOST}."

if [ -e "$KEY_FILE" ]; then
  KEY_PLAN="${KEY_FILE} exists and is kept (permissions set to 0600 root:root)"
else
  KEY_PLAN="${KEY_FILE} will be created (0600 root:root): random key (openssl rand -hex 32, not printed)"
fi
if [ -e "$ENV_FILE" ]; then
  grep -q '^MSB_GATEWAY_API_KEY=' "$ENV_FILE" \
    && fail "${ENV_FILE} contains MSB_GATEWAY_API_KEY: move the key to ${KEY_FILE} (one line, key only) and delete the line."
  ENV_PLAN="${ENV_FILE} is kept (permissions 0600 root:root); set PUBLIC_URL/PORT to ${PUBLIC_URL}/${URL_PORT} if different"
else
  ENV_PLAN="${ENV_FILE} will be created (0600 root:root, no key): PUBLIC_URL ${PUBLIC_URL}, PORT ${URL_PORT},
               TLS paths under ${TLS_DIR}, STATE_DB ${STATE_DB}"
fi

cat <<EOF
Plan on $(hostname):
  1. ${CHECKOUT}: corepack pnpm install --frozen-lockfile --filter msb-gateway... --ignore-scripts
     (native modules come as prebuilds; the script checks that better-sqlite3 and microsandbox load as ${MSB_USER})
  2. ${TLS_DIR} (0750 root:${MSB_USER}): server.crt (0644) and server.key (0640) from ${CERT_DIR}; ca.key is left untouched
  3. ${KEY_PLAN} (passed to the service via LoadCredential)
     ${ENV_PLAN}
  4. ${UNIT_DIR}: ${UNITS// /, } (paths /opt/msb-gateway -> ${CHECKOUT})
  5. systemctl daemon-reload; enable both units; start the hook (never restart it: its stop stops all sandboxes);
     (re)start msb-gateway, running sandboxes stay (KillMode=process)
  6. curl --cacert ${CERT_DIR}/ca.crt --resolve ${URL_HOST}:${URL_PORT}:127.0.0.1 ${PUBLIC_URL}/healthz
EOF
[ "$APPLY" = 1 ] || { echo "Plan only. Run with --yes to execute."; exit 0; }

echo "1/6 Dependencies"
# With the default umask: node_modules must be readable by msb-gateway.
(cd "$CHECKOUT" && umask 022 && COREPACK_ENABLE_DOWNLOAD_PROMPT=0 corepack pnpm install --frozen-lockfile --filter 'msb-gateway...' --ignore-scripts)
(cd "$PKG" && runuser -u "$MSB_USER" -- node --input-type=module -e \
  'import Database from "better-sqlite3"; new Database(":memory:").close(); await import("microsandbox");') \
  || fail "better-sqlite3 or microsandbox does not load (native modules)."

# From here on, only files with secrets or configuration are created.
umask 077

echo "2/6 TLS"
install -d -m 0750 -o root -g "$MSB_USER" "$ETC_DIR" "$TLS_DIR"
install -m 0644 -o root -g "$MSB_USER" "${CERT_DIR}/server.crt" "${TLS_DIR}/server.crt"
install -m 0640 -o root -g "$MSB_USER" "${CERT_DIR}/server.key" "${TLS_DIR}/server.key"

echo "3/6 API key and environment"
if [ ! -e "$KEY_FILE" ]; then
  KEY="$(openssl rand -hex 32)" || fail "openssl rand failed."
  [[ "$KEY" =~ ^[0-9a-f]{64}$ ]] || fail "Generated key is not 64 hex characters; nothing written."
  TMP_KEY="$(mktemp "${ETC_DIR}/.api_key.XXXXXX")"
  echo "$KEY" > "$TMP_KEY"
  unset KEY
  chown root:root "$TMP_KEY"
  chmod 0600 "$TMP_KEY"
  mv "$TMP_KEY" "$KEY_FILE"
  echo "${KEY_FILE} created (read it with: sudo cat ${KEY_FILE})."
else
  echo "${KEY_FILE} is kept."
fi
if [ ! -e "$ENV_FILE" ]; then
  TMP_ENV="$(mktemp "${ETC_DIR}/.env.XXXXXX")"
  {
    echo "MSB_GATEWAY_PUBLIC_URL=${PUBLIC_URL}"
    echo "MSB_GATEWAY_PORT=${URL_PORT}"
    echo "MSB_GATEWAY_TLS_CERT_FILE=${TLS_DIR}/server.crt"
    echo "MSB_GATEWAY_TLS_KEY_FILE=${TLS_DIR}/server.key"
    echo "MSB_GATEWAY_STATE_DB=${STATE_DB}"
  } > "$TMP_ENV"
  mv "$TMP_ENV" "$ENV_FILE"
  echo "${ENV_FILE} created."
else
  # Only the non-secret values the health check below relies on (character set checked above).
  for entry in "MSB_GATEWAY_PUBLIC_URL=${PUBLIC_URL}" "MSB_GATEWAY_PORT=${URL_PORT}"; do
    if ! grep -qxF "$entry" "$ENV_FILE"; then
      sed -i "/^${entry%%=*}=/d" "$ENV_FILE"
      echo "$entry" >> "$ENV_FILE"
      echo "${ENV_FILE}: ${entry} set."
    fi
  done
fi
chown root:root "$KEY_FILE" "$ENV_FILE"
chmod 0600 "$KEY_FILE" "$ENV_FILE"

echo "4/6 Units"
for unit in $UNITS; do
  sed "s#/opt/msb-gateway#${CHECKOUT}#g" "${PKG}/deploy/${unit}" > "${UNIT_DIR}/${unit}"
  chmod 0644 "${UNIT_DIR}/${unit}"
done

echo "5/6 Services"
systemctl daemon-reload
# shellcheck disable=SC2086 # UNITS is a fixed, word-split list
systemctl enable $UNITS
# Start only: restarting the hook would run its ExecStop and stop all sandboxes.
systemctl start msb-sandboxes-shutdown.service
# On an update, restart picks up the new checkout.
systemctl restart msb-gateway.service

echo "6/6 Health check"
for _ in $(seq 1 30); do
  if curl -fs --cacert "${CERT_DIR}/ca.crt" --resolve "${URL_HOST}:${URL_PORT}:127.0.0.1" "${PUBLIC_URL}/healthz"; then
    echo
    echo "Done."
    exit 0
  fi
  sleep 1
done
curl -fsS --cacert "${CERT_DIR}/ca.crt" --resolve "${URL_HOST}:${URL_PORT}:127.0.0.1" "${PUBLIC_URL}/healthz" || true
fail "healthz is not reachable; check 'journalctl -u msb-gateway'."
