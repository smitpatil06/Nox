# Nox v0.1 build log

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
