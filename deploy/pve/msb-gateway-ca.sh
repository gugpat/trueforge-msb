#!/usr/bin/env bash
# Creates a small private CA and a server certificate for the msb-gateway (TLS).
# Runs on the msb host. The CA key (ca.key) never leaves the host; TrueForge only gets ca.crt
# (via NODE_EXTRA_CA_CERTS). Never overwrites existing files. Without --yes it only prints the plan.
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: msb-gateway-ca.sh --out DIR --cn DNS-NAME --ip IP [--yes]

  --out DIR     target directory for ca.key, ca.crt, server.key, server.crt
  --cn NAME     DNS name of the gateway (CN and SAN DNS)
  --ip IP       IP address of the gateway (SAN IP)
  --yes         actually execute
EOF
}

OUT="" CN="" IP="" APPLY=0
while [ $# -gt 0 ]; do
  case "$1" in
    --out) OUT="$2"; shift 2 ;;
    --cn) CN="$2"; shift 2 ;;
    --ip) IP="$2"; shift 2 ;;
    --yes) APPLY=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage; exit 2 ;;
  esac
done
[ -n "$OUT" ] && [ -n "$CN" ] && [ -n "$IP" ] || { usage; exit 2; }
command -v openssl >/dev/null || { echo "openssl is missing." >&2; exit 1; }
# The name constraint below is built from an IPv4 mask, so IPv6 is not supported.
IFS=. read -r o1 o2 o3 o4 extra <<<"$IP"
for o in "$o1" "$o2" "$o3" "$o4"; do
  [[ "$o" =~ ^[0-9]{1,3}$ ]] && [ "$((10#$o))" -le 255 ] || { echo "--ip must be an IPv4 address: ${IP}" >&2; exit 2; }
done
[ -z "${extra:-}" ] || { echo "--ip must be an IPv4 address: ${IP}" >&2; exit 2; }

FILES="ca.key ca.crt server.key server.crt"
for f in $FILES; do
  [ ! -e "$OUT/$f" ] || { echo "$OUT/$f already exists; nothing is overwritten. Aborting." >&2; exit 1; }
done

cat <<EOF
Plan:
  Directory    ${OUT}
  CA           EC P-256, 3650 Tage, CN 'msb-gateway CA', basicConstraints=critical,CA:TRUE,pathlen:0
               nameConstraints=critical,permitted;DNS:${CN},permitted;IP:${IP}/255.255.255.255 (CA signs only for this host)
  Server      EC P-256, 825 Tage, CN ${CN}, SAN DNS:${CN},IP:${IP}, extendedKeyUsage=serverAuth
  Files        ${FILES// /, } (keys with 0600)
EOF
[ "$APPLY" = 1 ] || { echo "Plan only. Run with --yes to execute."; exit 0; }

umask 077
mkdir -p "$OUT"
WORK="$(mktemp -d "$OUT/.work.XXXXXX")" # inside the target: same filesystem, native paths
trap 'rm -rf "$WORK"' EXIT

openssl ecparam -name prime256v1 -genkey -noout -out "$WORK/ca.key"
openssl req -x509 -new -key "$WORK/ca.key" -sha256 -days 3650 -subj "/CN=msb-gateway CA" \
  -addext "basicConstraints=critical,CA:TRUE,pathlen:0" \
  -addext "keyUsage=critical,keyCertSign,cRLSign" \
  -addext "nameConstraints=critical,permitted;DNS:${CN},permitted;IP:${IP}/255.255.255.255" \
  -out "$WORK/ca.crt"

openssl ecparam -name prime256v1 -genkey -noout -out "$WORK/server.key"
openssl req -new -key "$WORK/server.key" -subj "/CN=${CN}" -out "$WORK/server.csr"
printf 'subjectAltName=DNS:%s,IP:%s\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n' "$CN" "$IP" > "$WORK/server.ext"
openssl x509 -req -in "$WORK/server.csr" -CA "$WORK/ca.crt" -CAkey "$WORK/ca.key" -CAcreateserial \
  -sha256 -days 825 -extfile "$WORK/server.ext" -out "$WORK/server.crt"

# move into the target only at the end, without overwriting (-n)
for f in $FILES; do
  mv -n "$WORK/$f" "$OUT/$f"
done
chmod 0600 "$OUT/ca.key" "$OUT/server.key"
chmod 0644 "$OUT/ca.crt" "$OUT/server.crt"
echo "Done. Distribute only ${OUT}/ca.crt to TrueForge (NODE_EXTRA_CA_CERTS); ca.key stays on this host."
