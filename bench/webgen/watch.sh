#!/bin/sh
# Follows one run's pi-supervisor journal as readable lines.
run=${1:?usage: watch.sh <run directory>}
log="$run/.pi-supervisor/journal.jsonl"
echo "pi-supervisor log: $log"
until [ -f "$log" ]; do sleep 2; done
tail -n +1 -F "$log" 2>/dev/null | python3 -u -I "$(dirname "$0")/journal_lines.py"
