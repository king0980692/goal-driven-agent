#!/bin/sh
# Grades psv/integration:submission/submission.csv with MLE-bench's own grader against the hidden answers.
set -eu
id=${1:?usage: eval.sh <competition> [git ref, default psv/integration]}
ref=${2:-psv/integration}
here=$(cd "$(dirname "$0")" && pwd)
. "$here/name.sh"
src=${MLEBENCH_SRC:-$HOME/mle-bench-src}
out="$(bench_home)/eval/$id-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$out"
git -C "$(bench_home)/runs/$id" show "$ref:submission/submission.csv" > "$out/submission.csv" ||
  { echo "$ref has no submission/submission.csv" >&2; exit 1; }
(cd "$src" && .venv/bin/mlebench grade-sample "$out/submission.csv" "$id" --data-dir "${MLEBENCH_DATA:-$HOME/mle-bench-data}") \
  > "$out/grade.log" 2>&1 || true
python3 -I - "$out" "$src/mlebench/competitions/$id/leaderboard.csv" <<'PY'
import csv, json, re, sys
out, board = sys.argv[1], sys.argv[2]
text = open(out + "/grade.log").read()
m = re.search(r"\{.*\}", text, re.S)
report = json.loads(m.group(0)) if m else {"error": text[-1500:]}
score = report.get("score")
if score is not None:
    rows = [float(r["score"]) for r in csv.DictReader(open(board)) if r.get("score")]
    lower = report.get("is_lower_better", True)
    better = sum(s < score if lower else s > score for s in rows)
    report["leaderboard_rank"] = f"{better + 1} of {len(rows) + 1}"
json.dump(report, open(out + "/summary.json", "w"), indent=2)
keys = ["score", "leaderboard_rank", "gold_medal", "silver_medal", "bronze_medal", "above_median", "valid_submission", "error"]
print("  ".join(f"{k}={report[k]}" for k in keys if k in report), "->", out + "/summary.json")
PY
