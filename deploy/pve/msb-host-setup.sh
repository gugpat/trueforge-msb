#!/usr/bin/env bash
# Sets up Docker, Node 22 and microsandbox in the msb host VM (Ubuntu 24.04), with msb-gateway as the service user. Run as root in the VM.
# Without --yes it only checks and prints the plan.
set -euo pipefail

MSB_VERSION="v0.8.5"
# SHA256 of install.sh from the GitHub release v0.8.5 (release asset digest, verified 2026-12-13)
MSB_INSTALL_SHA256="9816da4b7c3d7ac04bccbeb23f12ae908621d2a4e9d15b8c6ab665b9f9f81b71"
DOCKER_KEY_FPR="9DC858229FC7DD38854AE2D88D81803C0EBFCD88"
# Fingerprint of https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key (verified 2026-12-13; the same key
# that the official NodeSource setup script installs)
NODESOURCE_KEY_FPR="6F71F525282841EEDAF851B42F59B5F99B1BE0B4"
NODE_MAJOR="22"
MSB_USER="${MSB_USER:-msb-gateway}"
MSB_HOME="${MSB_HOME:-/var/lib/msb-gateway-home}"
APPLY=0
[ "${1:-}" = "--yes" ] && APPLY=1
SMOKE_IMAGE="alpine"
SMOKE_NAME="msb-setup-smoke"
SMOKE_TIMEOUT_SECONDS=180

# Takes only the key with the pinned fingerprint from a downloaded key file into the apt keyring
# (additional keys in the file are discarded). Usage: pin_key FILE FINGERPRINT TARGET [--armor]
pin_key() {
  local src="$1" fpr="$2" dst="$3" armor="${4:-}" gh out
  gh="$(mktemp -d)"
  chmod 0700 "$gh"
  gpg --homedir "$gh" --batch --quiet --import "$src"
  # shellcheck disable=SC2086
  gpg --homedir "$gh" --batch --export $armor "$fpr" > "$dst"
  out="$(gpg --show-keys --with-colons "$dst")"
  rm -rf "$gh"
  [ "$(grep -c '^pub' <<<"$out")" = 1 ] && [ "$(awk -F: '/^fpr/{print $10; exit}' <<<"$out")" = "$fpr" ] \
    || { echo "Key fingerprint ${fpr} is not (the only key) in ${src}." >&2; rm -f "$dst"; exit 1; }
  chmod 0644 "$dst"
}

[ "$(id -u)" = 0 ] || { echo "Run as root." >&2; exit 1; }
. /etc/os-release
[ "${VERSION_ID}" = "24.04" ] || echo "Warning: only tested with Ubuntu 24.04 (this is ${VERSION_ID})."
[ -e /dev/kvm ] || { echo "/dev/kvm is missing: create the VM with cpu host and nested KVM." >&2; exit 1; }
SVM="$(grep -cE '(svm|vmx)' /proc/cpuinfo || true)"
# The guest kernel of microsandbox v0.8.5 is built for x86-64-v3; without BMI2/AVX2 every boot hangs (msb doctor does not notice).
for flag in bmi2 avx2; do
  grep -qw "$flag" /proc/cpuinfo || {
    echo "Host CPU lacks '${flag}': microsandbox guests do not boot here. Put the VM on a node with BMI2/AVX2 (cpu host)." >&2
    exit 1
  }
done

cat <<EOF
Plan on $(hostname): /dev/kvm present, svm/vmx cores: ${SVM}, CPU with bmi2/avx2
  1. Docker Engine + buildx from download.docker.com (key ${DOCKER_KEY_FPR})
  2. Node ${NODE_MAJOR} from deb.nodesource.com (key ${NODESOURCE_KEY_FPR}), 'corepack enable'
  3. System user '${MSB_USER}' (home ${MSB_HOME}) in groups kvm and docker (if not present yet)
  4. microsandbox ${MSB_VERSION} for '${MSB_USER}' (install.sh with SHA256 check), then 'msb doctor'
  5. Boot smoke test as '${MSB_USER}' (MSB_SECRET_STORE=file): create sandbox '${SMOKE_NAME}' from '${SMOKE_IMAGE}',
     run 'true' in it, remove sandbox and image again
EOF
[ "$APPLY" = 1 ] || { echo "Plan only. Run with --yes to execute."; exit 0; }

apt-get update
apt-get install -y ca-certificates curl gnupg git jq
install -m 0755 -d /etc/apt/keyrings
curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /tmp/docker.asc
pin_key /tmp/docker.asc "$DOCKER_KEY_FPR" /etc/apt/keyrings/docker.asc --armor
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu ${VERSION_CODENAME} stable" \
  > /etc/apt/sources.list.d/docker.list
apt-get update
apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin
systemctl enable --now docker

curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key -o /tmp/nodesource.asc
pin_key /tmp/nodesource.asc "$NODESOURCE_KEY_FPR" /etc/apt/keyrings/nodesource.gpg
echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_${NODE_MAJOR}.x nodistro main" \
  > /etc/apt/sources.list.d/nodesource.list
apt-get update
apt-get install -y nodejs
corepack enable

if ! id "$MSB_USER" >/dev/null 2>&1; then
  useradd --system --create-home --home-dir "$MSB_HOME" --shell /usr/sbin/nologin "$MSB_USER"
fi
usermod -aG kvm,docker "$MSB_USER"

TMP="$(mktemp -d)"
curl -fsSL -o "$TMP/install.sh" "https://github.com/superradcompany/microsandbox/releases/download/${MSB_VERSION}/install.sh"
echo "${MSB_INSTALL_SHA256}  $TMP/install.sh" | sha256sum -c -
chmod 0755 "$TMP/install.sh"
chmod 0755 "$TMP"
sudo -u "$MSB_USER" -H bash "$TMP/install.sh" --version "$MSB_VERSION"
rm -rf "$TMP"

sudo -u "$MSB_USER" -H bash -lc 'msb --version && msb doctor'

# A real boot instead of 'msb doctor': if the guest does not boot, 'msb run' only ends at the timeout.
msb_as_user() { sudo -u "$MSB_USER" -H env MSB_SECRET_STORE=file "${MSB_HOME}/.microsandbox/bin/msb" "$@"; }
# Leftovers of an earlier run (after a timeout only the client ends, the VM keeps running) would be reused by 'msb run'
# under the same name; so force-stop and remove before and after.
smoke_cleanup() {
  msb_as_user stop --quiet --force -- "$SMOKE_NAME" >/dev/null 2>&1 || true
  msb_as_user remove --quiet -- "$SMOKE_NAME" >/dev/null 2>&1 || true
}
smoke_cleanup
SMOKE_RC=0
sudo -u "$MSB_USER" -H env MSB_SECRET_STORE=file timeout "$SMOKE_TIMEOUT_SECONDS" \
  "${MSB_HOME}/.microsandbox/bin/msb" run --quiet --name "$SMOKE_NAME" "$SMOKE_IMAGE" -- true || SMOKE_RC=$?
smoke_cleanup
msb_as_user image remove --quiet "$SMOKE_IMAGE" >/dev/null 2>&1 || true
[ "$SMOKE_RC" = 0 ] || { echo "Boot smoke test failed (rc ${SMOKE_RC}): the guest does not boot." >&2; exit 1; }
echo "Boot smoke test passed."
echo "Done. Start the services of '${MSB_USER}' via systemd so that the kvm/docker groups take effect."
