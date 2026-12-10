# Builds a fixture set (the files the Supervisor gets and must not change) into a directory. Sourced by start.sh,
# followup.sh and eval.sh.
#   shop_fixtures task DIR       PRD.md, openapi.json, data/, acceptance/ of the first release
#   shop_fixtures followup DIR   the same with change request R-12 (followup/): PRD §6, openapi.json 1.1.0, more tests
#   shop_fixtures durable DIR    the first release plus R-13 durable data (durable/): PRD §7, restart tests
shop_fixtures() {
  here_fx=${here:?set here to bench/shop before calling shop_fixtures}
  mkdir -p "$2"
  cp -R "$here_fx/task/." "$2/"
  case $1 in
    task) ;;
    followup)
      cat "$here_fx/followup/PRD-change.md" >> "$2/PRD.md"
      cp "$here_fx/followup/openapi.json" "$2/openapi.json"
      cp -R "$here_fx/followup/acceptance/." "$2/acceptance/" ;;
    durable)
      cat "$here_fx/durable/PRD-change.md" >> "$2/PRD.md"
      cp -R "$here_fx/durable/acceptance/." "$2/acceptance/" ;;
    *) echo "unknown fixture set $1" >&2; return 1 ;;
  esac
}
