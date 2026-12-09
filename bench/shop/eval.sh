#!/bin/sh
# Runs the full acceptance suite on psv/integration (or another git ref) of a run, with its fixtures (acceptance/,
# openapi.json, data/, PRD.md) restored from bench/shop, and writes eval/<id>-<time>/summary.json: per requirement which
# acceptance criteria pass, every test's outcome, which fixture files the run had changed, whether a developer could
# pick the code up (handover), and for a change request how much of the existing code the change touched.
#   eval.sh <run id> [git ref, default psv/integration]
#   eval.sh --reference [task|followup]   the reference implementation instead, to check the suite itself
# A run made by followup.sh has .shop-fixtures (untracked): the fixture set, then the commit the change request was
# made on.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
. "$here/name.sh"
. "$here/fixtures.sh"
id=${1:?usage: eval.sh <run id> [git ref] | eval.sh --reference [task|followup]}
fixtures="acceptance openapi.json data PRD.md"
set_name=task base=
if [ "$id" = --reference ]; then set_name=${2:-task}; ref=; else
  ref=${2:-psv/integration}
  run="$(bench_home)/runs/$id"
  [ -f "$run/.shop-fixtures" ] && { set_name=$(sed -n 1p "$run/.shop-fixtures"); base=$(sed -n 2p "$run/.shop-fixtures"); }
fi
out="$(bench_home)/eval/$(printf %s "$id" | tr -d -)$([ "$id" = --reference ] && printf -- "-%s" "$set_name")-$(date +%Y%m%d-%H%M%S)"
work="$out/checkout"
mkdir -p "$work"
shop_fixtures "$set_name" "$out/fixtures"

if [ "$id" = --reference ]; then
  cp -R "$out/fixtures/." "$here/reference/." "$work/"
  : > "$out/fixture-changes.txt"
else
  git -C "$run" rev-parse --verify -q "$ref^{commit}" >/dev/null || { echo "$run has no $ref" >&2; exit 1; }
  # A clone, as the developers taking the code over would have it (the project's own tests may use git).
  rmdir "$work" && git clone -q --no-hardlinks --no-checkout "$run" "$work" && git -C "$work" checkout -q --detach "$(git -C "$run" rev-parse "$ref^{commit}")"
  git -C "$work" remote remove origin
  # What the run changed in the files it was told not to touch since it got them; reported, then overridden.
  given=${base:-$(git -C "$run" rev-list --max-parents=0 "$ref" | tail -1)}
  # shellcheck disable=SC2086
  git -C "$run" diff --stat "$given" "$ref" -- $fixtures > "$out/fixture-changes.txt"
  for f in $fixtures; do rm -rf "${work:?}/$f"; cp -R "$out/fixtures/$f" "$work/$f"; done
  # Restored fixtures are committed so the checkout is clean, as a fresh clone would be.
  if [ -n "$(git -C "$work" status --porcelain)" ]; then
    git -C "$work" add -A && git -C "$work" -c user.name=eval -c user.email=eval@localhost commit -q -m "eval: restore the original fixtures"
  fi
  # For a change request: what the change did to the code that existed before it (fixtures excluded).
  if [ -n "$base" ]; then
    # shellcheck disable=SC2046
    git -C "$run" diff --numstat "$base" "$ref" -- . $(for f in $fixtures; do printf " :(exclude)%s" "$f"; done) > "$out/change-numstat.txt"
    git -C "$run" ls-tree -r --name-only "$base" > "$out/base-files.txt"
    # The code as the change request found it, to measure its structure too (the difference is what the change did).
    mkdir -p "$out/base" && git -C "$run" archive "$base" | tar -x -C "$out/base"
  fi
fi

# The files the run committed, for the handover checks (the checkout also holds what setup.sh installs).
if [ "$id" = --reference ]; then (cd "$work" && find . -type f | sed 's|^\./||') > "$out/files.txt"
else git -C "$run" ls-tree -r -l "$ref" | awk '{print $4 "\t" $5}' > "$out/files.txt"; fi

