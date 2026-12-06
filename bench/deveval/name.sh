# The hc terminal name of a repository's supervisor: hc takes 1-32 of a-z 0-9 - _ ., and herdr.sh adds "-eval" or "-log".
hc_name() { printf 'dv-%s' "$1" | tr '[:upper:]' '[:lower:]' | cut -c1-27; }
