# Nox v0.1 build log

## Phase 7 — verified live recovery release evidence

- Earlier Tirion-environment live verification was blocked because `ollama list` could not connect to an Ollama server. No offline inference was substituted. Fedora later confirmed Ollama and `qwen2.5-coder:3b` available.
- The host initially exposed a harness expectation mismatch: the configured model name `qwen2.5-coder:3b` is persisted as provider-qualified `ollama/qwen2.5-coder:3b`. The harness was corrected to check provider and model identities strictly.
- A subsequent live response cited `DIFF-01` alone. The v0.1 evidence contract allows valid, nonempty, unique references to any supplied evidence; it does not require a category. The harness now validates both boundary-observation evidence records, the actual adjacent diff/hunks, evidence metadata, and all returned reference membership/uniqueness without fabricating citations. A valid diff-only citation remains acceptable.
- Final requested checks on the harness changes: `pnpm typecheck` passed; `pnpm test` passed 46/46 (0 failed). No live harness was run inside Tirion.
- Fedora host execution for run `live_recovery_6a82721d-f372-43b8-b5de-0da9a159cc1b` tested source commit `b93de5e6ecfa0096414f38d261dfdd537f9a2492`. The host log reports PASS/exit 0, direct owned-child `SIGKILL`, five saved observations before termination, seven after recovery, seven distinct completed SHA/slot pairs, zero duplicate pairs, `fresh-live` diagnosis using `ollama/qwen2.5-coder:3b`, one diagnosis attempt, and final `COMPLETED` state. Repeated continuation left events, diagnosis, timestamp, attempt count and completed observations unchanged.
- Read-only local verification confirmed the 18 SQLite events match `events.jsonl` (7 launches, 7 observations), the C5/C6 boundary, workflow diagnosis digest, and report/summary/diagnosis agreement. Reviewed release copies and recovery details are in `examples/live-recovery/`; the source/release artifact hashes and formatting distinctions are documented there. Existing `examples/live-investigation/` was preserved. Host-reported durations: 3587 ms to termination, 6908 ms recovery, 2328 ms repeated continuation, 12995 ms harness duration; host separately reported 14032 ms terminal wall time.
- Omega emitted `OMEGA_WORKFLOW_TOOL_JOURNAL_ABSENT` on the host. Application-owned SQLite/JSONL records and saved artifacts supported this tested recovery, but there is no universal exactly-once guarantee. The fixture is trusted synthetic `double.mjs`; Scout/Investigator are scripted; live model diagnosis remains a hypothesis. The temporary harness is retained as a reproducible verification utility.


## Final live recovery verification attempt

- Checkout: `atharva/live-recovery` at `b93de5e6ecfa0096414f38d261dfdd537f9a2492`, matching `origin/release/v0.1`; required ancestor `42fab0fc239aaf7d8506e074c68e331f9715d41c` is present. Worktree was clean before this documentation update.
- Baseline run here: `pnpm typecheck` exited 0; `pnpm test` exited 0 with 46 passed and 0 failed, including the direct-Node integrated SIGKILL recovery test.
- Live Ollama check: `ollama list` exited 1 with `could not connect to ollama server, run 'ollama serve' to start it`. No live model availability was established. In accordance with the task, no offline substitute was used, and no new fixture, run, or release evidence was created. No files in `examples/` or existing run evidence were changed.
- Live post-recovery inference, copied evidence artifacts, repeated live continuation, and release recommendation remain unverified. This is an execution-environment blocker, not a passing live verification. Omega's tool-journal warning/limitation remains as documented below; no exactly-once claim is made.


## Starting point

The inspected branch was `smit/orchestration` at `c2fb134` with an existing package-name edit. The original `test:nox` selects only the investigation suite. The two original suites contain 28 cases by inspection; this is not a passing test result. The earlier audit's typecheck predates these edits.

## Durable single-run orchestration

- Preserved the investigation journal, fingerprint checks, original CLI operations and Atharva's `diagnoseRun` implementation. Used installed `@future-agi/omega-core` 1.4.2 and Node SQLite, without adding packages.
- Added native Omega tool steps for investigation and conditional diagnosis, synchronous graph checkpoints and an exclusive per-ID workflow lock. The outer state tracks PENDING → INVESTIGATING → INVESTIGATED → DIAGNOSING (supported only) → REPORTING → COMPLETED, INCONCLUSIVE or DEGRADED. Permanent evidence refusals stop processing; FAILED is not automatically retried.
- Provider errors and timeouts have a three-attempt budget. Missing configuration, invalid output and invalid evidence are not automatically retried. Explicit provider recovery starts a new diagnosis budget without measuring the range again.
- Added separate deterministic and model sections in the Markdown and JSON reports. The model is never authorized to apply the proposed repair. Reports use saved times and distinguish cache reuse from new inference.

