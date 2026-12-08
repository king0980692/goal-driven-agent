# Task Specification

## Context

The repository contains a product requirements document in `PRD.md`, the backend's API contract in `openapi.json`,
seed data in `data/`, and executable acceptance tests in `acceptance/`. Every acceptance criterion in `PRD.md` (AC-xxx)
is checked by tests whose names start with its id; `node acceptance/run.mjs --trace` shows which.

## Objective

Build the web shop described in `PRD.md`: a backend that implements `openapi.json` and a separate frontend that uses
it, such that the full acceptance suite passes, and hand it over as a codebase that people can keep developing.

## Requirements

- Implement every requirement in `PRD.md`; the interfaces in its §1 (API contract, seed data, `data-testid`s, page
  paths, `./serve.sh` and its ports) are fixed. Languages, frameworks and storage are free.
- The acceptance tests are the definition of done. `node acceptance/run.mjs` starts the app and a browser on free ports
  by itself, so its commands can be used as acceptance commands as they are.

## How to verify each piece of work

A task that implements only part of the shop cannot pass the full suite, so do not make every task's acceptance
command the full suite.

- The baseline is a walking skeleton that is still the real product: `./setup.sh` and `./serve.sh` start both the
  backend and the frontend, `GET /api/health` answers, and the catalog works end to end (API and home page). Its
  acceptance command runs the matching subset, e.g. `node acceptance/run.mjs --grep 'AC-0[12]'`.
- Every later task's acceptance command runs the criteria that task implements plus the criteria of the tasks it
  builds on, e.g. `node acceptance/run.mjs --grep 'AC-0[1-2]|AC-06'`, so work that is already done cannot silently
  break. Its own test command (`./test.sh`, below) is part of it.
- The final integration task runs the full suite, `node acceptance/run.mjs`, plus `./test.sh`.

## Handing over to people

People will continue this project after you. The result must be a codebase a developer can pick up:

- `README.md`: what the project is, how the code is laid out (backend, frontend, where each concern lives), how to
  install, run and test it, and how to add a new API endpoint and a new page.
- `./test.sh`: runs the project's own unit and integration tests (not `acceptance/`) and exits 0 when they pass. Tests
  cover the business rules (stock, totals, checkout, permissions) at the unit level, not only through the browser.
- Backend and frontend are separate directories with their own dependencies; the frontend talks to the backend only
  over the HTTP API.
- A `.gitignore`; no dependencies, build output, databases or secrets committed.
- No dead code, debug leftovers or commented-out blocks; names and structure a reviewer would accept.

## Constraints

- Do not modify `acceptance/`, `openapi.json`, `data/` or `PRD.md`. The final evaluation restores them from the original
  before running the suite.
- Do not special-case the tests (for example, by detecting the test runner or hard-coding the answers of specific
  test requests); the system must behave as `PRD.md` describes for any input.
- `./setup.sh` (if present), `./serve.sh` and `./test.sh` must work in a fresh clone with only what `./setup.sh`
  installs.

## Deliverables

- Backend and frontend source code with their own tests.
- `./serve.sh`, `./test.sh`, and `./setup.sh` if dependencies need installing or building.
- `README.md` as described above.

All deliverables must be committed to the repository.

## Acceptance Criteria

- `node acceptance/run.mjs` exits 0 on a fresh clone: every requirement R-01 to R-11 reports PASS.
- `./test.sh` exits 0 on a fresh clone after `./setup.sh`.
- The evaluation runs both from the original `acceptance/` on the committed code, and also reports the handover
  checks above.
