# Names for herdr.sh: hc terminals take 1-32 of a-z 0-9 - _ ., and herdr.sh adds "-eval" or "-log".
hc_name() { printf 'ml-%s' "$1" | tr '[:upper:]' '[:lower:]' | cut -c1-27; }
bench_home() { printf %s "${MLEBENCH_HOME:-$HOME/mle-bench-eval}"; }
ws_label() { printf 'mlebench-%s' "$1"; }
