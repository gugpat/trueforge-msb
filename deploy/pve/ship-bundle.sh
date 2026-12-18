#!/usr/bin/env bash
# Transfers the code to a target host as a git bundle (no remote/push) and checks out the commit there, detached.
# Runs locally in the repo. Pass ssh options (e.g. -i KEY -o IdentitiesOnly=yes) via the SSH_OPTS environment variable.
# Without --yes it only prints the plan.
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: ship-bundle.sh --target USER@HOST --dest DIR [--ref REF] [--yes]

  --target USER@HOST   target host (ssh/scp)
  --dest DIR           checkout directory on the target (created or updated)
  --ref REF            branch/tag/commit (default: current branch)
  --yes                actually execute
Environment: SSH_OPTS  additional ssh/scp options (default: empty)
EOF
}

TARGET="" DEST="" REF="" APPLY=0
while [ $# -gt 0 ]; do
  case "$1" in
    --target) TARGET="$2"; shift 2 ;;
    --dest) DEST="$2"; shift 2 ;;
    --ref) REF="$2"; shift 2 ;;
    --yes) APPLY=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage; exit 2 ;;
  esac
done
[ -n "$TARGET" ] && [ -n "$DEST" ] || { usage; exit 2; }

if [ -z "$REF" ]; then
  REF="$(git symbolic-ref --quiet --short HEAD)" || { echo "Detached HEAD: pass --ref." >&2; exit 2; }
fi
COMMIT="$(git rev-parse --verify "${REF}^{commit}")"
REMOTE_BUNDLE="/tmp/trueforge-msb.bundle"
# SSH_OPTS is deliberately split into words (multiple options)
# shellcheck disable=SC2206
SSH_ARGS=(${SSH_OPTS:-})

cat <<EOF
Plan:
  1. git bundle create (${REF} = ${COMMIT}) locally into a temporary file
  2. scp to ${TARGET}:${REMOTE_BUNDLE}
  3. on ${TARGET}: create ${DEST} with git init (or keep it if present), update it with git fetch from the bundle, check out commit ${COMMIT} detached
EOF
[ "$APPLY" = 1 ] || { echo "Plan only. Run with --yes to execute."; exit 0; }

LOCAL_BUNDLE="$(mktemp -u).bundle"
# Temporary ref so that SHA/HEAD~1 can be bundled too (a bundle needs a named ref)
SHIP_REF="refs/ship/${COMMIT:0:12}"
trap 'rm -f "$LOCAL_BUNDLE"; git update-ref -d "$SHIP_REF" 2>/dev/null || true' EXIT
git update-ref "$SHIP_REF" "$COMMIT"
git bundle create "$LOCAL_BUNDLE" "$SHIP_REF"
scp "${SSH_ARGS[@]}" "$LOCAL_BUNDLE" "${TARGET}:${REMOTE_BUNDLE}"

# On the target: init (first run only) + fetch from the new bundle (no fresh clone), then detached checkout.
ssh "${SSH_ARGS[@]}" "$TARGET" bash -s -- "$DEST" "$REMOTE_BUNDLE" "$COMMIT" <<'REMOTE'
set -euo pipefail
dest="$1"; bundle="$2"; commit="$3"
[ -d "$dest/.git" ] || git init --quiet "$dest"
git -C "$dest" fetch --quiet --force "$bundle" '+refs/ship/*:refs/ship/*'
git -C "$dest" checkout --quiet --detach "$commit"
echo "Checked out in ${dest}: $(git -C "$dest" rev-parse HEAD)"
REMOTE
