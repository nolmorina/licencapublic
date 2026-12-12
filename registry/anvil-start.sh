#!/bin/sh
# Starts anvil with a guarded state file (2026-11-28).
#
# anvil keeps the whole local chain in ONE JSON file (/state/anvil.json) and rewrites it in place.
# When Docker is killed while it writes, the file is left empty or cut short and anvil then refuses
# to start, for ever: the chain is lost while the Registry stores still hold its records (seen on
# 2026-11-28). And without --state-interval anvil writes the file only when it exits, so a hard
# stop loses everything since the last start.
#
# So: anvil is told to write the state every STATE_INTERVAL seconds, and this script keeps a second
# copy of the last state file that was COMPLETE (/state/anvil.good.json, replaced by rename, so it
# is never half-written):
#   - at start, a complete state file is copied; a damaged one is replaced by the copy (loudly);
#   - a damaged file with no copy stops the start with a message (the container restarts and
#     repeats it): the recovery is then the wipe in the README, "Wiping";
#   - while anvil runs, the copy is refreshed every COPY_EVERY seconds.
# After a restore, the chain is at most about STATE_INTERVAL + COPY_EVERY seconds older than the
# Registry stores: a record written in that gap has no contract any more (README, "Wiping").
set -eu

STATE=/state/anvil.json
GOOD=/state/anvil.good.json
STATE_INTERVAL=10
COPY_EVERY=15

# Complete = not empty, starts with "{" and ends with "}" (anvil writes one JSON object; a file cut
# short while being rewritten lacks the closing brace).
complete() {
  [ -s "$1" ] || return 1
  [ "$(head -c 1 "$1")" = "{" ] || return 1
  [ "$(tail -c 64 "$1" | tr -d ' \t\r\n' | tail -c 1)" = "}" ] || return 1
}

# Copy $1 to the good copy, only if what was copied is complete (the file may change while read).
keep() {
  cp "$1" "$GOOD.tmp" && complete "$GOOD.tmp" && mv "$GOOD.tmp" "$GOOD"
}

if [ -e "$STATE" ]; then
  if complete "$STATE"; then
    keep "$STATE" || echo "[anvil-start] WARNING: could not copy the state file"
  elif complete "$GOOD"; then
    echo "[anvil-start] WARNING: $STATE is empty or cut short; restoring the last complete copy."
    echo "[anvil-start] Records written to a Registry in the last seconds before the stop may have no contract now."
    mv "$STATE" "$STATE.damaged" 2>/dev/null || true
    cp "$GOOD" "$STATE.tmp" && mv "$STATE.tmp" "$STATE"
  else
    echo "[anvil-start] ERROR: $STATE is empty or cut short and there is no complete copy." >&2
    echo "[anvil-start] The local chain cannot be recovered. Wipe the chain AND both Registry stores (README, \"Wiping\")." >&2
    sleep 5
    exit 1
  fi
fi

# Refresh the copy while anvil runs. Ends with the container.
(
  while sleep "$COPY_EVERY"; do
    if [ -e "$STATE" ] && ! cmp -s "$STATE" "$GOOD" 2>/dev/null; then
      keep "$STATE" || rm -f "$GOOD.tmp"
    fi
  done
) &

exec anvil "$@" --state "$STATE" --state-interval "$STATE_INTERVAL"
