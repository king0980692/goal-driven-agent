#!/bin/sh
# Waits until pi-supervisor reports the goal complete (or stopped), then runs the benchmark's evaluation.
id=${1:?usage: eval-when-done.sh <task id>}
here=$(cd "$(dirname "$0")" && pwd)
run="${WEBGEN_HOME:-$HOME/webgen-bench-eval}/runs/$id"
echo "waiting for pi-supervisor to finish $id ..."
while :; do
  state=$(cd "$run" 2>/dev/null && pi-supervisor status 2>/dev/null | python3 -I "$here/status_line.py" 2>/dev/null)
  printf '\r%s  %s        ' "$(date +%H:%M:%S)" "${state:-not started}"
  case "$state" in
    complete*) echo; break ;;
    stopped*) echo; echo "pi-supervisor stopped before completing; evaluating what was verified so far."; break ;;
  esac
  sleep 20
done
exec "$here/eval.sh" "$id"
