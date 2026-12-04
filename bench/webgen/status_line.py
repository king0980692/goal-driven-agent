"""Reads `pi-supervisor status` JSON on stdin and prints: <complete|stopped|running> <summary>."""
import json
import sys

d = json.load(sys.stdin)
done = sum(t["status"] == "done" for t in d["tasks"])
state = "complete" if d["complete"] else "stopped" if d.get("stopped") else "running"
print("%s %d/%d tasks done, %d worker(s) running, %d dispatched" % (
    state, done, len(d["tasks"]), len(d["running"]), d["budgets"]["dispatchesUsed"]))
