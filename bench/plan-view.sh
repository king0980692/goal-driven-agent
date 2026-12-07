#!/bin/sh
# Shows one line per task of a plan.md: its status, tier, ID and title, refreshed every few seconds.
# usage: plan-view.sh <plan.md> [seconds]
plan=${1:?usage: plan-view.sh <plan.md> [seconds]}
every=${2:-5}
while :; do
  clear
  date '+%H:%M:%S'
  [ -f "$plan" ] || { echo "waiting for $plan ..."; sleep "$every"; continue; }
  awk '
    function flush() { if (id != "") printf "%-3s %-8s %-9s %s — %s\n", mark[status], tier, status, id, title }
    BEGIN { mark["done"] = "✓"; mark["running"] = "▶"; mark["failed"] = "✗"; mark["pending"] = "·" }
    /^### / {
      flush()
      line = substr($0, 5); id = line; sub(/[ \t].*/, "", id)
      title = line; sub(/^[^ \t]+[ \t]*(—|–|-|:)[ \t]*/, "", title)
      status = "pending"; tier = "medium"; next
    }
    /^- status:/ { status = $3; next }
    /^- tier:/ { tier = $3; next }
    END { flush() }
  ' "$plan"
  sleep "$every"
done
