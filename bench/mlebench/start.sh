#!/bin/sh
# Hands one prepared MLE-bench competition to pi-supervisor in a fresh repository: the public data under data/ and
# MLE-bench's agent instructions adapted to this setup. The private answers never leave $MLEBENCH_DATA.
set -eu
id=${1:?usage: start.sh <competition, e.g. spooky-author-identification>}
here=$(cd "$(dirname "$0")" && pwd)
. "$here/name.sh"
data=${MLEBENCH_DATA:-$HOME/mle-bench-data}/$id/prepared/public
[ -f "$data/description.md" ] || { echo "$data is not prepared; run: mlebench prepare -c $id --data-dir ${MLEBENCH_DATA:-$HOME/mle-bench-data}" >&2; exit 1; }
run="$(bench_home)/runs/$id"
[ ! -e "$run" ] || { echo "$run already exists; remove it (after pi-supervisor reset) to start over" >&2; exit 1; }
mkdir -p "$run/data"
cp -R "$data/." "$run/data/"
cd "$run"
git init -q
git add -A
git commit -q -m "competition data provided by MLE-bench"
goal=$(cat "$here/goal.md")
hc run --bg --no-parent --name "$(hc_name "$id")" --label herdr-native.hidden=1 --cwd "$run" -- env SSH_CONNECTION=1 pi-supervisor "$goal"
