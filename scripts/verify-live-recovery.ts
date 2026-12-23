import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { fixture } from './fixture.js';
import { git, target } from './target.js';

const model = 'qwen2.5-coder:3b';
const expectedIdentity = `ollama/${model}`;
const timeoutMs = '120000';
const ollamaUrl = process.env.OLLAMA_URL ?? 'http://127.0.0.1:11434';
const started = Date.now();
const root = process.cwd();
const cli = new URL('./nox.ts', import.meta.url).pathname;
const nodeArgs = ['--import', import.meta.resolve('tsx'), cli];

function requireNoxRoot() {
  assert.ok(existsSync(join(root, 'package.json')), `No package.json in ${root}`);
  assert.ok(existsSync(join(root, 'scripts', 'nox.ts')), `No scripts/nox.ts in ${root}`);
  assert.equal(resolve(cli), resolve(root, 'scripts', 'nox.ts'), 'Harness must run from the Nox repository root');
}

async function verifyOllama() {
  const response = await fetch(`${ollamaUrl.replace(/\/$/, '')}/api/tags`, {
    signal: AbortSignal.timeout(5_000),
  });
  assert.equal(response.status, 200, `Ollama /api/tags returned HTTP ${response.status}`);
  const body: unknown = await response.json();
  assert.ok(typeof body === 'object' && body !== null && 'models' in body && Array.isArray(body.models),
    'Ollama /api/tags response has no models array');
  const names = body.models.map((item: unknown) => {
    assert.ok(typeof item === 'object' && item !== null && 'name' in item && typeof item.name === 'string',
      'Malformed Ollama model entry');
    return item.name as string;
  });
  assert.ok(names.includes(model), `Required model ${model} is absent; installed models: ${names.join(', ') || '(none)'}`);
  return names;
}

type JournalEvent = { kind: string; sha?: string; slot?: number; attempt?: number };
function readEvidence(dir: string) {
  const db = new DatabaseSync(join(dir, 'journal.sqlite'), { readOnly: true });
  try {
    const rows = db.prepare('SELECT event, state FROM steps ORDER BY rowid').all();
    const events = rows.map(row => JSON.parse(String(row.event)) as JournalEvent);
    const jsonl = readFileSync(join(dir, 'events.jsonl'), 'utf8').trim().split('\n')
      .filter(Boolean).map(line => JSON.parse(line) as JournalEvent);
    assert.deepEqual(events, jsonl, 'SQLite event journal and JSONL differ');
    const state = JSON.parse(String(rows.at(-1)?.state));
    const launches = events.filter(event => event.kind === 'launch');
    const observed = events.filter(event => event.kind === 'observed');
    const key = (event: JournalEvent) => `${event.sha}:${event.slot}`;
    assert.deepEqual(launches.map(key), observed.map(key), 'Launches and completed observations disagree');
    assert.deepEqual(state.observations.map(key), observed.map(key), 'Saved state and completed observations disagree');
    return { events, launches, observed, state };
  } finally {
    db.close();
  }
}

function checkLock(path: string, held: boolean) {
  assert.ok(existsSync(path), `Expected ownership lock file ${path}`);
  const db = new DatabaseSync(path);
  try {
    if (held) assert.throws(() => db.exec('BEGIN IMMEDIATE'), /locked|busy/i, `Expected held lock ${path}`);
    else {
      db.exec('BEGIN IMMEDIATE');
      db.exec('ROLLBACK');
    }
  } finally {
    db.close();
  }
}

