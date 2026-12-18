#!/usr/bin/env bash
# Sets up Docker, Node 22, the BoxLite CLI and unbound in the BoxLite host VM (Ubuntu 24.04), with boxlite-gateway as
# the service user. Run as root in the VM. Without --yes it only checks and prints the plan.
# AppArmor profile, DNS filter and boot smoke test follow in install-boxlite-gateway.sh: the profile and the smoke test
# need the SDK from the checkout and the service's BoxLite home.
set -euo pipefail

# The only pin; the SDK is pinned in packages/msb-gateway/package.json, and install-boxlite-gateway.sh checks that both match.
BOXLITE_VERSION="0.16.4"
RELEASE_TAG="v${BOXLITE_VERSION}"
RELEASE_URL="https://github.com/boxlite-ai/boxlite/releases/download/${RELEASE_TAG}"
# SHA256 digests from the v0.16.4 release page (verified 2026-12-14). They share their root of trust with the assets;
# the script also compares them against the release's SHA256SUMS.
INSTALL_SH_SHA256="0981930f083662281815992db4c11e0251816e7889eb8d628a8f651f593be032"
CLI_TARBALL="boxlite-cli-${RELEASE_TAG}-x86_64-unknown-linux-gnu.tar.gz"
CLI_SHA256="b2b4c9a7da11f45cccd280d5087ae4a96483557b23dfd62d8762a07e292cafef"
DOCKER_KEY_FPR="9DC858229FC7DD38854AE2D88D81803C0EBFCD88"
NODESOURCE_KEY_FPR="6F71F525282841EEDAF851B42F59B5F99B1BE0B4"
NODE_MAJOR="22"
BOXLITE_USER="${BOXLITE_USER:-boxlite-gateway}"
BOXLITE_USER_HOME="${BOXLITE_USER_HOME:-/var/lib/boxlite-gateway-home}"
APPLY=0
[ "${1:-}" = "--yes" ] && APPLY=1

# Takes only the key with the pinned fingerprint from a downloaded key file into the apt keyring.
# Usage: pin_key FILE FINGERPRINT TARGET [--armor]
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
[ "$(uname -m)" = "x86_64" ] || { echo "Only x86_64 is supported (this is $(uname -m))." >&2; exit 1; }
[ -e /dev/kvm ] || { echo "/dev/kvm is missing: create the VM with cpu host and nested KVM." >&2; exit 1; }
SVM="$(grep -cE '(svm|vmx)' /proc/cpuinfo || true)"
[ "$SVM" -gt 0 ] || { echo "Neither svm nor vmx in /proc/cpuinfo: no virtualization visible." >&2; exit 1; }
# x86-64-v3 (BMI2/AVX2) as with microsandbox; untested for BoxLite, the preflight deliberately stays strict.
for flag in bmi2 avx2; do
  grep -qw "$flag" /proc/cpuinfo || { echo "Host CPU lacks '${flag}'." >&2; exit 1; }
done

cat <<EOF
Plan on $(hostname): /dev/kvm present, svm/vmx cores: ${SVM}, CPU with bmi2/avx2
  1. Docker Engine + buildx from download.docker.com (key ${DOCKER_KEY_FPR})
  2. Node ${NODE_MAJOR} from deb.nodesource.com (key ${NODESOURCE_KEY_FPR}), 'corepack enable'
  3. System user '${BOXLITE_USER}' (home ${BOXLITE_USER_HOME}, 0700, no login) in the groups kvm and docker
  4. BoxLite ${RELEASE_TAG}: CLI tarball ${CLI_TARBALL} (SHA256 ${CLI_SHA256}) via install.sh (SHA256 ${INSTALL_SH_SHA256})
     into /usr/local/bin; both also checked against ${RELEASE_URL}/SHA256SUMS
  5. apt: unbound, dnsutils, apparmor (install-boxlite-gateway.sh sets up the filter and the profile)
EOF
[ "$APPLY" = 1 ] || { echo "Plan only. Run with --yes to execute."; exit 0; }

apt-get update
apt-get install -y ca-certificates curl gnupg git jq unbound dnsutils apparmor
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

if ! id "$BOXLITE_USER" >/dev/null 2>&1; then
  useradd --system --create-home --home-dir "$BOXLITE_USER_HOME" --shell /usr/sbin/nologin "$BOXLITE_USER"
fi
usermod -aG kvm,docker "$BOXLITE_USER"
# BoxLite stores secrets in plaintext under its home.
chmod 0700 "$BOXLITE_USER_HOME"

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
curl -fsSL -o "$TMP/SHA256SUMS" "${RELEASE_URL}/SHA256SUMS"
curl -fsSL -o "$TMP/install.sh" "${RELEASE_URL}/install.sh"
echo "${INSTALL_SH_SHA256}  $TMP/install.sh" | sha256sum -c -
curl -fsSL -o "$TMP/${CLI_TARBALL}" "${RELEASE_URL}/${CLI_TARBALL}"
echo "${CLI_SHA256}  $TMP/${CLI_TARBALL}" | sha256sum -c -
# Cross-check with the release checksum file: the script aborts on a mismatch.
grep -F "${CLI_SHA256}" "$TMP/SHA256SUMS" | grep -qF "${CLI_TARBALL}" \
  || { echo "The release SHA256SUMS does not list ${CLI_TARBALL} with the expected digest." >&2; exit 1; }
grep -F "${INSTALL_SH_SHA256}" "$TMP/SHA256SUMS" | grep -qF "install.sh" \
  || { echo "The release SHA256SUMS does not list install.sh with the expected digest." >&2; exit 1; }
BOXLITE_VERSION="$RELEASE_TAG" BOXLITE_INSTALL_DIR=/usr/local/bin BOXLITE_EXPECTED_SHA256="$CLI_SHA256" \
  sh "$TMP/install.sh"
boxlite --version

echo "Done. Continue with install-boxlite-gateway.sh (AppArmor profile, DNS filter, boot smoke test, service)."
