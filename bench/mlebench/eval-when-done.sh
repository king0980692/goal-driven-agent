#!/bin/sh
# Waits until pi-supervisor reports the goal complete (or stopped), then grades the submission.
id=${1:?usage: eval-when-done.sh <competition>}
here=$(cd "$(dirname "$0")" && pwd)
. "$here/name.sh"
run="$(bench_home)/runs/$id"
echo "waiting for pi-supervisor to finish $id ..."
while :; do
  state=$(cd "$run" 2>/dev/null && pi-supervisor status 2>/dev/null | python3 -I "$here/../webgen/status_line.py" 2>/dev/null)
  printf '\r%s  %s        ' "$(date +%H:%M:%S)" "${state:-not started}"
  case "$state" in complete*) echo; break ;; stopped*) echo; echo "stopped before completing; grading what was verified."; break ;; esac
  sleep 20
done
exec "$here/eval.sh" "$id"
