#!/bin/sh
# Starts DevEval runs a few at a time ($DEVEVAL_JOBS, default 3), each with herdr.sh, and starts the next when one
# completes or stops. Every supervisor counts only its own workers, so running all at once would crowd the machines.
set -u
[ $# -gt 0 ] || { echo "usage: queue.sh <repository> [more...]" >&2; exit 2; }
here=$(cd "$(dirname "$0")" && pwd)
home=${DEVEVAL_HOME:-$HOME/deveval-bench-eval}
jobs=${DEVEVAL_JOBS:-3}

. "$here/name.sh"

# Counts the started runs whose supervisor is still live and that are neither complete nor stopped.
active() {
  n=0
  for id in "$@"; do
    hc get "$(hc_name "$id")" 2>/dev/null | grep -q '"state":"live"' || continue
    state=$(cd "$home/runs/$id" 2>/dev/null && pi-supervisor status 2>/dev/null | python3 -I "$here/../webgen/status_line.py" 2>/dev/null)
    case "$state" in complete*|stopped*) ;; *) n=$((n + 1)) ;; esac
  done
  echo "$n"
}

started=
for id in "$@"; do
  while [ "$(active $started)" -ge "$jobs" ]; do sleep 60; done
  echo "$(date +%H:%M) starting $id"
  if "$here/herdr.sh" "$id"; then started="$started $id"; else echo "$(date +%H:%M) $id did not start"; fi
  sleep 60
done
while [ "$(active $started)" -gt 0 ]; do sleep 60; done
echo "$(date +%H:%M) all started runs have finished"
