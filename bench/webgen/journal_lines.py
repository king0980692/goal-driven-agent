"""Turns pi-supervisor journal lines on stdin into readable lines."""
import json
import sys
import time

for line in sys.stdin:
    try:
        e = json.loads(line)
    except ValueError:
        continue
    at = time.strftime("%H:%M:%S", time.localtime(e["at"] / 1000))
    kind = e["type"]
    if kind == "plan_written":
        text = "plan written: " + ", ".join(e["tasks"])
        if e.get("replans"):
            text += "  (replan %d)" % e["replans"]
    elif kind == "dispatched":
        text = "dispatched %s attempt %d -> %s / %s  [%s]" % (e["taskId"], e["number"], e["machine"], e["agent"], e["terminal"])
    elif kind == "settled":
        text = "%s attempt %d: %s" % (e["taskId"], e["number"], e["outcome"].upper())
        if e["outcome"] != "done":
            text += "\n           " + str(e.get("reason", ""))[:1200].replace("\n", "\n           ")
    elif kind == "agent_unusable":
        text = "%s on %s %s" % (e["agent"], e["machine"], e["reason"])
    else:
        rest = {k: v for k, v in e.items() if k not in ("at", "type", "goal")}
        text = kind + " " + json.dumps(rest, ensure_ascii=False)[:300]
    print(at + "  " + text, flush=True)
