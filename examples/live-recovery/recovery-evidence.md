# Integrated live recovery evidence

## Verified execution

- Tested source: `atharva/live-recovery` at `b93de5e6ecfa0096414f38d261dfdd537f9a2492`.
- Run ID: `live_recovery_6a82721d-f372-43b8-b5de-0da9a159cc1b`.
- Purpose: interrupt an integrated Nox investigation after five durably saved probe observations, resume it through the integrated workflow, and verify genuine live diagnosis and repeat continuation.
- Harness result: `PASS`, exit code 0, as reported by the Fedora host. The host verification log records the directly owned workflow child (PID 109530) terminated by `SIGKILL`, with no exit code. Its pre-kill checkpoint state was `INVESTIGATING`, with `investigate` next and five saved observations.

## Recovery and probe evidence

The run's `events.jsonl` agrees with all 18 read-only SQLite journal events. There are seven launches and seven completed observations. The pre-resume prefix contains five launches and five observations; recovery added two of each. Grouped by full SHA and slot (not attempt), the seven completed pairs are:

| Revision | SHA | Slots | Count per pair |
| --- | --- | --- | ---: |
| C1 | `fd1c1b7462f80844479fd20f792a56b15236eae4` | 1, 2 | 1 |
| C9 | `1909120a9287919e12a294ea6edb3b9b2eac3046` | 1, 2 | 1 |
| C5 | `8817070143b36d862932da0395fd4093925960e5` | 1 | 1 |
| C7 | `e8dc66ef4d590020ddae9dbc03f56b2c099df708` | 1 | 1 |
| C6 | `a7391659a8f2a7d013c5e8a537e50984e1fe5710` | 1 | 1 |

Duplicate completed SHA/slot pairs: **0**. The investigation and diagnosis agree on the adjacent boundary: last good `8817070143b36d862932da0395fd4093925960e5` (C5), first bad `a7391659a8f2a7d013c5e8a537e50984e1fe5710` (C6). The completed checkpoint records `input`, `investigate`, `diagnose`, and `final` as completed.

## Live diagnosis and repeat continuation

The diagnosis is classified `fresh-live`, inference `live`, and `reused: false`, using `ollama/qwen2.5-coder:3b` with one diagnosis attempt. Its actual citations are `OBS-FIRST-BAD` and `DIFF-01`; both are present in the supplied evidence. The cited IDs are preserved as generated, not supplemented. The JSON summary and Markdown report agree with the diagnosis artifact and final `COMPLETED` workflow. The workflow diagnosis digest matches the SHA-256 of the diagnosis artifact.

The host harness reports repeated continuation left events, diagnosis, generation timestamp, attempt count, and completed observations unchanged. Durations reported by the harness: initial run to termination **3587 ms**, recovery **6908 ms**, repeated continuation **2328 ms**, total harness duration **12995 ms**. The supplied host result separately reports terminal wall time **14032 ms**.

## Warnings and limitations

The host log includes `OMEGA_WORKFLOW_TOOL_JOURNAL_ABSENT`: Omega does not have a durable per-tool journal, so a tool call may re-enter after resume. Nox's SQLite/JSONL investigation journal and saved workflow/diagnosis artifacts preserved completed observations and the accepted diagnosis in this run. This is evidence for this tested recovery path, **not a universal exactly-once execution guarantee**; an effect without a committed application record or a model response not yet saved can repeat.

The target is a trusted synthetic `double.mjs` fixture and a monotone-regression bisection, not a general repository runner. Scout and Investigator are scripted providers. The live model diagnosis is a model-generated hypothesis, not a verified fact or an executed repair; review it against the measured boundary before acting.

## Provenance and reproduction

The three artifacts in this directory are reviewed copies of the run's `morning-report.md`, `summary.json`, and `diagnosis.json`. They contain no absolute checkout, fixture, or temporary-worktree paths. The Markdown report was normalized to one terminal newline; the summary JSON was reserialized compactly with its fields and values unchanged. The diagnosis artifact is byte-for-byte unchanged. These are formatting-only differences, not semantic sanitization; hashes below distinguish source and release copies:

| Artifact | Run-source SHA-256 | Release-copy SHA-256 |
| --- | --- | --- |
| `morning-report.md` | `26ea332c1735da1e043a5d5a8a4b82147a1985b46f4a6995936cad46c671873d` | `26ea332c1735da1e043a5d5a8a4b82147a1985b46f4a6995936cad46c671873d` |
| `summary.json` | `499c8ffd4ccc765e46a46891c13d13d3b73f6aff42e4df26a43812404bfcf102` | `28e72862d6c3c22fc95ebc3bfab84f7e0ba8d70f23e2e8a189ae50d0b557adc7` |
| `diagnosis.json` | `0f01623acaaeefce19c66dd87967192f282852a2b51d6d097ce51673265d97eb` | `0f01623acaaeefce19c66dd87967192f282852a2b51d6d097ce51673265d97eb` |

The diagnosis file SHA-256 is also the workflow artifact digest. Its internal model-content digest is `d8725772353384952d8a0841582672de1f872a9c7b6eb3fe7fe180490ddb3ec7`; that digest covers canonical model content and is distinct from the file SHA-256.

The host verification log was accessible for this review and confirms the PID, signal, pre-kill checkpoint/count, model identity, assertions, and durations. It is not copied here because it contains private absolute paths. The original run, SQLite database, and host log remain untouched.

On a Fedora/Linux host with Node, pnpm, Ollama running, and `qwen2.5-coder:3b` installed, reproduce with the retained temporary verification utility:

```bash
pnpm exec tsx scripts/verify-live-recovery.ts
```

The harness creates a fresh disposable fixture and unique run ID, checks Ollama, directly owns and SIGKILLs the workflow Node child at the existing midpoint pause, and resumes through the integrated CLI. The run documented here is the actual host result; the command above is a reproduction instruction, not evidence of another execution.

## Remaining limitations

This is one host execution on one synthetic fixture/model. The Omega tool-journal warning remains. Application-owned records support recovery of completed probe and diagnosis work, but there is no global exactly-once guarantee. Model outputs remain advisory.
