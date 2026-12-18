#!/usr/bin/env bash
# Creates an Ubuntu 24.04 VM on a Proxmox VE node as a microsandbox host (nested KVM).
# Runs as root on the target node. Without --yes it only prints the plan.
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: create-msb-host-vm.sh --vmid ID --sshkey FILE --storage STORE --snippets STORE [options] [--yes]

  --vmid ID            new VM ID (must be free cluster-wide)
  --sshkey FILE        public key for the cloud-init user
  --name NAME          VM name (default: msb-host)
  --storage STORE      disk and cloud-init storage (required)
  --snippets STORE     storage with content type "snippets" (required)
  --cores N            vCPUs (default: 4)
  --memory MB          RAM in MB (default: 8192)
  --disk GB            disk size (default: 40)
  --bridge BR          bridge (default: vmbr0)
  --vlan TAG           VLAN tag on the bridge (default: untagged)
  --ip CIDR|dhcp       address (default: dhcp)
  --gateway IP         gateway, only with a static --ip
  --user NAME          cloud-init user (default: ubuntu)
  --yes                actually execute
EOF
}

VMID="" SSHKEY="" NAME="msb-host" STORAGE="" SNIPPETS="" CORES=4 MEMORY=8192 DISK=40
BRIDGE="vmbr0" VLAN="" IPCFG="dhcp" GATEWAY="" CIUSER="ubuntu" APPLY=0
while [ $# -gt 0 ]; do
  case "$1" in
    --vmid) VMID="$2"; shift 2 ;;
    --sshkey) SSHKEY="$2"; shift 2 ;;
    --name) NAME="$2"; shift 2 ;;
    --storage) STORAGE="$2"; shift 2 ;;
    --snippets) SNIPPETS="$2"; shift 2 ;;
    --cores) CORES="$2"; shift 2 ;;
    --memory) MEMORY="$2"; shift 2 ;;
    --disk) DISK="$2"; shift 2 ;;
    --bridge) BRIDGE="$2"; shift 2 ;;
    --vlan) VLAN="$2"; shift 2 ;;
    --ip) IPCFG="$2"; shift 2 ;;
    --gateway) GATEWAY="$2"; shift 2 ;;
    --user) CIUSER="$2"; shift 2 ;;
    --yes) APPLY=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage; exit 2 ;;
  esac
done
[ -n "$VMID" ] && [ -n "$SSHKEY" ] && [ -n "$STORAGE" ] && [ -n "$SNIPPETS" ] || { usage; exit 2; }
[ -z "$GATEWAY" ] || [ "$IPCFG" != dhcp ] || { echo "--gateway needs a static --ip." >&2; exit 2; }
[ -r "$SSHKEY" ] || { echo "SSH key not readable: $SSHKEY" >&2; exit 2; }

IMG_BASE="https://cloud-images.ubuntu.com/noble/current"
IMG="noble-server-cloudimg-amd64.img"
WORK="/root/${NAME}-${VMID}"
SNIPPET="${NAME}-${VMID}-vendor.yaml"

# Preconditions (read-only)
if pvesh get /cluster/resources --type vm --output-format json | grep -q "\"vmid\":${VMID}[,}]"; then
  echo "VMID ${VMID} is already in use." >&2; exit 1
fi
NESTED="$(cat /sys/module/kvm_amd/parameters/nested 2>/dev/null || cat /sys/module/kvm_intel/parameters/nested 2>/dev/null || echo '?')"
case "$NESTED" in 1|Y) ;; *) echo "Nested virtualization is not enabled (nested=${NESTED})." >&2; exit 1 ;; esac
SNIPPET_DIR="$(pvesm path "${SNIPPETS}:snippets/${SNIPPET}" 2>/dev/null | xargs -r dirname || true)"
[ -n "$SNIPPET_DIR" ] || { echo "Storage ${SNIPPETS} does not support snippets." >&2; exit 1; }

cat <<EOF
Plan on $(hostname):
  VM ${VMID} '${NAME}': cpu host, ${CORES} vCPU, ${MEMORY} MB (balloon 0), ${DISK}G on ${STORAGE}
  Network ${BRIDGE}${VLAN:+ (VLAN ${VLAN})} ${IPCFG}${GATEWAY:+ via ${GATEWAY}}, firewall=1, onboot 0, cloud-init user '${CIUSER}' with $(basename "$SSHKEY")
  Image ${IMG_BASE}/${IMG} (SHA256 checked against SHA256SUMS), working directory ${WORK}
  Vendor snippet ${SNIPPETS}:snippets/${SNIPPET} (installs qemu-guest-agent)
Rollback: qm stop ${VMID}; qm destroy ${VMID} --purge; rm ${SNIPPET_DIR}/${SNIPPET}; rm -r ${WORK}
EOF
[ "$APPLY" = 1 ] || { echo "Plan only. Run with --yes to execute."; exit 0; }

mkdir -p "$WORK"
cd "$WORK"
curl -fsSLO "${IMG_BASE}/SHA256SUMS"
curl -fsSLO "${IMG_BASE}/${IMG}"
grep " \*\?${IMG}\$" SHA256SUMS | sed 's/ \*/  /' | sha256sum -c -

cat > "${SNIPPET_DIR}/${SNIPPET}" <<'EOF'
#cloud-config
package_update: true
packages:
  - qemu-guest-agent
runcmd:
  - [systemctl, enable, --now, qemu-guest-agent]
EOF

qm create "$VMID" --name "$NAME" --cpu host --cores "$CORES" --memory "$MEMORY" --balloon 0 \
  --net0 "virtio,bridge=${BRIDGE},firewall=1${VLAN:+,tag=${VLAN}}" --scsihw virtio-scsi-single --ostype l26 \
  --agent enabled=1 --onboot 0 --serial0 socket --vga serial0
qm set "$VMID" --scsi0 "${STORAGE}:0,import-from=${WORK}/${IMG}"
qm resize "$VMID" scsi0 "${DISK}G"
qm set "$VMID" --ide2 "${STORAGE}:cloudinit" --boot order=scsi0 \
  --ciuser "$CIUSER" --sshkeys "$SSHKEY" --ipconfig0 "ip=${IPCFG}${GATEWAY:+,gw=${GATEWAY}}" \
  --cicustom "vendor=${SNIPPETS}:snippets/${SNIPPET}"
rm -f "${WORK:?}/${IMG}"
qm start "$VMID"

echo "Waiting for the guest agent ..."
for _ in $(seq 1 60); do
  if qm guest cmd "$VMID" ping >/dev/null 2>&1; then break; fi
  sleep 5
done
qm guest cmd "$VMID" network-get-interfaces \
  | grep -o '"ip-address" *: *"[0-9.]*"' | grep -v '127.0.0.1' || echo "No IP from the guest agent."
echo "VM host key (to compare on first SSH):"
qm guest exec "$VMID" -- ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub || true
echo "Done. Next, inside the VM: deploy/pve/msb-host-setup.sh (microsandbox) or deploy/pve/boxlite-host-setup.sh (BoxLite)"