echo "running the acceptance suite in $work (log: $out/run.log)"
status=0
(cd "$work" && node acceptance/run.mjs --report "$out/report.json") > "$out/run.log" 2>&1 || status=$?

# The project's own tests, after setup.sh has run (run.mjs ran it). At most 5 minutes.
# ./test.sh when there is one, otherwise the root package.json's test script.
test_status=missing test_command=
if [ -f "$work/test.sh" ]; then test_command="./test.sh"
elif [ -f "$work/package.json" ] && python3 -I -c 'import json,sys; sys.exit(0 if json.load(open(sys.argv[1])).get("scripts",{}).get("test") else 1)' "$work/package.json"; then test_command="npm test"
# Otherwise a `node --test ...` command the README documents (the first one, without any trailing comment).
elif [ -f "$work/README.md" ]; then test_command=$(sed -nE 's/^[[:space:]]*(node --test[^#`]*).*/\1/p' "$work/README.md" | head -1 | sed -E 's/[[:space:]]+$//'); fi
if [ -n "$test_command" ]; then
  test_status=0
  # shellcheck disable=SC2086
  (cd "$work" && perl -e 'alarm 300; exec @ARGV' $test_command) > "$out/test.log" 2>&1 || test_status=$?
fi

python3 -I - "$out" "$id" "$ref" "$status" "$test_status" "$work" "$test_command" "$set_name" <<'PY'
import json, os, re, sys
out, id, ref, status, test_status, work, test_command, set_name = sys.argv[1], sys.argv[2], sys.argv[3], int(sys.argv[4]), sys.argv[5], sys.argv[6], sys.argv[7], sys.argv[8]
path = os.path.join(out, "report.json")
report = json.load(open(path)) if os.path.exists(path) else None
changes = open(os.path.join(out, "fixture-changes.txt")).read().strip()
summary = {"id": id, "fixtures": set_name, "ref": None if id == "--reference" else ref, "allPassed": status == 0,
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
is_test = lambda p: bool(re.search(r"(^|/)(tests?|__tests__)/|[._-](test|spec)\.[a-z]+$|(^|/)test_[^/]+\.py$", p))
test_files = sorted(p for p in own if is_test(p))
# The README documents the tests when it names the test command, or, for `npm test`, the command the script runs.
test_spellings = [test_command.lstrip("./")] if test_command else []
if test_command == "npm test":
    script = json.load(open(os.path.join(work, "package.json"))).get("scripts", {}).get("test", "").strip()
    if script: test_spellings.append(script)
test_documented = any(s in readme for s in test_spellings)
def separation():
    """Backend and frontend live in their own top-level directories, and no frontend file imports backend code."""
    tops = {p.split("/")[0] for p in own if "/" in p}
    back = sorted(d for d in tops if re.search(r"back|server|api", d, re.I))
    front = sorted(d for d in tops if re.search(r"front|web|client|ui", d, re.I))
    leaks = []
    for d in front:
        for p in own:
            if p.startswith(d + "/") and re.search(r"\.(m?js|ts|jsx|tsx|vue|svelte|py)$", p):
                text = open(os.path.join(work, p), errors="replace").read()
                if any(re.search(r"(import|require)[^\n]*['\"][^'\"]*\b" + re.escape(b) + r"/", text) for b in back):
                    leaks.append(p)
    ok = bool(back) and bool(front) and not leaks
    return {"ok": ok, "detail": f"backend dirs {back or 'none'}, frontend dirs {front or 'none'}, {len(leaks)} frontend files importing backend code", "files": leaks[:20]}

checks = {
    "ownTestsPass": {"ok": test_status == "0", "detail": "no ./test.sh, no npm test script and no node --test command in README.md" if test_status == "missing" else f"{test_command} exited {test_status}", "logTail": test_log[-1500:] if test_status not in ("0", "missing") else None},
    "ownTestFiles": {"ok": len(test_files) > 0, "detail": f"{len(test_files)} test files outside acceptance/", "files": test_files[:40]},
    "readme": {"ok": len(readme) >= 400 and "serve.sh" in readme and test_documented, "detail": f"README.md {len(readme)} chars; mentions serve.sh: {'serve.sh' in readme}, the test command ({' or '.join(test_spellings) or 'none'}): {test_documented}"},
    "gitignore": {"ok": ".gitignore" in files, "detail": ".gitignore present" if ".gitignore" in files else "no .gitignore"},
    "noCommittedJunk": {"ok": not junk and not big, "detail": f"{len(junk)} dependency/build/data files, {len(big)} files over 1 MB", "files": (junk + big)[:40]},
    "separateFrontendBackend": separation(),
}
summary["handover"] = {"passed": sum(c["ok"] for c in checks.values()), "total": len(checks), "checks": checks}
# A change request: how much existing code the change had to touch. Small, focused changes to existing files and new
# files for the new feature are what a maintainable codebase allows.
numstat = os.path.join(out, "change-numstat.txt")
if os.path.exists(numstat):
    before = set(open(os.path.join(out, "base-files.txt")).read().split())
    rows = [line.rstrip("\n").split("\t", 2) for line in open(numstat) if line.strip()]
    rows = [(int(a) if a.isdigit() else 0, int(d) if d.isdigit() else 0, p) for a, d, p in rows]
    existing = [r for r in rows if r[2] in before]
    summary["change"] = {"filesChanged": len(rows), "newFiles": len(rows) - len(existing), "existingFilesChanged": len(existing),
                         "linesAdded": sum(r[0] for r in rows), "linesDeleted": sum(r[1] for r in rows),
                         "existingLinesDeleted": sum(r[1] for r in existing),
                         "existingFiles": sorted(f"{r[2]} +{r[0]} -{r[1]}" for r in existing)}
    # New tests appended to a test file that already existed instead of a file of their own (more than 20 lines).
    summary["change"]["testsAppendedToExisting"] = sorted(f"{r[2]} +{r[0]}" for r in existing if is_test(r[2]) and r[0] > 20)
# Structure, for comparing runs by numbers: helpers that several test files each define for themselves (copy-pasted
# rather than shared), and the largest source file (a feature bolted into an existing file makes it grow).
def block_hashes(text):
    # Top-level functions and classes of at least 4 lines, with their name, comments and whitespace removed, so the
    # same code under another name (request() vs call(), FakeNode vs TestNode) still counts as a copy.
    import hashlib
    blocks, cur = [], []
    for line in text.split("\n"):
        if line and not line[0].isspace() and not line[0] in "})]" and cur: blocks.append(cur); cur = []
        cur.append(line)
    if cur: blocks.append(cur)
    out = set()
    for b in blocks:
        head = b[0]
        if len([l for l in b if l.strip()]) < 4 or not re.match(r"(export\s+)?(async\s+)?(function|class|const|let)\b", head): continue
        if head.startswith(("const", "let", "export const", "export let")) and "=>" not in head and "function" not in head and "class" not in head: continue
        code = "\n".join(b)
        code = re.sub(r"//[^\n]*|/\*.*?\*/", "", code, flags=re.S)
        code = re.sub(r"^(export\s+)?(async\s+)?(function\s*\*?|class|const|let)\s*[A-Za-z_$][\w$]*", r"\3", code)
        out.add(hashlib.sha1(re.sub(r"\s+", "", code).encode()).hexdigest())
    return out
def structure(root):
    copies, sizes, bodies, shared, tests_total = {}, [], {}, {}, set()
    for dirpath, dirs, files in os.walk(root):
        dirs[:] = [d for d in dirs if d not in (".git", "node_modules", "acceptance", "data", "dist", "build")]
        for f in files:
            path = os.path.join(dirpath, f); rel = os.path.relpath(path, root)
            if not re.search(r"\.(m?js|cjs|ts|tsx|jsx|py|html|css)$", f): continue
            text = open(path, encoding="utf-8", errors="replace").read()
            if is_test(rel):
                for h in block_hashes(text): bodies.setdefault(h, set()).add(rel)
                if re.search(r"\.(test|spec)\.[a-z]+$", f):
                    tests_total.add(rel)
                    for spec in re.findall(r"""(?:from|import)\s*\(?\s*['"](\.{1,2}/[^'"]+)['"]""", text):
                        target = os.path.normpath(os.path.join(os.path.dirname(rel), spec))
                        if is_test(target) and not re.search(r"\.(test|spec)\.[a-z]+$", target): shared.setdefault(target, set()).add(rel)
                for name in set(re.findall(r"^(?:export\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(|^(?:export\s+)?(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>|^class\s+([A-Za-z_$][\w$]*)", text, re.M)):
                    copies.setdefault(next(n for n in name if n), []).append(rel)
            else:
                sizes.append((text.count("\n"), rel))
    dup = {n: sorted(fs) for n, fs in copies.items() if len(fs) > 1}
    sizes.sort(reverse=True)
    same = [fs for fs in bodies.values() if len(fs) > 1]
    # A shared test module: a file next to the tests, not a test itself, that test files import (helpers, fakes, fixtures).
    users = set().union(*shared.values()) if shared else set()
    return {"sharedTestModules": {m: len(u) for m, u in sorted(shared.items())}, "testFilesUsingASharedModule": f"{len(users)}/{len(tests_total)}",
            "sameCodeInSeveralTestFiles": len(same), "maxCopiesOfSameCode": max((len(fs) for fs in same), default=0),
            "testHelpersDefinedInSeveralFiles": len(dup), "maxCopiesOfOneHelper": max((len(v) for v in dup.values()), default=0),
            "duplicatedHelpers": {n: v for n, v in sorted(dup.items(), key=lambda kv: -len(kv[1]))[:12]},
            "largestSourceFiles": [f"{p} {n}" for n, p in sizes[:3]]}
summary["structure"] = structure(work)
if os.path.isdir(os.path.join(out, "base")):
    summary["structure"]["atBase"] = {k: v for k, v in structure(os.path.join(out, "base")).items() if k != "duplicatedHelpers"}
json.dump(summary, open(os.path.join(out, "summary.json"), "w"), indent=2, ensure_ascii=False)
print("handover:", "  ".join(f"{'ok' if c['ok'] else 'NO'} {k}" for k, c in checks.items()))
if "change" in summary:
    c = summary["change"]
    print(f"change: {c['filesChanged']} files ({c['newFiles']} new, {c['existingFilesChanged']} existing), +{c['linesAdded']} -{c['linesDeleted']}")
    if c["testsAppendedToExisting"]: print("  tests appended to existing test files:", ", ".join(c["testsAppendedToExisting"]))
st = summary["structure"]
print(f"structure: {st['testHelpersDefinedInSeveralFiles']} test helpers defined in several files (max {st['maxCopiesOfOneHelper']} copies), {st['sameCodeInSeveralTestFiles']} identical code blocks in several test files (max {st['maxCopiesOfSameCode']}); largest source files: {', '.join(st['largestSourceFiles'])}")
print(f"  shared test modules: {st['sharedTestModules'] or 'none'}; test files importing one: {st['testFilesUsingASharedModule']}")
if "atBase" in st: print(f"  before the change: {st['atBase']['testHelpersDefinedInSeveralFiles']} (max {st['atBase']['maxCopiesOfOneHelper']} copies), {st['atBase']['sameCodeInSeveralTestFiles']} identical blocks; largest: {', '.join(st['atBase']['largestSourceFiles'])}")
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
