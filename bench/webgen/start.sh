#!/bin/sh
# Hands one WebGen-Bench instruction to pi-supervisor in a fresh repository. The UI test cases are never shown to it.
set -eu
id=${1:?usage: start.sh <task id, e.g. 000010>}
home=${WEBGEN_HOME:-$HOME/webgen-bench-eval}
run="$home/runs/$id"
[ ! -e "$run" ] || { echo "$run already exists; remove it (after pi-supervisor reset) to start over" >&2; exit 1; }
mkdir -p "$run"
goal=$(python3 -I - "$home/WebGen-Bench/data/test.jsonl" "$id" <<'PY'
import json, sys
row = next(r for r in map(json.loads, open(sys.argv[1], encoding="utf-8")) if r["id"] == sys.argv[2])
print(row["instruction"].strip())
print()
print("Delivery requirements: the repository root must be a Node.js project. After `npm install`, the command "
      "`npm run dev` must start the website and print its address in the form http://localhost:<port> to standard output. "
      "The site must work without accounts on external services, API keys or network access beyond npm packages.")
PY
)
cd "$run"
hc run --bg --no-parent --name "webgen-$id" --cwd "$run" -- pi-supervisor "$goal"
echo "started in $run; watch with: hc attach webgen-$id   or: (cd $run && pi-supervisor status)"
