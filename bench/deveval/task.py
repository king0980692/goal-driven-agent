"""Reads DevEval (DevBench) repositories for the shell scripts in this directory.

  task.py <DevEval dir>                      list the repositories
  task.py <DevEval dir> show <repo>          print the PRD and the hidden test files
  task.py <DevEval dir> prepare <repo> <run> copy the files the task provides into <run>; print the goal
  task.py <DevEval dir> tests <repo>         print the acceptance and unit test paths, one per line
"""
import glob
import json
import os
import shutil
import sys


def find(root, repo):
    hits = glob.glob(os.path.join(root, "benchmark_data", "*", repo, "repo_config.json"))
    if not hits:
        sys.exit("no DevEval repository named %r; list them with show.sh" % repo)
    path = os.path.dirname(hits[0])
    return path, json.load(open(hits[0], encoding="utf-8"))


def language(path):
    return os.path.basename(os.path.dirname(path))


def provided(path, config):
    """Data and build scaffolding DevEval hands to the implementer. Design documents are left out: writing them is part of the goal."""
    for pattern in config.get("required_files", []):
        for match in sorted(glob.glob(os.path.join(path, pattern))):
            rel = os.path.relpath(match, path)
            if rel.endswith(".md") or rel == "repo_config.json":
                continue
            yield rel


root = sys.argv[1]
command = sys.argv[2] if len(sys.argv) > 2 else "list"

if command == "list":
    for config_path in sorted(glob.glob(os.path.join(root, "benchmark_data", "*", "*", "repo_config.json"))):
        path = os.path.dirname(config_path)
        config = json.load(open(config_path, encoding="utf-8"))
        prd = os.path.getsize(os.path.join(path, config["PRD"]))
        print("%-30s %-11s PRD %5d bytes" % (os.path.basename(path), language(path), prd))

elif command == "show":
    path, config = find(root, sys.argv[3])
    print(open(os.path.join(path, config["PRD"]), encoding="utf-8").read())
    print("\n--- provided files:", ", ".join(provided(path, config)) or "none")
    for kind in ("acceptance_tests", "unit_tests"):
        print("--- hidden %s: %s" % (kind, config[kind]))

elif command == "prepare":
    path, config = find(root, sys.argv[3])
    run = sys.argv[4]
    files = list(provided(path, config))
    for rel in files:
        source, target = os.path.join(path, rel), os.path.join(run, rel)
        os.makedirs(os.path.dirname(target) or run, exist_ok=True)
        if os.path.isdir(source):
            shutil.copytree(source, target, dirs_exist_ok=True)
        else:
            shutil.copy2(source, target)
    print(open(os.path.join(path, config["PRD"]), encoding="utf-8").read().strip())
    print()
    print("---")
    print("請在這個 repository 依照以上 PRD 完成整個專案。")
    print("PRD 沒有規定的行為,選最寬鬆、最常見的預設值(例如沒指定時使用預設選項,而不是報錯)。")
    if files:
        top = sorted({rel.split(os.sep)[0] + ("/" if os.sep in rel else "") for rel in files})
        print("已提供的檔案:" + "、".join(top) + "。")
    if language(path) == "python":
        print("Python 依賴請寫在 repository 根目錄的 requirements.txt。")

elif command == "tests":
    path, config = find(root, sys.argv[3])
    print(language(path))
    print(path)
    print(config["acceptance_tests"])
    print(config["unit_tests"])
