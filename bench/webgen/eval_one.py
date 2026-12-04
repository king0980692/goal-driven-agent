"""Runs WebGen-Bench's UI-agent evaluation for a single task.

Uses the benchmark's own start_services, prompt template and WebVoyager run.py unchanged in behaviour;
only the batching over all 101 apps is replaced. Run with the benchmark repository as the working directory.
"""
import json
import os
import subprocess
import sys

sys.path.insert(0, "src/ui_test_webgen")
import start_service  # noqa: E402
from ui_eval_with_answer import create_tasks_test  # noqa: E402

task_id, out = sys.argv[1], sys.argv[2]
start_service.PM2_LOG_DIR = os.path.join(os.environ["PM2_HOME"], "logs")
os.makedirs(start_service.PM2_LOG_DIR, exist_ok=True)

commands = {task_id: {"shell_actions": [], "last_start_action": ""}}
verdicts = []
try:
    ports = start_service.start_services(out, commands) or {}
    print("ports:", ports)
    if task_id in ports:
        tasks_file = os.path.join(out, "tasks_test_with_answer.jsonl")
        create_tasks_test("data/test.jsonl", ports, tasks_file)
        subprocess.run([
            sys.executable, "-u", "webvoyager/run.py", "--test_file", tasks_file,
            "--api_key", os.environ["WEBVOYAGER_KEY"], "--api_model", os.environ["WEBVOYAGER_MODEL"],
            "--headless", "--max_iter", "15", "--max_attached_imgs", "3", "--temperature", "1", "--fix_box_color",
            "--seed", "42", "--output_dir", os.path.join(out, "results"), "--download_dir", os.path.join(out, "downloads"),
            "--num_workers", "4",
        ], check=True)
finally:
    subprocess.run("pm2 delete all", shell=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    subprocess.run("pm2 kill", shell=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

row = next(r for r in map(json.loads, open("data/test.jsonl", encoding="utf-8")) if r["id"] == task_id)
score = 0.0
for index, case in enumerate(row["ui_instruct"]):
    path = os.path.join(out, "results", f"task{task_id}_{index}", "interact_messages.json")
    verdict, steps = "START_FAILED", 0
    if os.path.isfile(path):
        messages = json.load(open(path, encoding="utf-8"))
        replies = [m["content"] for m in messages if m["role"] == "assistant"]
        steps = len(replies)
        if not replies:
            # The judge never answered (model endpoint unreachable): that says nothing about the website.
            verdicts.append({"case": index, "verdict": "JUDGE_FAILED", "steps": 0, "task": case["task"], "expected": case["expected_result"]})
            continue
        text = replies[-1] if replies else ""
        # Same rule as the benchmark's compute_acc.py.
        verdict = "YES" if "YES" in text else "PARTIAL" if "PARTIAL" in text else "NO"
    score += {"YES": 1, "PARTIAL": 0.5}.get(verdict, 0)
    verdicts.append({"case": index, "verdict": verdict, "steps": steps, "task": case["task"], "expected": case["expected_result"]})

summary = {"id": task_id, "model": os.environ["WEBVOYAGER_MODEL"], "score": score, "total": len(verdicts),
           "accuracy": round(100 * score / len(verdicts), 1), "cases": verdicts}
json.dump(summary, open(os.path.join(out, "summary.json"), "w", encoding="utf-8"), ensure_ascii=False, indent=2)
for v in verdicts:
    print(f"[{v['verdict']:>12}] ({v['steps']} steps) {v['task']}")
print(f"score {score}/{len(verdicts)} = {summary['accuracy']}%   -> {out}/summary.json")
if any(v["verdict"] == "JUDGE_FAILED" for v in verdicts):
    print("The judge model did not answer for some cases; this score is not a result. See results/*/agent.log.")
    sys.exit(2)
