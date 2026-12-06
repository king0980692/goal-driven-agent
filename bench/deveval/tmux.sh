#!/bin/sh
# Shows DevEval runs in one tmux session, "deveval", with a window per repository: the supervisor, the evaluation that
# follows it, and the supervisor's log. Several repositories start several runs at once.
set -eu
[ $# -gt 0 ] || { echo "usage: tmux.sh <repository> [more...], e.g. tmux.sh lice readtime" >&2; exit 2; }
here=$(cd "$(dirname "$0")" && pwd)
. "$here/name.sh"
session=deveval
for id in "$@"; do
  name=$(hc_name "$id")
  run="${DEVEVAL_HOME:-$HOME/deveval-bench-eval}/runs/$id"
  if tmux list-windows -t "=$session" -F '#W' 2>/dev/null | grep -qx "$id"; then echo "$id: already has a window"; continue; fi
  # The supervisor lives in an hc terminal so it survives this window; the pane only shows it.
  hc get "$name" >/dev/null 2>&1 || "$here/start.sh" "$id"
  if tmux has-session -t "=$session" 2>/dev/null; then
    tmux new-window -d -t "=$session" -n "$id" -e "PATH=$PATH" "hc attach $name; exec \$SHELL"
  else
    tmux new-session -d -s "$session" -n "$id" -x 220 -y 60 -e "PATH=$PATH" "hc attach $name; exec \$SHELL"
  fi
  tmux split-window -h -t "=$session:$id" -p 42 -e "PATH=$PATH" "$here/eval-when-done.sh $id; exec \$SHELL"
  tmux split-window -v -t "=$session:$id" -p 40 -e "PATH=$PATH" "$here/../webgen/watch.sh $run; exec \$SHELL"
  tmux select-pane -t "=$session:$id.0"
done
echo "tmux attach -t $session"
