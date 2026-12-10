#!/bin/sh
# Shows a run where the Supervisor runs, on this machine ($DEVEVAL_SELF, default mac-m1): one herdr workspace per
# repository, named after it, with one tab of two panes: the supervisor on the left and, on the right, one line per task of
# its plan.md (status, tier, title). The evaluation that follows the run has its own hidden hc terminal (`hc attach
# <supervisor name>-eval`) so it does not take a pane. Workers' own worktree workspaces open on their machines as before. This machine has no herdr server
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

# This machine's own herdr, when it runs one (the session the herdr TUI here shows); otherwise the herdr server on
# $DEVEVAL_SERVER, which shows this machine as the hc machine $DEVEVAL_SELF.
local_socket=${DEVEVAL_HERDR_SOCKET:-$HOME/.config/herdr-native/herdr.sock}
local_herdr() { env -u HERDR_PANE_ID -u HERDR_TAB_ID -u HERDR_WORKSPACE_ID HERDR_SOCKET_PATH="$local_socket" "$HOME/.local/bin/herdr-tui" "$@"; }
if [ -S "$local_socket" ] && local_herdr workspace list 2>/dev/null | grep -q '"result"'; then
  herdr_raw() { local_herdr "$@"; }
  where="this machine's herdr"
else
  herdr_raw() {
    line='PATH="$HOME/.local/bin:$PATH"; "$(command -v herdr-native || echo herdr)" --machine '"$(shq "$self")"
    for arg in "$@"; do line="$line $(shq "$arg")"; done
    hc exec --on "$server" -- sh -c "$line"
  }
  where="herdr on $server"
fi
# Runs herdr and prints the field of its JSON result named by a Python expression on `r`.
herdr() {
  field=$1; shift
  herdr_raw "$@" | python3 -I -c 'import json,sys; r=json.load(sys.stdin)["result"]; print(eval(sys.argv[1]))' "$field"
}
# Starts a line in a pane here: this machine's PATH, then the line, then a shell that stays. The pane only types a
# short command that runs a script under $home/panes holding all of it: a macOS terminal keeps at most 1024 characters
# of a typed line, and PATH alone is often longer, which left the pane with a cut-off line that never ran.
run_in() {
  mkdir -p "$home/panes"
  script="$home/panes/$2.sh"
  printf 'export PATH=%s\n%s\nexec "${SHELL:-sh}"\n' "$(shq "$PATH")" "$3" > "$script"
  herdr_raw pane run "$1" "sh $(shq "$script")" >/dev/null   # herdr prints nothing when it succeeds
}

for id in "$@"; do
  label=$(ws_label "$id")   # the workspace
  name=$(hc_name "$id")   # the supervisor's hc terminal
  if herdr '"\n".join(w["label"] for w in r["workspaces"])' workspace list | grep -qx "$label"; then
    echo "$id: $self already has a workspace $label"; continue
  fi
  # The supervisor lives in an hc terminal on this machine, so it survives the workspace; the pane only shows it.
  # A Supervisor terminal that has finished, or whose run folder was removed (pi-supervisor reset), is left over from an
  # earlier run: remove it so this one starts fresh instead of showing the old screen.
  evaluation="$name-eval"   # the evaluation's hc terminal
  if hc get "$name" 2>/dev/null | grep -q '"state":"live"' && [ -d "$home/runs/$id" ]; then :; else
    for old in "$name" "$evaluation"; do hc kill "$old" >/dev/null 2>&1 || true; hc rm "$old" >/dev/null 2>&1 || true; done
    "$here/start.sh" "$id"
  fi
  # The evaluation waits for the supervisor, then scores the run; one per run.
  if ! hc get "$evaluation" 2>/dev/null | grep -q '"state":"live"'; then
    hc rm "$evaluation" >/dev/null 2>&1 || true
    hc run --bg --no-parent --name "$evaluation" --label herdr-native.hidden=1 --cwd "$home" -- \
      env PATH="$PATH" DEVEVAL_HOME="$home" DEVEVAL_GRADER="${DEVEVAL_GRADER:-leon}" "$here/eval-when-done.sh" "$id" >/dev/null
  fi
  # Shown only inside the workspace, not also as a tab of its own.
  hc label "$name" herdr-native.hidden=1 >/dev/null
  root=$(herdr 'r["root_pane"]["pane_id"]' workspace create --label "$label" --no-focus)
  plan=$(herdr 'r["pane"]["pane_id"]' pane split "$root" --direction right --ratio 0.42)
  run_in "$root" "$name-supervisor" "hc attach $name"
  # The Rust viewer (click a task to open its tree) is its own project, ~/plan-view unless PLAN_VIEW_HOME names another
  # folder. It is built there on first use, and rebuilt when its source is newer, so a pulled change shows up on the next
  # run. Without that folder, a plan-view on PATH is used; failing both, the shell one.
  viewer_home=${PLAN_VIEW_HOME:-$HOME/plan-view}
  viewer="$viewer_home/target/release/plan-view"
  if [ -d "$viewer_home/src" ]; then
    { [ -x "$viewer" ] && [ -z "$(find "$viewer_home/src" -newer "$viewer" -name '*.rs')" ]; } ||
      (cd "$viewer_home" && cargo build --release -q) >/dev/null 2>&1
  else viewer=$(command -v plan-view || true); fi
  # The Rust viewer can edit plan.md and then tell the Supervisor, and ask it side questions (btw).
  if [ -x "$viewer" ]; then view="$(shq "$viewer") $(shq "$home/runs/$id/plan.md") --supervisor $(shq "$name")"
  else view="$(shq "$here/../plan-view.sh") $(shq "$home/runs/$id/plan.md")"; fi
  run_in "$plan" "$name-plan" "$view"
  echo "$id: workspace $label on $self ($where)"
done
