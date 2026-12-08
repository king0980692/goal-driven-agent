# Names for herdr.sh: hc terminals take 1-32 of a-z 0-9 - _ ., and herdr.sh adds "-eval".
hc_name() { printf 'shop-%s' "$1" | tr '[:upper:]' '[:lower:]' | cut -c1-27; }
bench_home() { printf %s "${SHOP_HOME:-$HOME/shop-bench-eval}"; }
ws_label() { printf '%s' "$1"; }
