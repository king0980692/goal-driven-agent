#!/bin/sh
# Evaluates the verified result of one task with WebGen-Bench's own service starter and WebVoyager UI agent.
set -eu
id=${1:?usage: eval.sh <task id> [git ref, default psv/integration]}
ref=${2:-psv/integration}
here=$(cd "$(dirname "$0")" && pwd)
home=${WEBGEN_HOME:-$HOME/webgen-bench-eval}
bench="$home/WebGen-Bench"
out="$home/eval/$id-$(date +%Y%m%d-%H%M%S)"
set -a; . "$here/../../.env"; set +a
mkdir -p "$out/$id"
git -C "$home/runs/$id" archive "$ref" | tar -x -C "$out/$id"
grep -q WEBVOYAGER_BASE_URL "$bench/webvoyager/run.py" || \
  sed -i.orig 's#base_url="http://PI_ADDRESS:PORT/v1"#base_url=os.environ["WEBVOYAGER_BASE_URL"]#' "$bench/webvoyager/run.py"
export PM2_HOME="$home/pm2" PATH="$home/tools/node_modules/.bin:$PATH"
export WEBVOYAGER_BASE_URL="$VISION_BASE" WEBVOYAGER_MODEL="$VISION_MODEL" WEBVOYAGER_KEY="${VISION_API_KEY:-none}"   # a gateway without keys still needs a non-empty header value
# pm2 and the dev-server ports are shared, so evaluations run one at a time.
lock="$home/eval.lock"
until mkdir "$lock" 2>/dev/null; do echo "another evaluation is running; waiting..."; sleep 15; done
trap 'rmdir "$lock"' EXIT INT TERM
cd "$bench"
"$home/venv/bin/python" "$here/eval_one.py" "$id" "$out"

