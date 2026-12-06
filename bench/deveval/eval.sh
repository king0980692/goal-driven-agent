#!/bin/sh
# Grades one run: the delivered ref plus DevEval's hidden tests run in a temporary uv virtualenv on the grading
# machine. With --reference, grades DevEval's own implementation instead, to check the grader itself.
set -eu
id=${1:?usage: eval.sh <repository> [git ref, default psv/integration | --reference]}
ref=${2:-psv/integration}
here=$(cd "$(dirname "$0")" && pwd)
home=${DEVEVAL_HOME:-$HOME/deveval-bench-eval}
machine=${DEVEVAL_GRADER:-leon}
python=${DEVEVAL_PYTHON:-3.10}   # DevEval's reference environment
out="$home/eval/$id-$(date +%Y%m%d-%H%M%S)"
[ "$ref" = --reference ] && out="$out-reference"
{ read -r lang; read -r src; read -r acceptance; read -r unit; } <<EOF
$(python3 -I "$here/task.py" "$home/DevEval" tests "$id")
EOF
[ "$lang" = python ] || { echo "$id is $lang; only Python repositories are graded so far" >&2; exit 1; }
mkdir -p "$out/tree"
if [ "$ref" = --reference ]; then
  (cd "$src" && tar -c .) | tar -x -C "$out/tree"
else
  git -C "$home/runs/$id" archive "$ref" | tar -x -C "$out/tree"
  # The hidden tests replace anything the Supervisor put at the same paths.
  for dir in "$acceptance" "$unit"; do
    rm -rf "$out/tree/$dir"; mkdir -p "$out/tree/$dir"
    (cd "$src/$dir" && tar -c .) | tar -x -C "$out/tree/$dir"
  done
fi
echo "grading $id on $machine with Python $python ..."
(cd "$out/tree" && tar -c .) |
  hc exec --on "$machine" -i --timeout 600 -- sh -c "$(cat "$here/grade.sh")" grade "$acceptance" "$unit" "$python" |
  python3 -I "$here/score.py" "$id" "$out"
