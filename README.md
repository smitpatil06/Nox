# Nox

## v0.1 — one durable investigation through diagnosis and reporting

Use Linux, Git, Node 22.13+ with unflagged `node:sqlite`, and pnpm. From the project root:

```bash
pnpm install --frozen-lockfile
pnpm fixture
# Set these three values from the fixture output. Keep that repository for resume/report.
REPO=/absolute/path/to/fixture
GOOD=replace_with_full_good_sha
BAD=replace_with_full_bad_sha
```

### Offline (no inference)

```bash
env -u NOX_OLLAMA_MODEL pnpm nox run local01 "$REPO" "$GOOD" "$BAD"
pnpm nox report local01
```

On a supported boundary with no model configured, expect `DEGRADED` and a partial report, not a fake diagnosis. Scout and Investigator are scripted Omega agents. The probe really executes. Automated tests inject a diagnosis provider and label its results `offline-test`; there is no fallback model in the live CLI.

### Live local diagnosis

Start Ollama separately on the execution host and ensure the model is installed. Check the local model list, then **choose one**: retry the offline run's missing diagnosis or start a fresh investigation with a fresh ID.

```bash
ollama list
export NOX_OLLAMA_MODEL=qwen2.5-coder:3b
pnpm nox retry-diagnosis local01
# Alternative for a new investigation:
pnpm nox run live01 "$REPO" "$GOOD" "$BAD"
```

Only a supported verdict can reach Ollama. A validated, matching artifact is `cached-live`, not a fresh call. `fresh-live` identifies a newly returned live diagnosis. An invalid response is not a diagnosis. The recommendation is advisory; no repair runs. Model and diff evidence in `diagnosis.json` is private.

### Recovery and state ownership

`run` reserves the supplied ID (1–64 ASCII letters, digits, `_` or `-`). Always use the same working directory. A different ID means different work; v0.1 does not deduplicate across IDs. A second owner or duplicate start is refused. For an interrupted managed run, re-export the same model configuration and use:

```bash
pnpm nox continue live01
pnpm nox report live01
cat runs/live01/morning-report.md
cat runs/live01/summary.json
```

`continue` resumes an interrupted graph, or regenerates a terminal report without new inference. `retry-diagnosis` explicitly reopens a provider-degraded result, not an invalid finding. Three provider-error/timeout attempts are allowed per cycle. Missing configuration returns immediately. Existing `start` and `resume` are investigation-only; do not use them to advance managed workflows. For a deterministic interruption demonstration without a real provider, run `pnpm test:orchestration` (interruptions before diagnosis and after artifact persistence). The separate SIGKILL drill below exercises probe-level recovery.

- `runs/.workflows/<id>.json`: private atomic session state, fingerprint, transition history, retry budget and latest Omega `AgentWorkflowRunner` checkpoint. The sibling SQLite file holds only the workflow ownership lock. Omega tools invoke local operations, not model-selected commands.
- `runs/<id>/journal.sqlite`: source of truth for probe observations, pending attempts and the verdict. The outer workflow records the returned verdict to route recovery without probing again. `owner.sqlite` serializes individual operations.
- `runs/<id>/diagnosis.json`: diagnosis-owned atomic artifact and cache. The workflow ties accepted model content to its digest; an older preserved success is not presented as the current failed attempt.
- `morning-report.md` and `summary.json`: regenerable projections of saved results, timestamps, investigation events and recovery history. Elapsed wall time includes interruptions, not proof of active inference. Observations, not launch intents, count as confirmed probe executions.

Keep repository HEAD, checkout cleanliness, probe, environment and run files intact. Changed pins block recovery and report regeneration. A process killed before an inference response is saved can require another call; this is not exactly-once delivery. Restart is manual. The target is still the trusted synthetic fixture described below, not a generic code runner. No scheduler, monitoring, repair, dashboard, or six-hour activity claim is included.

### Tests

```bash
pnpm typecheck
pnpm test:nox
pnpm exec tsx --test scripts/diagnosis.test.ts
pnpm test:orchestration
pnpm test
```

`pnpm test` selects all `scripts/*.test.ts`. Tests do not establish live inference. See `BUILD_LOG.md` for implementation scope and verification status.

AI disclosure: Tirion assisted with the v0.1 orchestration design, implementation, test authoring and documentation. Existing investigation and diagnosis contributions are retained.

## Slice 1: synthetic local regression investigation

Use pnpm (installed 11.22.0), Linux, Git and Node with unflagged `node:sqlite` (22.13+; installed 26.13.0). After prediction review, from this checkout:

```bash
pnpm fixture
# Substitute the printed absolute Repo and full Good and Bad SHAs.
pnpm nox start demo /ABSOLUTE/FIXTURE GOOD_SHA BAD_SHA
pnpm nox resume demo
pnpm test:nox
pnpm typecheck
```

