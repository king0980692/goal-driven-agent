#!/bin/sh
# Hands one DevEval repository's PRD to pi-supervisor in a fresh repository. Reference design documents, source and
# tests are never shown to it; only the data and build files DevEval provides to the implementer.
set -eu
id=${1:?usage: start.sh <repository, e.g. lice>}
here=$(cd "$(dirname "$0")" && pwd)
. "$here/name.sh"
name=$(hc_name "$id")
home=${DEVEVAL_HOME:-$HOME/deveval-bench-eval}
[ -d "$home/DevEval" ] || git clone -q --depth 1 https://github.com/open-compass/DevEval.git "$home/DevEval"
run="$home/runs/$id"
[ ! -e "$run" ] || { echo "$run already exists; remove it (after pi-supervisor reset) to start over" >&2; exit 1; }
mkdir -p "$run"
goal=$(python3 -I "$here/task.py" "$home/DevEval" prepare "$id" "$run")
cd "$run"
git init -q
git add -A
git commit -q --allow-empty -m "files provided by the DevEval task"
hc run --bg --no-parent --name "$name" --label herdr-native.hidden=1 --cwd "$run" -- pi-supervisor "$goal"
echo "started in $run; watch with: hc attach $name   or: (cd $run && pi-supervisor status)"
