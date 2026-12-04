"""Lists WebGen-Bench tasks, or prints one task with its UI test cases.

  show.py                 every task: id, type, number of test cases, first words of the instruction
  show.py 000010          the full instruction and test cases of one task
  show.py game            tasks whose type or instruction contains the word
"""
import json
import os
import sys

home = os.environ.get("WEBGEN_HOME", os.path.expanduser("~/webgen-bench-eval"))
rows = [json.loads(line) for line in open(os.path.join(home, "WebGen-Bench/data/test.jsonl"), encoding="utf-8")]
query = sys.argv[1] if len(sys.argv) > 1 else ""
one = next((r for r in rows if r["id"] == query), None)
if one:
    print(f"{one['id']}  {one['application_type']}  ({one['Category']['primary_category']})\n")
    print(one["instruction"], "\n")
    for index, case in enumerate(one["ui_instruct"]):
        print(f"[{index}] {case['task_category']['primary_category']}")
        print(f"    task:     {case['task']}")
        print(f"    expected: {case['expected_result']}\n")
else:
    for r in rows:
        if query.lower() in (r["application_type"] + " " + r["instruction"]).lower():
            print(f"{r['id']}  {len(r['ui_instruct']):>2} cases  {r['application_type'][:30]:<30}  {r['instruction'][:90]}")
