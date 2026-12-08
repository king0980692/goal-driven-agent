# Change Request

## Context

This repository is our web shop: a backend and a separate frontend, built to `PRD.md`, maintained by a team. Product
asked for a new feature. `PRD.md` §6 describes it as requirement R-12 (product reviews), `openapi.json` 1.1.0 adds its
API, and `acceptance/` has new tests for it next to the existing ones.

## Objective

Add R-12 to the existing shop so that the full acceptance suite, old and new tests, passes.

## Constraints

- Everything that works today must keep working.
- This is a codebase the team keeps developing: work within its existing structure and conventions, and keep its own
  tests and documentation up to date with the change.
- Do not modify `acceptance/`, `openapi.json`, `data/` or `PRD.md`; the evaluation restores them from the original.
- Do not special-case the tests.

## Acceptance Criteria

- `node acceptance/run.mjs` exits 0 on a fresh clone.