## Integrated recovery verification — release/v0.1 at d7056ef plus this patch

Required ancestor `42fab0fc239aaf7d8506e074c68e331f9715d41c` confirmed. Node 26.13.0, pnpm 11.22.0. The prior harness targeted pnpm, not the workflow. Also, only `start` forwarded the midpoint pause. `run` now forwards that explicit opt-in to the existing post-save pause. No checkpoint or investigation algorithm was changed.

Standalone drill `0bcc9515-a76d-4f5d-9dfb-8ba5c09d8604`: the owned Node child exited with signal `SIGKILL`, no exit code. `INVESTIGATING` persisted with five completed observations and no pending probe. Both locks were held before and available after termination. `continue` retained the Omega input step, recorded `resumed` and `investigation_resumed` plus a journal `resumed`, preserved the evidence prefix, and reached seven observations. Offline diagnosis was unavailable (`DEGRADED`). The second `continue` left workflow state, journal events, diagnosis and both reports unchanged.

Read-only SQLite events matched the raw JSONL. Standalone launch order and slots (full SHA, no attempt in the grouping key):

```text
C1 d87e8b43ab66f85a1f9ec69db1b4d3d3653158cb 1,2
C9 fc4da4c1a23ca986abfc6ab32878eea02a8074e5 1,2
C5 476756cba42cc6222c64369e77516ce50892730f 1
C7 c85a9d4db91439d654c8e1013b02f1ac2f960328 1
C6 b726b8086fbd0d220e6ddf14794bd217114af610 1
```

Five distinct revisions, seven distinct SHA/slot pairs, zero duplicate pairs. C5 passed and C6 was first supported bad. The previous two-SHA observation did not reproduce; its cause is unknown. The full suite independently repeated the drill (`662ea0ef-ef86-467d-889d-3608e29617db`) with the same sequence on a fresh fixture.

| Command (model unset for tests) | Passed | Failed | Exit |
| --- | ---: | ---: | ---: |
| `pnpm typecheck` | typecheck passed | 0 | 0 |
| `pnpm exec tsx --test scripts/recovery.test.ts` | 1 | 0 | 0 |
| `pnpm test:nox` | 6 | 0 | 0 |
| `pnpm test:orchestration` | 13 | 0 | 0 |
| `pnpm test` | 46 | 0 | 0 |

Omega Core 1.4.2 emitted `OMEGA_WORKFLOW_TOOL_JOURNAL_ABSENT` because no durable tool journal was resolved. Either unfinished tool (`investigate`, `diagnose`) can re-enter. The SQLite observations, saved verdict, diagnosis state and validated cache protect completed work, not an unrecorded effect. Next milestone: evaluate `AgentWorkflowRunner`'s `journal` with a stable per-run identity and `FileOmegaDurableTaskJournalStore` or `SqliteOmegaDurableTaskJournalStore`. Reconcile indeterminate started records with application checkpoints first: Omega can refuse a non-idempotent tool after a crash, while read-only/idempotent tools may run again. Test those windows before changing policy. No exactly-once guarantee, live inference test or release promotion here.

## Original implementation handoff (before verification)

Install with `pnpm install --frozen-lockfile`. See README for fixture setup, offline `pnpm nox run`, `NOX_OLLAMA_MODEL` configuration, `continue`, `retry-diagnosis` and `report`. Preserve the fixture and private run state for recovery.

Run `pnpm typecheck` and `pnpm test` when verification is authorized. `pnpm test:orchestration` isolates the new controlled-clock and injected-provider cases, including interrupted workflow recovery, artifact reuse, ownership, retry bounds, invalid evidence and repeatable reports. The original investigation suite separately includes a real child-process SIGKILL drill.

Implementation handoff only: no post-change tests, typecheck, live Ollama run, release checks or overnight execution performed. No simulated uptime or fabricated run evidence. This milestone does not add scheduling, general repository adapters, repair, infrastructure or UI. The local target and manual restart limitations remain.

AI disclosure: Tirion assisted with source inspection, design, TypeScript implementation, tests and documentation; controlled test providers are not live inference evidence.
