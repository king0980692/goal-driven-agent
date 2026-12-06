#!/bin/sh
# Lists the DevEval repositories, or prints one repository's PRD and what stays hidden from the Supervisor.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
home=${DEVEVAL_HOME:-$HOME/deveval-bench-eval}
[ -d "$home/DevEval" ] || git clone -q --depth 1 https://github.com/open-compass/DevEval.git "$home/DevEval"
if [ $# -gt 0 ]; then exec python3 -I "$here/task.py" "$home/DevEval" show "$1"; fi
exec python3 -I "$here/task.py" "$home/DevEval"