Use a fresh ID per start; resume takes only the ID from the same working directory. See `runs/demo/report.md` and `runs/demo/events.jsonl`. Inconclusive is a completed decision, not a boundary. Rejected inputs and busy runs exit nonzero. Keep local state private: the database contains the canonical repo path. Reports and events use allowlisted fields, never raw source, environment values, stderr or free-form model output.

`pnpm fixture` generates a disposable **synthetic** nine-commit repo in the system temp directory. Commits 1–5 double; 6–9 triple. The external `scripts/probe.mjs` tests `double(4)` for 8; only 12 is the target assertion failure. Two consistent observations per endpoint precede midpoint search. Other values, malformed modules, timeouts and inconsistent repeats cannot establish a boundary. Adjacent observations are reused. First-bad assumes a monotone symptom, not absence of transient earlier regressions.

Use only trusted clean synthetic repositories with trusted local Git configuration, not untrusted code. The runner checks the two-file layout and linear range, disables hooks and Git transports, and uses detached `runs/ID/tree` checkouts. No shell, installs, repo scripts or inherited probe environment. The two-second Node subprocess imports only literal arithmetic modules matching the controlled grammar, from bytes rather than user paths. Resume after crashes before disposing of fixture and run directories.

### Agents and persistence

`@future-agi/omega-core` 1.4.2 supplies `OmegaRuntime` and `ProviderRegistry`. Scout validates preflight facts and hands Investigator the typed symptom and pins. Investigator interprets observations; deterministic checks reject unsupported answers. CLI and tests use a **scripted offline ModelProvider test double**, not live reasoning or scaffold echo. To configure real local inference pass a reviewed in-process text `ModelProvider` to `agents(provider)` in `scripts/investigate.ts`: unique id, `supports: ['text']`, `generate` returning the JSON contract in `scripts/agents.ts`. Bump the environment version before switching. Neither agent gets tools. No cloud or credentials. SDK 1.4.0 exports `runAgent`; memory 1.4.2 exports `FileMemoryStore`. Conversation memory is not the checkpoint store.

