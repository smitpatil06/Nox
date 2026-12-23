# Nox v0.1 build log

## Starting point

The inspected branch was `smit/orchestration` at `c2fb134` with an existing package-name edit. The original `test:nox` selects only the investigation suite. The two original suites contain 28 cases by inspection; this is not a passing test result. The earlier audit's typecheck predates these edits.

## Durable single-run orchestration

- Preserved the investigation journal, fingerprint checks, original CLI operations and Atharva's `diagnoseRun` implementation. Used installed `@future-agi/omega-core` 1.4.2 and Node SQLite, without adding packages.
- Added native Omega tool steps for investigation and conditional diagnosis, synchronous graph checkpoints and an exclusive per-ID workflow lock. The outer state tracks PENDING → INVESTIGATING → INVESTIGATED → DIAGNOSING (supported only) → REPORTING → COMPLETED, INCONCLUSIVE or DEGRADED. Permanent evidence refusals stop processing; FAILED is not automatically retried.
- Provider errors and timeouts have a three-attempt budget. Missing configuration, invalid output and invalid evidence are not automatically retried. Explicit provider recovery starts a new diagnosis budget without measuring the range again.
- Added separate deterministic and model sections in the Markdown and JSON reports. The model is never authorized to apply the proposed repair. Reports use saved times and distinguish cache reuse from new inference.

## Reproduction and verification handoff

Install with `pnpm install --frozen-lockfile`. See README for fixture setup, offline `pnpm nox run`, `NOX_OLLAMA_MODEL` configuration, `continue`, `retry-diagnosis` and `report`. Preserve the fixture and private run state for recovery.

Run `pnpm typecheck` and `pnpm test` when verification is authorized. `pnpm test:orchestration` isolates the new controlled-clock and injected-provider cases, including interrupted workflow recovery, artifact reuse, ownership, retry bounds, invalid evidence and repeatable reports. The original investigation suite separately includes a real child-process SIGKILL drill.

Implementation handoff only: no post-change tests, typecheck, live Ollama run, release checks or overnight execution performed. No simulated uptime or fabricated run evidence. This milestone does not add scheduling, general repository adapters, repair, infrastructure or UI. The local target and manual restart limitations remain.

AI disclosure: Tirion assisted with source inspection, design, TypeScript implementation, tests and documentation; controlled test providers are not live inference evidence.
