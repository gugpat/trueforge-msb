#!/usr/bin/env bash
# Stops all gateway-owned sandboxes (label owner=msb-gateway) in parallel: first gracefully with a grace period, then hard.
# Called by msb-sandboxes-shutdown.service on host shutdown so that guests flush their write caches.
# Environment: MSB_HOME (required), MSB_STOP_GRACE_SECONDS (default 20, same as the adapter's stop grace period).
set -uo pipefail

MSB="${MSB_HOME:?MSB_HOME is not set}/bin/msb"
GRACE="${MSB_STOP_GRACE_SECONDS:-20}"

# Errors here are loud (exit 1, journal), because otherwise the host kills all VMs without guest sync.
if ! listing="$("$MSB" ls --label owner=msb-gateway --format json)"; then
  echo "msb ls failed; no sandbox stopped, the host will kill the VMs hard." >&2
  exit 1
fi
if ! running="$(jq -r 'if type == "array" then .[] | select(.status != "Stopped") | .name else error("no list") end' <<<"$listing")"; then
  echo "Cannot parse msb ls output (jq); no sandbox stopped, the host will kill the VMs hard." >&2
  exit 1
fi
mapfile -t names < <(printf '%s' "$running" | sed '/^$/d')
echo "Stopping ${#names[@]} sandbox(es) (grace period ${GRACE} s)."

stop_one() {
  # --timeout gives up without killing; only then stop hard (unsaved guest data is lost).
  if "$MSB" stop --quiet --timeout "$GRACE" -- "$1"; then
    echo "stopped: $1"
  elif "$MSB" stop --quiet --force -- "$1"; then
    echo "killed after ${GRACE} s: $1"
  else
    echo "stop failed: $1" >&2
    return 1
  fi
}

pids=()
for name in "${names[@]}"; do
  stop_one "$name" &
  pids+=("$!")
done
failed=0
for pid in "${pids[@]}"; do
  wait "$pid" || failed=1
done
exit "$failed"
