"""Turns grade-in-container.sh output (stdin) into summary.json in <out>, shaped like the WebGen summary.

The score is the acceptance-test pass rate: acceptance tests drive the program the way the PRD's usage describes. Unit
tests import the reference implementation's internal names, which the PRD does not fix, so they are reported apart.
"""
import json
import os
import sys
import xml.etree.ElementTree as ET

repo, out = sys.argv[1], sys.argv[2]
sections, current = {}, None
for line in sys.stdin.read().splitlines(keepends=True):
    if line.startswith("@@@ "):
        current = line[4:].strip()
        sections[current] = ""
    elif current:
        sections[current] += line
for name, text in sections.items():
    open(os.path.join(out, name + (".xml" if not name.endswith("log") else ".txt")), "w", encoding="utf-8").write(text)


def cases(kind):
    text = sections.get(kind, "").strip()
    if not text:
        return []
    result = []
    for case in ET.fromstring(text).iter("testcase"):
        failed = case.find("failure") is not None or case.find("error") is not None
        skipped = case.find("skipped") is not None
        verdict = "SKIPPED" if skipped else "NO" if failed else "YES"
        result.append({"case": len(result), "verdict": verdict, "task": "%s::%s" % (case.get("classname"), case.get("name"))})
    return result


def rate(items):
    counted = [c for c in items if c["verdict"] != "SKIPPED"]
    passed = sum(c["verdict"] == "YES" for c in counted)
    return passed, len(counted), round(100 * passed / len(counted), 1) if counted else 0.0


acceptance, unit = cases("acceptance"), cases("unit")
score, total, accuracy = rate(acceptance)
u_score, u_total, u_accuracy = rate(unit)
summary = {"id": repo, "score": score, "total": total, "accuracy": accuracy, "cases": acceptance,
           "unit": {"score": u_score, "total": u_total, "accuracy": u_accuracy, "cases": unit}}
json.dump(summary, open(os.path.join(out, "summary.json"), "w", encoding="utf-8"), ensure_ascii=False, indent=2)
for c in acceptance:
    print("[%7s] %s" % (c["verdict"], c["task"]))
print("acceptance %d/%d = %s%%   unit (reference names, for information) %d/%d = %s%%   -> %s/summary.json"
      % (score, total, accuracy, u_score, u_total, u_accuracy, out))
if not acceptance:
    print("No acceptance results: the tests did not run. See acceptance-log.txt and setup-log.txt.")
    sys.exit(2)
