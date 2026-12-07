#!/bin/sh
# Shows one line per task of a plan.md: its status, tier, ID and title, refreshed every few seconds. Reads the Chinese
# plan.md the engine writes and older English ones.
# usage: plan-view.sh <plan.md> [seconds]
plan=${1:?usage: plan-view.sh <plan.md> [seconds]}
every=${2:-5}
while :; do
  clear
  date '+%H:%M:%S'
  [ -f "$plan" ] || { echo "waiting for $plan ..."; sleep "$every"; continue; }
  awk '
    function flush() { if (id != "") printf "%s %-8s %s  %s — %s\n", mark[status], tier, name[status], id, title }
    BEGIN {
      mark["done"] = "✓"; mark["running"] = "▶"; mark["failed"] = "✗"; mark["pending"] = "·"
      name["done"] = "完成  "; name["running"] = "執行中"; name["failed"] = "失敗  "; name["pending"] = "待辦  "
      # plan.md is written in Chinese; older ones in English.
      key["完成"] = "done"; key["執行中"] = "running"; key["失敗"] = "failed"; key["待辦"] = "pending"
      key["done"] = "done"; key["running"] = "running"; key["failed"] = "failed"; key["pending"] = "pending"
    }
    /^### / {
      flush()
      line = substr($0, 5); id = line; sub(/[ \t].*/, "", id)
      title = line; sub(/^[^ \t]+[ \t]*(—|–|-|:)[ \t]*/, "", title)
      status = "pending"; tier = "medium"; next
    }
    /^- (status|狀態)[:：]/ { v = $0; sub(/^- [^:：]+[:：][ \t]*/, "", v); status = key[v]; next }
    /^- (tier|難度)[:：]/ { v = $0; sub(/^- [^:：]+[:：][ \t]*/, "", v); tier = v; next }
    END { flush() }
  ' "$plan"
  sleep "$every"
done
