# Shop (reference implementation)

A minimal implementation of `PRD.md`, used only to check that the acceptance suite can pass. In-memory storage,
no dependencies.

## Layout

- `backend/server.mjs` — the REST API of `openapi.json`: routes in one table, business rules next to their route.
- `backend/test/` — unit tests of the business rules (`./test.sh`).
- `frontend/server.mjs` — serves `public/index.html` for every app path, `app.js`, and `config.js` with the API address.
- `frontend/public/app.js` — the single-page app: one render function per page, chosen by path.

## Running and testing

- `./serve.sh` starts the backend on `$API_PORT` (8000) and the frontend on `$WEB_PORT` (5173).
- `./test.sh` runs the unit tests; `node acceptance/run.mjs` runs the acceptance suite.

## Extending

- A new API endpoint: add a `[method, pattern, handler]` entry to `routes` in `backend/server.mjs` and its schema to
  `openapi.json`.
- A new page: add a render function to `frontend/public/app.js` and a branch for its path in `main()`.
