# The hc terminal name of a repository's supervisor: hc takes 1-32 of a-z 0-9 - _ ., and herdr.sh adds "-eval" or "-log".
hc_name() { printf 'dv-%s' "$1" | tr '[:upper:]' '[:lower:]' | cut -c1-27; }
# What herdr.sh needs from a benchmark: where its runs live and what its herdr workspaces are called.
bench_home() { printf %s "${DEVEVAL_HOME:-$HOME/deveval-bench-eval}"; }
ws_label() { printf 'deveval-%s' "$1"; }
