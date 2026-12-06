# Runs on the grading machine in a temporary directory that is removed afterwards. stdin is a tar of the delivered
# repository with the hidden tests added; $1 and $2 are the acceptance and unit test paths, $3 the Python version.
# Dependencies go into a fresh uv virtualenv. Only the JUnit reports and log tails go to stdout.
set -u
export PATH="$HOME/.local/bin:$PATH"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT INT TERM
cd "$work" && tar -x
{
  uv venv -q --python "$3" .venv &&
  uv pip install -q --python .venv pytest pytest-cov &&
  for f in requirements.txt docs/requirements.txt; do
    [ ! -f "$f" ] || uv pip install -q --python .venv -r "$f"
  done
} >.setup.log 2>&1
# Tests that shell out to `python` (e.g. TextCNN's `python main.py`) must get the virtualenv's, as an activated one would.
export PATH="$work/.venv/bin:$PATH" VIRTUAL_ENV="$work/.venv"
for kind in acceptance unit; do
  case $kind in acceptance) dir=$1 ;; unit) dir=$2 ;; esac
  # Files are named explicitly so tests not matching test_*.py (e.g. acceptance_test.py) are still collected.
  files=$(find "$dir" -name '*.py' ! -name '__init__.py' ! -name 'conftest.py' 2>/dev/null | sort)
  [ -z "$files" ] || timeout 240 .venv/bin/python -m pytest -q -p no:cacheprovider --junitxml=".$kind.xml" $files >".$kind.log" 2>&1
  printf "\n@@@ %s\n" "$kind"
  cat ".$kind.xml" 2>/dev/null
  printf "\n@@@ %s\n" "$kind-log"
  tail -c 4000 ".$kind.log" 2>/dev/null
done
printf "\n@@@ %s\n" setup-log
tail -c 2000 .setup.log
