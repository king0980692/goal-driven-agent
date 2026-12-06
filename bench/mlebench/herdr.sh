#!/bin/sh
# Shows MLE-bench runs in the herdr of the machine you watch from ($MLEBENCH_VIEW, default leon): one workspace per
# competition, named mlebench-<competition>, with one tab of three panes: the supervisor, the evaluation that follows it,
# and the supervisor's log. The runs themselves stay on this machine; the panes reach them through hc, where this machine
# is known as $MLEBENCH_SELF (default mac-m1). Several competitions start several runs at once.
set -eu
[ $# -gt 0 ] || { echo "usage: herdr.sh <competition> [more...], e.g. herdr.sh spooky-author-identification" >&2; exit 2; }
here=$(cd "$(dirname "$0")" && pwd)
. "$here/name.sh"
view=${MLEBENCH_VIEW:-leon}
self=${MLEBENCH_SELF:-mac-m1}
home=$(bench_home)
shq() { printf "'%s'" "$(printf %s "$1" | sed "s/'/'\\\\''/g")"; }

# Runs herdr on the viewing machine and prints the field of its JSON result named by a Python expression on `r`.
herdr() {
  field=$1; shift
  line='PATH="$HOME/.local/bin:$PATH"; "$(command -v herdr-native || echo herdr)"'
  for arg in "$@"; do line="$line $(shq "$arg")"; done
  hc exec --on "$view" -- sh -c "$line" |
    python3 -I -c 'import json,sys; r=json.load(sys.stdin)["result"]; print(eval(sys.argv[1]))' "$field"
}
# Starts a command in a pane on the viewing machine; herdr prints nothing when it succeeds.
run_in() { hc exec --on "$view" -- sh -c "PATH=\"\$HOME/.local/bin:\$PATH\"; \"\$(command -v herdr-native || echo herdr)\" pane run $(shq "$1") $(shq "$2")"; }
# Starts a line here in a named hc terminal and returns a pane command on the viewing machine that attaches to it, so its
# output streams live (an `hc run` from there shows output only when the program ends).
there() {
  # A terminal of the same name left from an earlier workspace is replaced.
  hc kill "$1" >/dev/null 2>&1 && hc wait "$1" >/dev/null 2>&1
  hc rm "$1" >/dev/null 2>&1 || true
  hc run --bg --no-parent --name "$1" --label herdr-native.hidden=1 --cwd "$HOME" -- sh -c "$2; exec \"\${SHELL:-sh}\"" >/dev/null
  printf 'PATH="$HOME/.local/bin:$PATH"; hc attach %s/%s; exec "${SHELL:-sh}"' "$self" "$1"
}

for id in "$@"; do
  label=$(ws_label "$id")   # the workspace
  name=$(hc_name "$id")   # the supervisor's hc terminal
  if herdr '"\n".join(w["label"] for w in r["workspaces"])' workspace list | grep -qx "$label"; then
    echo "$id: $view already has a workspace $label"; continue
  fi
  # The supervisor lives in an hc terminal on this machine, so it survives the workspace; the pane only shows it.
  hc get "$name" >/dev/null 2>&1 || "$here/start.sh" "$id"
  # Shown only inside the workspace, not also as a tab of its own.
  hc label "$name" herdr-native.hidden=1 >/dev/null
  root=$(herdr 'r["root_pane"]["pane_id"]' workspace create --label "$label" --no-focus)
  evaluation=$(herdr 'r["pane"]["pane_id"]' pane split "$root" --direction right --ratio 0.42)
  log=$(herdr 'r["pane"]["pane_id"]' pane split "$evaluation" --direction down --ratio 0.6)
  run_in "$root" "PATH=\"\$HOME/.local/bin:\$PATH\"; hc attach $self/$name; exec \"\${SHELL:-sh}\""
  run_in "$evaluation" "$(there "$name-eval" "MLEBENCH_HOME=$(shq "$home") $(shq "$here/eval-when-done.sh") $id")"
  run_in "$log" "$(there "$name-log" "$(shq "$here/../webgen/watch.sh") $(shq "$home/runs/$id")")"
  echo "$id: workspace $label on $view"
done
