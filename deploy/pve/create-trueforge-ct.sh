#!/usr/bin/env bash
# Creates an unprivileged LXC with Docker on a Proxmox VE node and starts TrueForge with Docker Compose.
# Runs as root on the target node (pct exec only works locally). Without --yes it only prints the plan.
# The code comes either from git clone (--repo/--ref) or from a git bundle (--bundle, see ship-bundle.sh).
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: create-trueforge-ct.sh --ctid ID --template VOLID --rootfs STORE [options] [--yes]

  --ctid ID          new CT ID (must be free cluster-wide)
  --hostname NAME    (default: trueforge)
  --template VOLID   Debian 12 container template, e.g. <storage>:vztmpl/debian-12-standard_12.12-1_amd64.tar.zst (required)
  --rootfs STORE     storage for the root filesystem (required)
  --disk GB          (default: 20)
  --cores N          (default: 4)
  --memory MB        (default: 4096)
  --bridge BR        (default: vmbr0)
  --vlan TAG         VLAN tag on the bridge (default: untagged)
  --ip CIDR|dhcp     address (default: dhcp)
  --gateway IP       gateway, only with a static --ip
  --repo URL         TrueForge repo (default: https://github.com/truefoundry/trueforge)
  --ref REF          branch/tag/commit (default: main)
  --bundle PATH      git bundle on the node instead of --repo/--ref (contains exactly one ref refs/ship/*, is placed
                     in the CT with pct push and checked out detached)
  --gateway-ca PATH  ca.crt of an msb-gateway on the node (never ca.key); repeat once per gateway. All are concatenated
                     into /opt/trueforge/certs/msb-gateway-ca.crt; starts Compose with
                     deploy/pve/trueforge-msb.compose.override.yml (NODE_EXTRA_CA_CERTS)
  --yes              actually execute
EOF
}

CTID="" HOSTNAME_="trueforge" TEMPLATE="" ROOTFS=""
DISK=20 CORES=4 MEMORY=4096 BRIDGE="vmbr0" VLAN="" IPCFG="dhcp" GATEWAY="" REPO="https://github.com/truefoundry/trueforge" REF="main" APPLY=0
BUNDLE="" GATEWAY_CAS=() REPO_SET=0 VERIFY_REPO="" CA_PEM=""
while [ $# -gt 0 ]; do
  case "$1" in
    --ctid) CTID="$2"; shift 2 ;;
    --hostname) HOSTNAME_="$2"; shift 2 ;;
    --template) TEMPLATE="$2"; shift 2 ;;
    --rootfs) ROOTFS="$2"; shift 2 ;;
    --disk) DISK="$2"; shift 2 ;;
    --cores) CORES="$2"; shift 2 ;;
    --memory) MEMORY="$2"; shift 2 ;;
    --bridge) BRIDGE="$2"; shift 2 ;;
    --vlan) VLAN="$2"; shift 2 ;;
    --ip) IPCFG="$2"; shift 2 ;;
    --gateway) GATEWAY="$2"; shift 2 ;;
    --repo) REPO="$2"; REPO_SET=1; shift 2 ;;
    --ref) REF="$2"; REPO_SET=1; shift 2 ;;
    --bundle) BUNDLE="$2"; shift 2 ;;
    --gateway-ca) GATEWAY_CAS+=("$2"); shift 2 ;;
    --yes) APPLY=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage; exit 2 ;;
  esac
done
[ -n "$CTID" ] && [ -n "$TEMPLATE" ] && [ -n "$ROOTFS" ] || { usage; exit 2; }
trap 'rm -rf "$VERIFY_REPO" "$CA_PEM"' EXIT
if [ -n "$BUNDLE" ]; then
  [ "$REPO_SET" = 0 ] || { echo "--bundle excludes --repo/--ref." >&2; exit 2; }
  [ -f "$BUNDLE" ] || { echo "Bundle missing: ${BUNDLE}" >&2; exit 1; }
  command -v git >/dev/null || { echo "git is missing on the node (needed to verify the bundle)." >&2; exit 1; }
  VERIFY_REPO="$(mktemp -d)"
  git init -q "$VERIFY_REPO"
  git -C "$VERIFY_REPO" bundle verify "$(realpath "$BUNDLE")" >/dev/null 2>&1 || { echo "Invalid bundle (git bundle verify): ${BUNDLE}" >&2; exit 1; }
  [ "$(git bundle list-heads "$BUNDLE" | awk '$2 ~ /^refs\/ship\//' | wc -l)" = 1 ] \
    || { echo "Bundle must contain exactly one ref refs/ship/*: ${BUNDLE}" >&2; exit 1; }
fi
if [ "${#GATEWAY_CAS[@]}" -gt 0 ]; then
  CA_PEM="$(mktemp)"
  for ca in "${GATEWAY_CAS[@]}"; do
    [ -f "$ca" ] || { echo "Gateway CA missing: ${ca}" >&2; exit 1; }
    if grep -q "PRIVATE KEY" "$ca"; then
      echo "${ca} contains a private key; pass only ca.crt, never ca.key." >&2; exit 1
    fi
    grep -q "BEGIN CERTIFICATE" "$ca" || { echo "${ca} is not a PEM certificate." >&2; exit 1; }
    printf '%s\n' "$(cat "$ca")" >> "$CA_PEM" # newline-terminated so concatenated PEM blocks stay separate
  done
fi
if [ -n "$BUNDLE" ]; then SRC_DESC="bundle ${BUNDLE}"; else SRC_DESC="${REPO}@${REF}"; fi
if [ "${#GATEWAY_CAS[@]}" -gt 0 ]; then
  COMPOSE_CMD="docker compose -f docker-compose.yml -f deploy/pve/trueforge-msb.compose.override.yml"
  CA_DESC="gateway CAs (${#GATEWAY_CAS[@]}): ${GATEWAY_CAS[*]} -> /opt/trueforge/certs/msb-gateway-ca.crt (0644), NODE_EXTRA_CA_CERTS via Compose override"
else
  COMPOSE_CMD="docker compose"
  CA_DESC="no gateway CA"
fi
if pvesh get /cluster/resources --type vm --output-format json | grep -q "\"vmid\":${CTID}[,}]"; then
  echo "ID ${CTID} is already in use." >&2; exit 1
fi
pvesm list "${TEMPLATE%%:*}" --content vztmpl | grep -q "${TEMPLATE}" || { echo "Template missing: ${TEMPLATE}" >&2; exit 1; }

cat <<EOF
Plan on $(hostname):
  CT ${CTID} '${HOSTNAME_}': unprivileged, nesting=1,keyctl=1, ${CORES} cores, ${MEMORY} MB, ${DISK}G on ${ROOTFS}
  Network ${BRIDGE}${VLAN:+ (VLAN ${VLAN})} ${IPCFG}${GATEWAY:+ via ${GATEWAY}}, firewall=1, onboot 1, no root password (access: pct enter ${CTID})
  Docker from download.docker.com, TrueForge ${SRC_DESC} into /opt/trueforge, ${COMPOSE_CMD} up -d --build (~15 min)
  ${CA_DESC}
  .env: TRUEFORGE_API_KEY and POSTGRES_PASSWORD random; no LLM/sandbox keys
Warning: Without OIDC, TrueForge has no login. Do not expose it externally.
Rollback: pct stop ${CTID}; pct destroy ${CTID}
EOF
[ "$APPLY" = 1 ] || { echo "Plan only. Run with --yes to execute."; exit 0; }

pct create "$CTID" "$TEMPLATE" --hostname "$HOSTNAME_" --unprivileged 1 --features nesting=1,keyctl=1 \
  --cores "$CORES" --memory "$MEMORY" --swap 512 --rootfs "${ROOTFS}:${DISK}" \
  --net0 "name=eth0,bridge=${BRIDGE},firewall=1,ip=${IPCFG}${GATEWAY:+,gw=${GATEWAY}}${VLAN:+,tag=${VLAN}},type=veth" --onboot 1 --ostype debian \
  --description "TrueForge via Docker Compose (${SRC_DESC})"
pct start "$CTID"
sleep 5
[ -z "$BUNDLE" ] || pct push "$CTID" "$BUNDLE" /tmp/trueforge.bundle --perms 0600

pct exec "$CTID" -- bash -euo pipefail -c "
  export DEBIAN_FRONTEND=noninteractive
  apt-get update && apt-get -y upgrade
  apt-get install -y ca-certificates curl gnupg git openssl
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc
  gpg --show-keys --with-colons /etc/apt/keyrings/docker.asc | awk -F: '/^fpr/{print \$10; exit}' \
    | grep -qx 9DC858229FC7DD38854AE2D88D81803C0EBFCD88
  . /etc/os-release
  echo \"deb [arch=\$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian \$VERSION_CODENAME stable\" \
    > /etc/apt/sources.list.d/docker.list
  apt-get update
  apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
  systemctl enable --now docker
  if [ -f /tmp/trueforge.bundle ]; then
    git init --quiet /opt/trueforge
    git -C /opt/trueforge fetch --quiet --force /tmp/trueforge.bundle '+refs/ship/*:refs/ship/*'
    [ \"\$(git -C /opt/trueforge for-each-ref --format='%(refname)' refs/ship | wc -l)\" = 1 ]
    git -C /opt/trueforge checkout --quiet --detach \"\$(git -C /opt/trueforge for-each-ref --format='%(objectname)' refs/ship)\"
    rm -f /tmp/trueforge.bundle
  else
    git clone '${REPO}' /opt/trueforge
    git -C /opt/trueforge checkout '${REF}'
  fi
  cd /opt/trueforge
  cp packages/trueforge/.env.example packages/trueforge/.env
  chmod 600 packages/trueforge/.env
  set_env() { if grep -q \"^\$1=\" packages/trueforge/.env; then sed -i \"s|^\$1=.*|\$1=\$2|\" packages/trueforge/.env; else echo \"\$1=\$2\" >> packages/trueforge/.env; fi; }
  set_env TRUEFORGE_API_KEY \"\$(openssl rand -hex 32)\"
  set_env POSTGRES_PASSWORD \"\$(openssl rand -hex 24)\"
"
if [ "${#GATEWAY_CAS[@]}" -gt 0 ]; then
  pct exec "$CTID" -- install -d -m 0755 /opt/trueforge/certs
  pct push "$CTID" "$CA_PEM" /opt/trueforge/certs/msb-gateway-ca.crt --perms 0644
fi
pct exec "$CTID" -- bash -euo pipefail -c "
  cd /opt/trueforge
  ${COMPOSE_CMD} up -d --build
  ${COMPOSE_CMD} ps
"
IP="$(pct exec "$CTID" -- hostname -I | awk '{print $1}')"
echo "TrueForge: http://${IP}:8791/"