function safeDiagnosticValue(value: unknown): string {
  if (typeof value === 'string') {
    const safe = value
      .replace(/\b(?:sk-(?:proj-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,})\b/gi, '[REDACTED]')
      .replace(/\b(?:Bearer\s+)[^\s,;]+/gi, 'Bearer [REDACTED]')
      .replace(/(?:\/(?:home|Users|root|tmp|var|etc|opt|mnt|media|run|proc|sys)\/)[^\s"'<>]+/g, '[PATH]')
      .slice(0, 240);
    return JSON.stringify(safe);
  }
  if (value === null || typeof value === 'number' || typeof value === 'boolean' || typeof value === 'undefined')
    return String(value);
  if (Array.isArray(value)) return `<array length=${value.length}>`;
  if (typeof value === 'object') return `<object keys=${Object.keys(value).slice(0, 12).join(',')}>`;
  return `<${typeof value}>`;
}

function failureLocation(error: unknown): string {
  if (!(error instanceof Error)) return 'unknown location';
  const match = error.stack?.match(/verify-live-recovery\.ts:(\d+):\d+/);
  return match ? `scripts/verify-live-recovery.ts:${match[1]}` : 'unknown location';
}

function launch(args: string[], env: NodeJS.ProcessEnv) {
  return spawn(process.execPath, [...nodeArgs, ...args], {
    cwd: root,
    shell: false,
    env,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
}

async function main() {
  requireNoxRoot();
  const models = await verifyOllama();
  const { repo, good, bad, commits } = fixture();
  const id = `live_recovery_${randomUUID()}`;
  const runDir = join(root, 'runs', id);
  const workflowBase = join(root, 'runs', '.workflows', id);
  const workflowPath = `${workflowBase}.json`;
  const lockPaths = [`${workflowBase}.sqlite`, join(runDir, 'owner.sqlite')];
  const workflow = () => JSON.parse(readFileSync(workflowPath, 'utf8'));
  const read = (name: string) => readFileSync(join(runDir, name), 'utf8');
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NOX_OLLAMA_MODEL: model,
    NOX_DIAGNOSIS_TIMEOUT_MS: timeoutMs,
    NOX_PAUSE_AFTER_MIDPOINT: '1',
  };
  const expected = [0, 0, 8, 8, 4, 6, 5].map(index => commits[index]);
  const child = launch(['run', id, repo, good, bad], env);
  const exited = once(child, 'exit');
  const lines = createInterface({ input: child.stdout });
  const runStarted = Date.now();
  let confirmedKill = false;
  let killElapsedMs: number | undefined;
  let before: ReturnType<typeof readEvidence> | undefined;
  let initialWorkflow: ReturnType<typeof workflow> | undefined;

  try {
    const [readyLine] = await Promise.race([
      once(lines, 'line', { signal: AbortSignal.timeout(30_000) }),
      exited.then(() => { throw new Error('Workflow exited before saving the five-observation midpoint'); }),
    ]);
    assert.equal(readyLine, `Saved midpoint; SIGKILL PID ${child.pid}`, 'Pause line did not identify the owned child');
    assert.equal(child.exitCode, null, 'Workflow child exited before the pause assertion');
    assert.equal(child.signalCode, null, 'Workflow child received a signal before the pause assertion');
    assert.ok(child.pid && Number.isInteger(child.pid), 'Owned workflow child has no PID');

    initialWorkflow = workflow();
    assert.equal(initialWorkflow.state, 'INVESTIGATING', 'Paused workflow must remain nonterminal');
    assert.equal(initialWorkflow.completedAt, undefined, 'Paused workflow must not have a completion timestamp');
    assert.equal(initialWorkflow.verdict, undefined, 'Outer workflow must not yet have a verdict');
    assert.ok(initialWorkflow.checkpoint, 'Durable Omega workflow checkpoint is absent');
    assert.ok(initialWorkflow.checkpoint.nextNodeIds.includes('investigate'), 'Checkpoint does not retain investigation step');
    before = readEvidence(runDir);
    assert.deepEqual(before.launches.map(event => event.sha), expected.slice(0, 5), 'Unexpected first five launches');
    assert.deepEqual(before.observed.map(event => event.sha), expected.slice(0, 5), 'Expected five completed observations');
    assert.equal(before.state.observations.length, 5);
    assert.equal(before.state.pending, undefined, 'Midpoint should have no pending probe');
    for (const path of lockPaths) checkLock(path, true);

    assert.equal(child.kill('SIGKILL'), true, 'Could not signal directly owned workflow child');
    const [exitCode, signal] = await exited;
    assert.equal(exitCode, null, 'SIGKILL child unexpectedly has an exit code');
    assert.equal(signal, 'SIGKILL', 'Owned workflow child did not terminate by SIGKILL');
    confirmedKill = true;
    killElapsedMs = Date.now() - runStarted;
    assert.deepEqual(readEvidence(runDir), before, 'Evidence changed after child termination');
    for (const path of lockPaths) checkLock(path, false);
    const savedBeforeResume = workflow();
    assert.equal(savedBeforeResume.state, 'INVESTIGATING');
    assert.ok(savedBeforeResume.checkpoint);

    const resumeEnv = { ...env };
    delete resumeEnv.NOX_PAUSE_AFTER_MIDPOINT;
    const resumeStarted = Date.now();
    const continuation = launch(['continue', id], resumeEnv);
    let continueOutput = '';
    continuation.stdout.setEncoding('utf8');
    continuation.stdout.on('data', chunk => { continueOutput += chunk; });
    let firstClose: [number | null, NodeJS.Signals | null];
    try {
      firstClose = await once(continuation, 'close', { signal: AbortSignal.timeout(390_000) }) as
        [number | null, NodeJS.Signals | null];
    } catch (error) {
      if (continuation.exitCode === null && continuation.signalCode === null) continuation.kill('SIGKILL');
      throw error;
    }
    assert.deepEqual(firstClose, [0, null], `Integrated continue failed: ${continueOutput}`);
    assert.equal(continueOutput.trim(), `${id} COMPLETED`, 'Integrated continuation did not complete live diagnosis');
    const resumeDurationMs = Date.now() - resumeStarted;

    const finalWorkflow = workflow();
    const finalEvidence = readEvidence(runDir);
    assert.equal(finalWorkflow.state, 'COMPLETED');
    assert.ok(finalWorkflow.checkpoint.completedNodeIds.includes('diagnose'), 'Diagnosis checkpoint node is incomplete');
    assert.deepEqual(finalEvidence.events.slice(0, before.events.length), before.events, 'Saved journal prefix changed');
    assert.deepEqual(finalEvidence.state.observations.slice(0, 5), before.state.observations, 'Original observations changed');
    assert.equal(finalEvidence.observed.length, 7, 'Expected seven completed probe observations');
    assert.deepEqual(finalEvidence.observed.map(event => event.sha), expected, 'Unexpected final bisection sequence');
    assert.deepEqual(finalEvidence.observed.map(event => event.slot), [1, 2, 1, 2, 1, 1, 1]);
    const pairKeys = finalEvidence.observed.map(event => `${event.sha}:${event.slot}`);
    assert.equal(new Set(pairKeys).size, pairKeys.length, 'Duplicate completed SHA/slot pair');
    assert.equal(new Set(finalEvidence.launches.map(event => `${event.sha}:${event.slot}`)).size,
      finalEvidence.launches.length, 'Duplicate launch SHA/slot pair');
    assert.equal(finalEvidence.launches.length, 7);
    assert.deepEqual(finalWorkflow.verdict, {
      status: 'supported', lastGood: commits[4], firstBad: commits[5],
    }, 'Incorrect adjacent regression boundary');
    assert.equal(finalWorkflow.verdict.lastGood, commits[4]);
    assert.equal(finalWorkflow.verdict.firstBad, commits[5]);
    assert.equal(finalWorkflow.diagnosis.status, 'fresh-live');
    assert.equal(finalWorkflow.diagnosis.reused, false);
    assert.equal(finalWorkflow.attempts, 1, 'Expected one successful diagnosis attempt');

    const diagnosisRaw = read('diagnosis.json');
    const diagnosis = JSON.parse(diagnosisRaw);
    assert.equal(diagnosis.status, 'diagnosed');
    assert.equal(diagnosis.inference, 'live', 'Diagnosis must be genuine live inference');
    assert.equal(diagnosis.reused, undefined, 'Artifact does not encode reuse; workflow must report reused=false');
    assert.equal(diagnosis.runId, id);
    assert.equal(diagnosis.providerId, expectedIdentity);
    assert.equal(diagnosis.modelId, expectedIdentity);
    assert.equal(diagnosis.lastGood, commits[4]);
    assert.equal(diagnosis.firstBad, commits[5]);
    assert.equal(finalWorkflow.diagnosis.digest,
      createHash('sha256').update(diagnosisRaw).digest('hex'), 'Workflow diagnosis digest mismatch');
    const measuredGood = finalEvidence.state.observations.find((observation: {sha: string; outcome: string}) =>
      observation.sha === finalWorkflow.verdict.lastGood && observation.outcome === 'pass');
    const measuredBad = finalEvidence.state.observations.find((observation: {sha: string; outcome: string}) =>
      observation.sha === finalWorkflow.verdict.firstBad && observation.outcome === target);
    assert.ok(measuredGood, 'Last-good observation is absent from the saved investigation');
    assert.ok(measuredBad, 'First-bad observation is absent from the saved investigation');

    const actualDiff = git(finalWorkflow.input.repo, '-c', 'diff.external=', 'diff', '--no-ext-diff', '--no-textconv',
      '--no-renames', '--unified=3', finalWorkflow.verdict.lastGood, finalWorkflow.verdict.firstBad, '--', 'double.mjs');
    assert.equal(diagnosis.diff, actualDiff, 'Diagnosis diff differs from the verified adjacent commit diff');
    const headers = [...actualDiff.matchAll(/^@@ [^\\n]+$/gm)];
    assert.ok(headers.length > 0, 'Verified adjacent diff has no hunks');
    const expectedEvidence = [
      { id: 'OBS-LAST-GOOD', kind: 'observation', summary: 'Verified probe passed on the measured lastGood commit.' },
      { id: 'OBS-FIRST-BAD', kind: 'observation',
        summary: `Verified probe failed on the measured firstBad commit: ${target}` },
      ...headers.map((header, index) => {
        assert.notEqual(header.index, undefined, 'Diff hunk has no source offset');
        const start = header.index as number;
        const end = headers[index + 1]?.index ?? actualDiff.length;
        return { id: `DIFF-${String(index + 1).padStart(2, '0')}`, kind: 'diff-hunk',
          summary: actualDiff.slice(start, end).trim() };
      }),
    ];
    assert.deepEqual(diagnosis.evidence, expectedEvidence,
      'Evidence metadata differs from measured boundary observations or verified diff hunks');
    const evidenceIds = new Set(diagnosis.evidence.map((entry: {id: string}) => entry.id));
    assert.equal(evidenceIds.size, diagnosis.evidence.length, 'Supplied evidence IDs must be unique');
    assert.ok(Array.isArray(diagnosis.supportingEvidenceIds), 'Supporting evidence references must be an array');
    assert.ok(diagnosis.supportingEvidenceIds.length > 0, 'Supporting evidence references must be nonempty');
    assert.ok(diagnosis.supportingEvidenceIds.every((reference: unknown) => typeof reference === 'string'),
      'Every supporting evidence reference must be a string');
    assert.equal(new Set(diagnosis.supportingEvidenceIds).size, diagnosis.supportingEvidenceIds.length,
      'Supporting evidence references must be unique');
    assert.ok(diagnosis.supportingEvidenceIds.every((reference: string) => evidenceIds.has(reference)),
      'Model cited evidence not supplied for this verified investigation and diff');
    const citedEvidence = diagnosis.supportingEvidenceIds.map((reference: string) =>
      diagnosis.evidence.find((entry: {id: string}) => entry.id === reference));
    const observationCitationPresent = citedEvidence.some((entry: {kind: string}) => entry.kind === 'observation');
    const diffCitationPresent = citedEvidence.some((entry: {kind: string}) => entry.kind === 'diff-hunk');

    const summaryRaw = read('summary.json');
    const summary = JSON.parse(summaryRaw);
    assert.equal(summary.id, id);
    assert.equal(summary.state, 'COMPLETED');
    assert.equal(summary.probeExecutions, 7);
    assert.deepEqual(summary.investigation, finalWorkflow.verdict);
    assert.equal(summary.diagnosis.status, 'fresh-live');
    assert.equal(summary.diagnosis.reused, false);
    assert.equal(summary.diagnosis.inference, 'live');
    assert.equal(summary.diagnosis.model, expectedIdentity);
    assert.equal(summary.diagnosis.generatedAt, diagnosis.generatedAt);
    assert.deepEqual(summary.diagnosis.supportingEvidenceIds, diagnosis.supportingEvidenceIds);
    assert.match(read('morning-report.md'), /# Nox .* — COMPLETED/);
    assert.match(read('morning-report.md'), /Diagnosis — model hypothesis/);
    assert.match(read('morning-report.md'), /Status: fresh-live \| Reused: false/);
    assert.match(read('morning-report.md'), new RegExp(model.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    for (const path of lockPaths) checkLock(path, false);

    const beforeRepeat = {
      events: finalEvidence.events,
      diagnosisDigest: finalWorkflow.diagnosis.digest,
      diagnosisGeneratedAt: diagnosis.generatedAt,
      attempts: finalWorkflow.attempts,
      workflowHistory: finalWorkflow.history,
      diagnosisRaw,
      summaryRaw,
      report: read('morning-report.md'),
    };
    const repeatStarted = Date.now();
    const repeat = launch(['continue', id], resumeEnv);
    let repeatOutput = '';
    repeat.stdout.setEncoding('utf8');
    repeat.stdout.on('data', chunk => { repeatOutput += chunk; });
    const repeatClose = await once(repeat, 'close', { signal: AbortSignal.timeout(60_000) }) as
      [number | null, NodeJS.Signals | null];
    assert.deepEqual(repeatClose, [0, null], `Repeated continue failed: ${repeatOutput}`);
    assert.equal(repeatOutput.trim(), `${id} COMPLETED`);
    const repeatDurationMs = Date.now() - repeatStarted;
    const afterRepeatWorkflow = workflow();
    const afterRepeatEvidence = readEvidence(runDir);
    assert.deepEqual(afterRepeatEvidence.events, beforeRepeat.events, 'Repeated continue changed investigation journal');
    assert.equal(afterRepeatWorkflow.diagnosis.digest, beforeRepeat.diagnosisDigest, 'Repeated continue changed diagnosis digest');
    assert.equal(JSON.parse(read('diagnosis.json')).generatedAt, beforeRepeat.diagnosisGeneratedAt,
      'Repeated continue regenerated diagnosis');
    assert.equal(afterRepeatWorkflow.attempts, beforeRepeat.attempts, 'Repeated continue changed retry count');
    assert.deepEqual(afterRepeatWorkflow.history, beforeRepeat.workflowHistory, 'Repeated continue changed workflow history');
    assert.equal(read('diagnosis.json'), beforeRepeat.diagnosisRaw);
    assert.equal(read('summary.json'), beforeRepeat.summaryRaw);
    assert.equal(read('morning-report.md'), beforeRepeat.report);
    for (const path of lockPaths) checkLock(path, false);

    console.log(JSON.stringify({
      result: 'PASS',
      runId: id,
      testedSourceCommit: (await import('node:child_process')).execFileSync('git', ['rev-parse', 'HEAD'], {cwd:root, encoding:'utf8'}).trim(),
      ollama: {url: ollamaUrl, modelAvailable: model, installedModels: models},
      ownedWorkflow: {pid: child.pid, terminationSignal: 'SIGKILL', exitCode: null},
      observationsBeforeKill: before.observed.length,
      observationsAfterRecovery: finalEvidence.observed.length,
      distinctCompletedShaSlotPairs: pairKeys.length,
      duplicateCompletedPairs: 0,
      boundary: {lastGood: finalWorkflow.verdict.lastGood, firstBad: finalWorkflow.verdict.firstBad},
      diagnosis: {classification: finalWorkflow.diagnosis.status, reused: finalWorkflow.diagnosis.reused,
        inference: diagnosis.inference, modelId: diagnosis.modelId,
        supportingEvidenceIds: diagnosis.supportingEvidenceIds,
        observationCitationPresent, diffCitationPresent,
        digest: finalWorkflow.diagnosis.digest, generatedAt: diagnosis.generatedAt, attempts: finalWorkflow.attempts},
      workflow: finalWorkflow.state,
      durationsMs: {total: Date.now()-started, initialRunToKill: killElapsedMs, recovery: resumeDurationMs,
        repeatedContinue: repeatDurationMs},
      checkpoint: {stateBeforeKill: savedBeforeResume.state,
        nextNodeIds: initialWorkflow.checkpoint.nextNodeIds,
        observations: before.state.observations.length},
      artifacts: {runDirectory: runDir, morningReport: join(runDir,'morning-report.md'),
        summary: join(runDir,'summary.json'), diagnosis: join(runDir,'diagnosis.json')},
      repeatedContinue: {eventsUnchanged:true, diagnosisUnchanged:true, generationTimestampUnchanged:true,
        attemptCountUnchanged:true, completedObservationsUnchanged:true},
    }, null, 2));
  } finally {
    lines.close();
    if (!confirmedKill && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await exited;
    }
  }
}

main().catch(error => {
  const details = error as { actual?: unknown; expected?: unknown; operator?: unknown };
  const hasValues = typeof error === 'object' && error !== null &&
    Object.hasOwn(error, 'actual') && Object.hasOwn(error, 'expected');
  console.error(`LIVE RECOVERY VERIFICATION FAILED at ${failureLocation(error)}`);
  if (hasValues) {
    console.error(`Expected: ${safeDiagnosticValue(details.expected)}`);
    console.error(`Actual:   ${safeDiagnosticValue(details.actual)}`);
  } else {
    const name = error instanceof Error ? error.name : typeof error;
    console.error(`Failure type: ${name}`);
  }
  process.exitCode = 1;
});
