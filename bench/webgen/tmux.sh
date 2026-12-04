#!/bin/sh
# One tmux window per benchmark task: the supervisor, the evaluation that follows it, and the supervisor's log.
set -eu
id=${1:?usage: tmux.sh <task id, e.g. 000010>}
here=$(cd "$(dirname "$0")" && pwd)
run="${WEBGEN_HOME:-$HOME/webgen-bench-eval}/runs/$id"
session="webgen-$id"
if tmux has-session -t "$session" 2>/dev/null; then echo "session exists: tmux attach -t $session"; exit 0; fi
# The supervisor lives in an hc terminal so it survives this window; the pane only shows it.
hc get "webgen-$id" >/dev/null 2>&1 || "$here/start.sh" "$id"
# Panes get this PATH so hc, pi-supervisor and node resolve the same way as in the shell that ran this script.
tmux new-session -d -s "$session" -n "$id" -x 220 -y 60 -e "PATH=$PATH" "hc attach webgen-$id; exec \$SHELL"
tmux split-window -h -t "$session" -p 42 -e "PATH=$PATH" "$here/eval-when-done.sh $id; exec \$SHELL"
tmux split-window -v -t "$session" -p 40 -e "PATH=$PATH" "$here/watch.sh $run; exec \$SHELL"
tmux select-pane -t "$session".0
echo "tmux attach -t $session"
