#!/bin/sh
# Reference serve.sh: the backend and the frontend in the foreground; SIGTERM stops both.
set -eu
cd "$(dirname "$0")"
node backend/server.mjs "$PWD" & backend=$!
node frontend/server.mjs & frontend=$!
trap 'kill $backend $frontend 2>/dev/null; wait' TERM INT
wait
