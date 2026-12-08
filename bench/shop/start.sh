#!/bin/sh
# Hands the shop PRD to pi-supervisor in a fresh repository: PRD.md, openapi.json, the seed data and the acceptance
# tests (everything in task/). The reference implementation is never shown to it.
set -eu
id=${1:?usage: start.sh <run id, e.g. shop-1>}
here=$(cd "$(dirname "$0")" && pwd)
. "$here/name.sh"
run="$(bench_home)/runs/$id"
[ ! -e "$run" ] || { echo "$run already exists; remove it (after pi-supervisor reset) to start over" >&2; exit 1; }
mkdir -p "$run"
cp -R "$here/task/." "$run/"
cd "$run"
git init -q
git add -A
git commit -q -m "PRD, API contract, seed data and acceptance tests"
# $SHOP_GOAL picks another goal file in bench/shop, e.g. goal-minimal.md, which leaves how to verify and hand over
# to the Supervisor.
goal=$(cat "$here/${SHOP_GOAL:-goal.md}")
hc run --bg --no-parent --name "$(hc_name "$id")" --label herdr-native.hidden=1 --cwd "$run" -- env SSH_CONNECTION=1 pi-supervisor "$goal"
echo "started in $run; watch with: hc attach $(hc_name "$id")   or: (cd $run && pi-supervisor status)"
