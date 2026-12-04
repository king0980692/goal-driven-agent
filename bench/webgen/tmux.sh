#!/bin/sh
# Shows benchmark tasks in one tmux session, "webgen", with a window per task: the supervisor, the evaluation that
# follows it, and the supervisor's log. Several ids start several tasks at once.
set -eu
[ $# -gt 0 ] || { echo "usage: tmux.sh <task id> [more ids...], e.g. tmux.sh 000010 000046" >&2; exit 2; }
here=$(cd "$(dirname "$0")" && pwd)
session=webgen
for id in "$@"; do
  run="${WEBGEN_HOME:-$HOME/webgen-bench-eval}/runs/$id"
  if tmux list-windows -t "=$session" -F '#W' 2>/dev/null | grep -qx "$id"; then echo "$id: already has a window"; continue; fi
  # The supervisor lives in an hc terminal so it survives this window; the pane only shows it.
  hc get "webgen-$id" >/dev/null 2>&1 || "$here/start.sh" "$id"
  # Panes get this PATH so hc, pi-supervisor and node resolve the same way as in the shell that ran this script.
  if tmux has-session -t "=$session" 2>/dev/null; then
    tmux new-window -d -t "=$session" -n "$id" -e "PATH=$PATH" "hc attach webgen-$id; exec \$SHELL"
  else
    tmux new-session -d -s "$session" -n "$id" -x 220 -y 60 -e "PATH=$PATH" "hc attach webgen-$id; exec \$SHELL"
  fi
  tmux split-window -h -t "=$session:$id" -p 42 -e "PATH=$PATH" "$here/eval-when-done.sh $id; exec \$SHELL"
  tmux split-window -v -t "=$session:$id" -p 40 -e "PATH=$PATH" "$here/watch.sh $run; exec \$SHELL"
  tmux select-pane -t "=$session:$id.0"
done
echo "tmux attach -t $session"
