#!/bin/sh
# Hands the shop PRD to pi-supervisor in a fresh repository: PRD.md, openapi.json, the seed data and the acceptance
# tests (everything in task/). The reference implementation is never shown to it.
# $SHOP_FIXTURES picks the fixture set (fixtures.sh): task (default), or durable for the first release plus R-13
# durable data.
set -eu
id=${1:?usage: start.sh <run id, e.g. shop-1>}
here=$(cd "$(dirname "$0")" && pwd)
. "$here/name.sh"
. "$here/fixtures.sh"
set_name=${SHOP_FIXTURES:-task}
run="$(bench_home)/runs/$id"
[ ! -e "$run" ] || { echo "$run already exists; remove it (after pi-supervisor reset) to start over" >&2; exit 1; }
mkdir -p "$run"
shop_fixtures "$set_name" "$run"
cd "$run"
git init -q
git add -A
git commit -q -m "PRD, API contract, seed data and acceptance tests"
# eval.sh restores this fixture set (first line); the second line is empty: the run starts from nothing.
if [ "$set_name" != task ]; then printf '%s\n\n' "$set_name" > .shop-fixtures; echo .shop-fixtures >> .git/info/exclude; fi
# $SHOP_GOAL picks another goal file in bench/shop, e.g. goal-minimal.md, which leaves how to verify and hand over
# to the Supervisor.
goal=$(cat "$here/${SHOP_GOAL:-goal.md}")
hc run --bg --no-parent --name "$(hc_name "$id")" --label herdr-native.hidden=1 --cwd "$run" -- env SSH_CONNECTION=1 pi-supervisor "$goal"
echo "started in $run; watch with: hc attach $(hc_name "$id")   or: (cd $run && pi-supervisor status)"
