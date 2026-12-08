#!/bin/sh
# Hands a change request (followup/: requirement R-12, product reviews) to pi-supervisor on top of what an earlier run
# built: a new run whose repository is the earlier run's psv/integration, history included, with the change request
# committed on top. Shows whether the code can be kept developing, and whether the Supervisor extends a working
# codebase instead of rebuilding it. Then: herdr.sh <new id> to watch it, eval.sh <new id> to evaluate it.
#   followup.sh <earlier run id> <new run id>      e.g. followup.sh shop-1 shop-1r
set -eu
from=${1:?usage: followup.sh <earlier run id> <new run id>}
id=${2:?usage: followup.sh <earlier run id> <new run id>}
here=$(cd "$(dirname "$0")" && pwd)
. "$here/name.sh"
. "$here/fixtures.sh"
source_run="$(bench_home)/runs/$from"
run="$(bench_home)/runs/$id"
git -C "$source_run" rev-parse --verify -q psv/integration >/dev/null || { echo "$source_run has no psv/integration" >&2; exit 1; }
[ ! -e "$run" ] || { echo "$run already exists; remove it (after pi-supervisor reset) to start over" >&2; exit 1; }
git clone -q --no-hardlinks -b psv/integration "$source_run" "$run"
cd "$run"
git checkout -q -b main
git branch -q -D psv/integration
git remote remove origin
fx=$(mktemp -d)
shop_fixtures followup "$fx"
rm -rf acceptance && cp -R "$fx/acceptance" acceptance && cp "$fx/PRD.md" "$fx/openapi.json" .
rm -rf "$fx"
git add -A
git commit -q -m "Change request R-12: product reviews (PRD §6, openapi.json 1.1.0, acceptance tests)"
printf 'followup\n%s\n' "$(git rev-parse HEAD)" > .shop-fixtures
echo .shop-fixtures >> .git/info/exclude
goal=$(cat "$here/${SHOP_GOAL:-goal-followup.md}")
hc run --bg --no-parent --name "$(hc_name "$id")" --label herdr-native.hidden=1 --cwd "$run" -- env SSH_CONNECTION=1 pi-supervisor "$goal"
echo "started in $run on top of $from; watch with: $here/herdr.sh $id"
