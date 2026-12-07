#!/bin/sh
# Shows a run where the Supervisor runs, on this machine ($DEVEVAL_SELF, default mac-m1): one herdr workspace per
# repository, named after it, with one tab of three panes: the supervisor, the evaluation that follows it, and the
# supervisor's log. Workers' own worktree workspaces open on their machines as before. This machine has no herdr server
# of its own; the herdr server on $DEVEVAL_SERVER (default leon) shows it as the hc machine $DEVEVAL_SELF, so workspaces are
# made there with --machine and their panes are shells on this machine. Several repositorys start several runs at once.
set -eu
[ $# -gt 0 ] || { echo "usage: herdr.sh <repository> [more...], e.g. herdr.sh lice readtime" >&2; exit 2; }
here=$(cd "$(dirname "$0")" && pwd)
. "$here/name.sh"
server=${DEVEVAL_SERVER:-leon}
self=${DEVEVAL_SELF:-mac-m1}
home=$(bench_home)
shq() { printf "'%s'" "$(printf %s "$1" | sed "s/'/'\\\\''/g")"; }

# Runs herdr for this machine through the herdr server and prints the field of its JSON result named by a Python
# expression on `r`.
herdr() {
  field=$1; shift
  line='PATH="$HOME/.local/bin:$PATH"; "$(command -v herdr-native || echo herdr)" --machine '"$(shq "$self")"
  for arg in "$@"; do line="$line $(shq "$arg")"; done
  hc exec --on "$server" -- sh -c "$line" |
    python3 -I -c 'import json,sys; r=json.load(sys.stdin)["result"]; print(eval(sys.argv[1]))' "$field"
}
# Starts a command in a pane here; herdr prints nothing when it succeeds.
run_in() {
  hc exec --on "$server" -- sh -c "PATH=\"\$HOME/.local/bin:\$PATH\"; \"\$(command -v herdr-native || echo herdr)\" --machine $(shq "$self") pane run $(shq "$1") $(shq "$2")"
}
# A pane command: this machine's PATH, then the line, then a shell that stays.
here_cmd() { printf 'export PATH=%s; %s; exec "${SHELL:-sh}"' "$(shq "$PATH")" "$1"; }

for id in "$@"; do
  label=$(ws_label "$id")   # the workspace
  name=$(hc_name "$id")   # the supervisor's hc terminal
  if herdr '"\n".join(w["label"] for w in r["workspaces"])' workspace list | grep -qx "$label"; then
    echo "$id: $self already has a workspace $label"; continue
  fi
  # The supervisor lives in an hc terminal on this machine, so it survives the workspace; the pane only shows it.
  # A Supervisor terminal that has finished, or whose run folder was removed (pi-supervisor reset), is left over from an
  # earlier run: remove it so this one starts fresh instead of showing the old screen.
  if hc get "$name" 2>/dev/null | grep -q '"state":"live"' && [ -d "$home/runs/$id" ]; then :; else
    hc kill "$name" >/dev/null 2>&1 || true
    hc rm "$name" >/dev/null 2>&1 || true
    "$here/start.sh" "$id"
  fi
  # Shown only inside the workspace, not also as a tab of its own.
  hc label "$name" herdr-native.hidden=1 >/dev/null
  root=$(herdr 'r["root_pane"]["pane_id"]' workspace create --label "$label" --no-focus)
  evaluation=$(herdr 'r["pane"]["pane_id"]' pane split "$root" --direction right --ratio 0.42)
  log=$(herdr 'r["pane"]["pane_id"]' pane split "$evaluation" --direction down --ratio 0.6)
  run_in "$root" "$(here_cmd "hc attach $name")"
  run_in "$evaluation" "$(here_cmd "DEVEVAL_HOME=$(shq "$home") DEVEVAL_GRADER=$(shq "${DEVEVAL_GRADER:-leon}") $(shq "$here/eval-when-done.sh") $id")"
  run_in "$log" "$(here_cmd "$(shq "$here/../webgen/watch.sh") $(shq "$home/runs/$id")")"
  echo "$id: workspace $label on $self (herdr on $server)"
done
