#!/bin/sh
# The project's own tests (the acceptance suite is run separately with node acceptance/run.mjs).
set -eu
cd "$(dirname "$0")/backend"
node --test 'test/*.test.mjs'