Chosen API: Node `DatabaseSync`, synchronous SQLite autocommit (`journal.sqlite`, checkpoint and event in one insert) and `BEGIN IMMEDIATE` on separate `owner.sqlite` for process exclusion. This adapts [cookbook 39](https://github.com/future-agi/omega/blob/v1.0.1/examples/cookbook/39-crash-safe-workflow/index.mjs)'s save-before-advance pattern to dynamic midpoint choices instead of a fixed workflow graph. [Cookbook 41](https://github.com/future-agi/omega/blob/v1.0.1/examples/cookbook/41-nightly-scheduled-agent/index.mjs)'s scheduler and worker are deliberately excluded. Resume rechecks pins, repairs partial JSONL tails from the journal, regenerates the report and reconciles observations before launching work. A launch without a saved result records interruption and retries that read-only slot once; another interruption stops inconclusive.

### Integrated SIGKILL drill (offline, disposable)

```bash
env -u NOX_OLLAMA_MODEL pnpm exec tsx --test scripts/recovery.test.ts
```

The test runner starts Node directly with the resolved `tsx` loader and the real `scripts/nox.ts run` entry point, in a temporary working directory with a fresh nine-commit fixture. Only that child gets `NOX_PAUSE_AFTER_MIDPOINT=1`. This opt-in pauses for up to 60 seconds **after** the fifth observation is saved. The parent waits for the readiness line, checks its PID against the owned child and checks the evidence and locks before sending `SIGKILL`. Do not signal a pnpm launcher: the Node workflow can keep running.

The test awaits the exit signal, checks both ownership locks are released, then runs `node --import tsx scripts/nox.ts continue <id>` twice using the same isolated paths. Expect `INVESTIGATING` with five observations, then `DEGRADED` with seven, a C5/C6 boundary and unavailable diagnosis. The second continuation must not add work. Diagnostics show full launch SHAs and slots from the journal cross-checked with JSONL. Group by **sha and slot**, not attempt or the search bounds. The test cleans up its temporary files. `pnpm test` includes this drill; `pnpm test:orchestration` runs the separate in-process suite.

Omega may warn `OMEGA_WORKFLOW_TOOL_JOURNAL_ABSENT`: a graph checkpoint does not journal individual tool effects. Nox reuses saved probe results, but a probe without a committed observation or inference without a saved response may repeat.

### Manual investigation-only SIGKILL drill (after predictions)

```bash
NOX_PAUSE_AFTER_MIDPOINT=1 pnpm nox start drill /ABSOLUTE/FIXTURE GOOD_SHA BAD_SHA
# In another terminal during the 60-second pause, use the printed Node PID, not pnpm:
kill -KILL PRINTED_PID
jq -r 'select(.kind=="launch") | [.sha,.slot] | @tsv' runs/drill/events.jsonl | sort | uniq -c
pnpm nox resume drill
jq -r 'select(.kind=="launch") | [.sha,.slot] | @tsv' runs/drill/events.jsonl | sort | uniq -c
```

Compare with `observed` rows and an uninterrupted ID. Expected: five launches before the kill, seven total after resume, commit 5 measured only once. Launch rows count intents, not proof of child execution if killed between intent and spawn. These are expectations, not run evidence.

AI tooling disclosure: Claude/ChatGPT for planning; Tirion for implementation and test authoring.

## Original Omega scaffold (separate from Nox)

Generated by `omega init`.

Run it: `npm install && omega dev` (`omega dev` opens Studio in your browser, or prints a link to open).

## Install

```bash
npm install
```



## Run

```bash
npm install
npm start
npm run typecheck
omega validate --spec omega.agent.json --json
omega workflow validate omega.workflow.json --json
```

`omega run` executes the spec against the declarations in `omega.capabilities.json`; `npm start`
runs the same agent through the SDK with the real implementations in `tools.ts`. Replace a stub in
`tools.ts` and delete its entry from `omega.capabilities.json` to move a capability from declared
to implemented.

Model id: `echo`.

## What Was Created

- `omega.agent.json`: portable agent spec for `my-night-shift`.
- `omega.capabilities.json`: declares the tools and skills the spec references, so `omega run` can execute this project. The tools are stubs; they return a receipt marked `stubbed` and never do real work.
- `omega.workflow.json`: executable workflow graph.
- `omega.blueprint.json`: visual Builder graph.
- `omega.eval.json`: first deterministic eval suite.
- `omega.simulation.json`: first operator rehearsal.
- `.omega/first-run.json`: generated first-run proof posture for the model credential and the sandbox.
- `.omega/first-run-evidence.json`: local evidence packet for credential availability and trace/eval/simulation/release receipt refs.
- `.omega/framework/my-night-shift/omega.framework.json`: portable framework bundle with release command plan.
- `quickstart.ts`: runnable local app entrypoint.
- `tools.ts`: generated tool stubs with evidence and approval annotations.
- `skills.ts`: generated skill manifests for every skill the spec declares.
- `scripts/check-scaffold.ts`: release guard that fails while generated tool stubs remain.

The scaffold is generated from the brief, so tools, skills, memory policy, approval flow, sandbox posture, tool contracts, and first proof cases are already shaped around the intended job.

## Release

Needed only before you deploy, not to try the agent. Check what is still missing:

```bash
omega first-run status --json
omega framework check .omega/framework/my-night-shift/omega.framework.json --json
omega framework commands .omega/framework/my-night-shift/omega.framework.json --script
```

After a workflow run, an eval and a simulation, record their ids. Replace `trace_id`, `eval_id`, `simulation_id` and `release_id` with yours; never pass a credential as an id:

```bash
omega first-run evidence --workflow-run trace_id --eval-result eval_id --simulation-result simulation_id --release release_id --json
```

`omega first-run status` lists each deploy check and what is still missing.

## First Run Posture

Score: 91%

- Model Credential: ready. Set the model secret before switching from the echo model to a hosted one.
- Sandbox Posture: ready. Review network, command allowlist, and secret refs before enabling external tools. A local sandbox's shell commands can read files outside the workspace: only macOS shell confinement denies the home directory's credential stores (~/.ssh, ~/.aws, ~/.gnupg, ~/.config/gcloud, ~/.kube, ~/.docker/config.json, ~/.netrc, ~/.git-credentials, ~/.config/gh, ~/.npmrc, ~/.pypirc, ~/.cargo/credentials, ~/.cargo/credentials.toml, ~/.azure, ~/.terraform.d, ~/.config/op, ~/Library/Keychains, ~/.omega, ~/.config/omega, ~/.codex/auth.json, ~/.claude/.credentials.json, ~/.config/anthropic, ~/.config/openai, ~/.vault-token, ~/.pgpass, ~/.config/configstore).
- Trace Path: ready. Run the workflow with streaming enabled and keep the emitted run id for review.
- Proof Gates: ready. Run eval, simulation, and workflow checks before release promotion.
- Release Packet: needs_review. Create a development release only after first-run evidence is captured and .omega/framework/my-night-shift/omega.framework.json passes.

## Lifecycle Workplan

- Create: ready. Spec and workflow validate without blocking first-run issues
- Connect: ready. Credentials, sandbox, and capability authority are reviewable
- Prove: ready. Proof receipts exist or carry reviewed disposition
- Operate: ready. Workflow/run trace receipt exists
- Learn: ready. Learning signals remain supervised or explicitly disabled
- Ship: needs_review. Development release record exists and production promotion remains gated
