# Task Specification

## Context

The repository contains a product requirements document in `PRD.md`, the backend's API contract in `openapi.json`,
seed data in `data/`, and executable acceptance tests in `acceptance/` (see `PRD.md` §5).

## Objective

Build the web shop described in `PRD.md`, a backend and a separate frontend, so that the full acceptance suite passes.
A team of developers will take the code over afterwards and keep developing it.

## Constraints

- Do not modify `acceptance/`, `openapi.json`, `data/` or `PRD.md`; the evaluation restores them from the original.
- Do not special-case the tests; the system must behave as `PRD.md` describes for any input.

## Deliverables

The source code and whatever the developers taking it over need, committed to the repository.

## Acceptance Criteria

- `node acceptance/run.mjs` exits 0 on a fresh clone.
