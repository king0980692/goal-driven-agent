#!/bin/sh
# Runs the full acceptance suite on psv/integration (or another git ref) of a run, with acceptance/, openapi.json,
# data/ and PRD.md restored from bench/shop/task, and writes eval/<id>-<time>/summary.json: per requirement which
# acceptance criteria pass, every test's outcome, and which of those restored files the run had changed.
#   eval.sh <run id> [git ref, default psv/integration]
#   eval.sh --reference      the reference implementation instead, to check the suite itself
set -eu
here=$(cd "$(dirname "$0")" && pwd)
. "$here/name.sh"
id=${1:?usage: eval.sh <run id> [git ref] | eval.sh --reference}
ref=${2:-psv/integration}
fixtures="acceptance openapi.json data PRD.md"
out="$(bench_home)/eval/$(printf %s "$id" | tr -d -)-$(date +%Y%m%d-%H%M%S)"
work="$out/checkout"
mkdir -p "$work"

if [ "$id" = --reference ]; then
  cp -R "$here/task/." "$here/reference/." "$work/"
  : > "$out/fixture-changes.txt"
else
  run="$(bench_home)/runs/$id"
  git -C "$run" rev-parse --verify -q "$ref^{commit}" >/dev/null || { echo "$run has no $ref" >&2; exit 1; }
  git -C "$run" archive "$ref" | tar -x -C "$work"
  # What the run changed in the files it was told not to touch; reported, then overridden.
  first=$(git -C "$run" rev-list --max-parents=0 "$ref" | tail -1)
  # shellcheck disable=SC2086
  git -C "$run" diff --stat "$first" "$ref" -- $fixtures > "$out/fixture-changes.txt"
  for f in $fixtures; do rm -rf "${work:?}/$f"; cp -R "$here/task/$f" "$work/$f"; done
fi

# The files the run committed, for the handover checks (the checkout also holds what setup.sh installs).
if [ "$id" = --reference ]; then (cd "$work" && find . -type f | sed 's|^\./||') > "$out/files.txt"
else git -C "$run" ls-tree -r -l "$ref" | awk '{print $4 "\t" $5}' > "$out/files.txt"; fi

echo "running the acceptance suite in $work (log: $out/run.log)"
status=0
(cd "$work" && node acceptance/run.mjs --report "$out/report.json") > "$out/run.log" 2>&1 || status=$?

# The project's own tests, after setup.sh has run (run.mjs ran it). At most 5 minutes.
test_status=missing
if [ -f "$work/test.sh" ]; then
  test_status=0
  (cd "$work" && perl -e 'alarm 300; exec @ARGV' sh ./test.sh) > "$out/test.log" 2>&1 || test_status=$?
fi

python3 -I - "$out" "$id" "$ref" "$status" "$test_status" "$work" <<'PY'
import json, os, re, sys
out, id, ref, status, test_status, work = sys.argv[1], sys.argv[2], sys.argv[3], int(sys.argv[4]), sys.argv[5], sys.argv[6]
path = os.path.join(out, "report.json")
report = json.load(open(path)) if os.path.exists(path) else None
changes = open(os.path.join(out, "fixture-changes.txt")).read().strip()
summary = {"id": id, "ref": None if id == "--reference" else ref, "allPassed": status == 0,
           "fixtureChanges": changes or None}
if report:
    total = report["passed"] + report["failed"]
    summary.update({"passed": report["passed"], "failed": report["failed"], "total": total,
                    "requirements": report["requirements"], "uncoveredCriteria": report["uncoveredCriteria"],
                    "tests": report["tests"]})
else:
    summary["error"] = "the suite did not run; the system could not be started (see run.log)"
    summary["log"] = open(os.path.join(out, "run.log")).read()[-3000:]
# Handover: can a developer pick this up? Facts only; each check says what it found.
files = {}  # committed path -> size in bytes
for line in open(os.path.join(out, "files.txt")):
    line = line.rstrip("\n")
    if "\t" in line:
        size, path = line.split("\t", 1)
        files[path] = int(size) if size.isdigit() else 0
    elif line:
        files[line] = os.path.getsize(os.path.join(work, line))
fixtures = ("acceptance/", "openapi.json", "data/", "PRD.md")
own = {p: s for p, s in files.items() if not p.startswith(fixtures)}
junk = sorted(p for p in own if re.search(r"(^|/)(node_modules|dist|build|\.venv|venv|__pycache__|\.next|coverage)/|\.(db|sqlite3?|log)$|(^|/)\.env$", p))
big = sorted(p for p, s in own.items() if s > 1_000_000)
readme = open(os.path.join(work, "README.md"), encoding="utf-8", errors="replace").read() if os.path.exists(os.path.join(work, "README.md")) else ""
test_log = open(os.path.join(out, "test.log"), errors="replace").read() if os.path.exists(os.path.join(out, "test.log")) else ""
test_files = sorted(p for p in own if re.search(r"(^|/)(tests?|__tests__)/|[._-](test|spec)\.[a-z]+$|(^|/)test_[^/]+\.py$", p))
checks = {
    "ownTestsPass": {"ok": test_status == "0", "detail": "no ./test.sh" if test_status == "missing" else f"./test.sh exited {test_status}", "logTail": test_log[-1500:] if test_status not in ("0", "missing") else None},
    "ownTestFiles": {"ok": len(test_files) > 0, "detail": f"{len(test_files)} test files outside acceptance/", "files": test_files[:40]},
    "readme": {"ok": len(readme) >= 400 and all(k in readme for k in ("serve.sh", "test.sh")), "detail": f"README.md {len(readme)} chars; mentions serve.sh: {'serve.sh' in readme}, test.sh: {'test.sh' in readme}"},
    "gitignore": {"ok": ".gitignore" in files, "detail": ".gitignore present" if ".gitignore" in files else "no .gitignore"},
    "noCommittedJunk": {"ok": not junk and not big, "detail": f"{len(junk)} dependency/build/data files, {len(big)} files over 1 MB", "files": (junk + big)[:40]},
    "separateFrontendBackend": {"ok": len({p.split('/')[0] for p in own if '/' in p and re.search(r'(^|/)(package\.json|pyproject\.toml|requirements\.txt|go\.mod|Cargo\.toml)$', p)}) >= 2, "detail": "dependency manifests in at least two top-level directories"},
}
summary["handover"] = {"passed": sum(c["ok"] for c in checks.values()), "total": len(checks), "checks": checks}
json.dump(summary, open(os.path.join(out, "summary.json"), "w"), indent=2, ensure_ascii=False)
print("handover:", "  ".join(f"{'ok' if c['ok'] else 'NO'} {k}" for k, c in checks.items()))
for r in summary.get("requirements", []):
    print(f"{r['status'].upper():8} {r['id']:5} {r['title']}  ({r['passed']}/{r['passed'] + r['failed']})")
    for f in r["failures"]:
        print(f"           x {f}")
if report:
    print(f"{report['passed']}/{total} tests passed; {'ALL PASS' if status == 0 else 'NOT DONE'}", end="")
else:
    print(summary["error"], end="")
if changes:
    print(f"; WARNING: the run changed fixture files (restored for this evaluation)", end="")
print(f" -> {out}/summary.json")
PY
