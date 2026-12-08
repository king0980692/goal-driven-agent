// Where the system under test runs. acceptance/run.mjs starts everything on free ports and sets these; the defaults
// match PRD.md for running a single test file by hand against `./serve.sh` and `lightpanda serve`.
export const API = process.env.SHOP_API ?? 'http://127.0.0.1:8000';
export const WEB = process.env.SHOP_WEB ?? 'http://127.0.0.1:5173';
export const CDP = process.env.SHOP_CDP ?? 'http://127.0.0.1:9222';
// How long one UI step (a page load, an element appearing) may take before the test fails.
export const STEP_TIMEOUT_MS = Number(process.env.SHOP_STEP_TIMEOUT_MS ?? 8000);
