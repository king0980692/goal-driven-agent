# Pi workflow TDD hand-in — 2026-12-02

Worktree `pi-herdr-tdd`, baseline `19ef67b`. The end-to-end slice is still open.

| Test ID | RED on baseline | GREEN |
|---|---|---|
| A-01 / C-08 | An artifact digest claimed by the reviewer allowed closing a task with a matching DONE and no artifact on disk. The exception assertion failed. | An objective task cannot use the generic review event. The broker reads the worktree artifact, checks the approved digest, and records acceptance with the independent reviewer. |
| B-01 | The installed Pi 1.7.0 accepted its native Bash RPC and executed a local SSH stand-in, which created a sentinel. | The installed Pi under the disposable Darwin launcher cannot execute the stand-in or invoke Bash. |
| A-02 / B-02 | The broker entry point did not exist in the baseline. | Pi and DSH adapters pass the same proposal, approval, receipt, DONE, artifact checks, restart and no-replay contract. Arbitrary shell, SSH, native subagent, subprocess, raw RPC, approval and review method names cannot be invoked through the Supervisor broker port. |
| A-03 / B-03 | Pi had no typed Project socket client or extension. | Installed Pi RPC loads the one declared extension, and its Project status command reaches the socket. Bash RPC still cannot invoke a process. |

Regression command `PI_TEST_BINARY="$(command -v pi)" npm test` passed 14 tests. Baseline `npm test` passed 8.

Fixture receipt chain `intent → pty_write_confirmed → DONE → accepted`. The contract tests assert the Task ID, Delivery ID, paired receiver digests, independent reviewer, and an actual on-disk artifact digest. They cover missing, wrong and correct artifact bytes. The PTY receipt and DONE in this chain come from the test receiver. These results do not certify actual Worker delivery or independent review of this change.

The dedicated live native TUI session is `goal-driven-agent-pi-tdd`. The caller was verified inside pane `w8:p1`. The installed Native API schema (protocol 22) advertises `agent.prompt` with `target`, `text`, and `wait`. No command lookup or atomic target admission was found in the advertised schema or the existing adapter. No live dispatch was performed, and no live approval, PTY receipt or independent review was issued.

The next slice is a test-only versioned Herdr receiver followed by an actual Worker in a dedicated worktree. Remaining scope includes real DSH registration, the Worker isolation tests, true provider-driven compaction, and independent reviewer validation.

## Additional implementation checkpoints

| Test ID | Commit | RED | GREEN |
|---|---|---|---|
| B-04 | `9015d57` | Unconfined fixture reached the loopback Agent listener once and attempted an out-of-worktree write. | Darwin fixture rejects direct network and Mach service access. The loopback listener sees zero connects, and the outside path stays absent. Bash, Python assertion, Git status/add/commit succeed in the linked worktree. |
| D-01 | `c683453` | Approval expiration was absent after reopening the writer. | The same plan and approval recover. Before expiry a disconnected receiver yields no send. At expiry the broker returns `APPROVAL_EXPIRED`, with no Delivery or fallback. |

Final regression for these commits passed **16/16** including the installed Pi RPC runs. The unchanged installed Pi Supervisor baseline independently passed **5/5** with its home isolated. No model or research backend was called.

## Live fixture receipts

- TUI caller `w8:p1` in `goal-driven-agent-pi-tdd`. Caller JSON SHA-256 `7e9d9ecea4cc34269f8eafc8d0c6906d72278dac2ae429063ddf230bdcb1efd0`.
- Herdr created linked worktree `worker-smoke`, base `0297bbe453924728dea3bc8fc1680c57f72436c1`, workspace `wA`, initial shell pane `wA:p1`. `worktree_created` JSON SHA-256 `29990399a29839670e27179ed4ecdbabf84c4a379029f6e24f901941423dda15`. It is a clean checkout with a deterministic Python acceptance test. This receipt covers worktree creation.
- Native API schema SHA-256 `6a1b2744085ba596b1f8199ebd5fea883ce831e6aed6326f97e7dfdb0fc5c247`. Protocol 22 advertises no versioned command lookup. The registered receiver must supply the missing atomic and durable capabilities before a real assignment.
