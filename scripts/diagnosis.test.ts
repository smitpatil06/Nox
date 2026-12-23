import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test, { type TestContext } from 'node:test';
import type { ModelProvider } from '@future-agi/omega-core';
import { diagnoseRun, DiagnosisError, type DiagnosisArtifact, type DiagnosisAttempt } from './diagnosis.js';
import { fixture } from './fixture.js';
import { investigate } from './investigate.js';

type Setup = ReturnType<typeof setup>;

function setup(t: TestContext) {
  const input = fixture();
  const temporary = mkdtempSync(join(tmpdir(), 'nox-diagnosis-'));
  const root = join(temporary, 'runs');
  mkdirSync(root);
  t.after(() => {
    rmSync(temporary, { recursive: true, force: true });
    rmSync(input.repo, { recursive: true, force: true });
  });
  return { input, temporary, root, dir: join(root, 'job') };
}

const validModelReply = JSON.stringify({
  rootCauseHypothesis: 'The multiplier changed from two to three.',
  supportingEvidenceIds: ['OBS-LAST-GOOD', 'OBS-FIRST-BAD', 'DIFF-01'],
  repairRecommendation: 'Restore the intended multiplier and add a focused regression check.',
  decision: 'repair',
});

function provider(reply: string | (() => Promise<string>), id = 'diagnosis-test-provider', requestModel?: string): ModelProvider {
  return {
    id,
    ...(requestModel ? { requestModel } : {}),
    supports: ['text'],
    async generate() {
      if (typeof reply === 'string') return { content: reply };
      return { content: await reply() };
    },
  };
}

async function completed(t: TestContext): Promise<Setup> {
  const value = setup(t);
  const verdict = await investigate('job', {
    repo: value.input.repo,
    good: value.input.good,
    bad: value.input.bad,
  }, value.root);
  assert.equal(verdict.status, 'supported');
  return value;
}

function assertDiagnosisError(error: unknown, code: string): boolean {
  return error instanceof DiagnosisError && error.code === code;
}

async function diagnoseWithReply(t: TestContext, reply: string): Promise<DiagnosisAttempt> {
  const value = await completed(t);
  return diagnoseRun('job', { root: value.root, provider: provider(reply) });
}

test('valid diagnosis includes verified adjacent diff and preserves checkpoint and verdict', async t => {
  const value = await completed(t);
  const journalPath = join(value.dir, 'journal.sqlite');
  const eventsPath = join(value.dir, 'events.jsonl');
  const journalBefore = readFileSync(journalPath);
  const eventsBefore = readFileSync(eventsPath);
  const result = await diagnoseRun('job', { root: value.root, provider: provider(validModelReply) });
  assert.equal(result.status, 'diagnosed');
  if (result.status !== 'diagnosed') return;
  assert.equal(result.reused, false);
  assert.equal(result.diagnosis.inference, 'injected-test-provider');
  assert.equal(result.diagnosis.lastGood, value.input.commits[4]);
  assert.equal(result.diagnosis.firstBad, value.input.commits[5]);
  assert.equal(result.diagnosis.expectedBehavior, 'double(4) should return 8.');
  assert.match(result.diagnosis.observedBehavior, /expected 8 got 12/);
  assert.match(result.diagnosis.diff, /-export const double = n => n \* 2;/);
  assert.match(result.diagnosis.diff, /\+export const double = n => n \* 3;/);
  assert.deepEqual(result.diagnosis.supportingEvidenceIds, ['OBS-LAST-GOOD', 'OBS-FIRST-BAD', 'DIFF-01']);
  assert.equal(result.diagnosis.providerId, 'diagnosis-test-provider');
  assert.ok(result.diagnosis.generatedAt);
  assert.deepEqual(readFileSync(journalPath), journalBefore);
  assert.deepEqual(readFileSync(eventsPath), eventsBefore);
  const saved = JSON.parse(readFileSync(join(value.dir, 'diagnosis.json'), 'utf8')) as DiagnosisArtifact;
  assert.deepEqual(saved, result.diagnosis);
});

test('malformed JSON is rejected without persisting the response', async t => {
  const value = await completed(t);
  const result = await diagnoseRun('job', { root: value.root, provider: provider('not json and not a diagnosis') });
  assert.equal(result.status, 'failed');
  if (result.status !== 'failed') return;
  assert.equal(result.reason, 'invalid-model-json');
  const saved = readFileSync(join(value.dir, 'diagnosis.json'), 'utf8');
  assert.doesNotMatch(saved, /not json and not a diagnosis/);
});

test('unsupported evidence IDs are rejected', async t => {
  const reply = JSON.stringify({
    rootCauseHypothesis: 'A change occurred.',
    supportingEvidenceIds: ['OBS-UNKNOWN'],
    repairRecommendation: 'Review the multiplier.',
    decision: 'escalate',
  });
  const result = await diagnoseWithReply(t, reply);
  assert.equal(result.status, 'failed');
  if (result.status === 'failed') assert.equal(result.reason, 'invalid-evidence-reference');
});

test('invented commit references are rejected', async t => {
  const reply = JSON.stringify({
    rootCauseHypothesis: 'The change is from commit deadbeef1234567.',
    supportingEvidenceIds: ['DIFF-01'],
    repairRecommendation: 'Review the diff.',
    decision: 'escalate',
  });
  const result = await diagnoseWithReply(t, reply);
  assert.equal(result.status, 'failed');
  if (result.status === 'failed') assert.equal(result.reason, 'invented-commit-reference');
});

test('missing provider configuration returns unavailable without inference', async t => {
  const value = await completed(t);
  const result = await diagnoseRun('job', { root: value.root, env: {} });
  assert.equal(result.status, 'unavailable');
  if (result.status === 'unavailable') assert.match(result.reason, /NOX_OLLAMA_MODEL/);
  assert.equal(JSON.parse(readFileSync(join(value.dir, 'diagnosis.json'), 'utf8')).status, 'unavailable');
});

test('provider timeout is bounded and returned as a controlled failure', async t => {
  const value = await completed(t);
  const hanging: ModelProvider = {
    id: 'hanging-test-provider',
    supports: ['text'],
    async generate() { return await new Promise(() => {}); },
  };
  const result = await diagnoseRun('job', { root: value.root, provider: hanging, timeoutMs: 10 });
  assert.equal(result.status, 'failed');
  if (result.status === 'failed') assert.equal(result.reason, 'provider-timeout');
});

test('configured diagnosis timeout aligns provider idle and total limits with the application guard', async t => {
  const value = await completed(t);
  let captured: { timeoutMs?: number; totalTimeoutMs?: number } | undefined;
  const result = await diagnoseRun('job', {
    root: value.root,
    env: { NOX_OLLAMA_MODEL: 'test-model', NOX_DIAGNOSIS_TIMEOUT_MS: '200' },
    ollamaProviderFactory: options => {
      captured = options;
      return provider(async () => {
        await new Promise(resolve => setTimeout(resolve, 40));
        return validModelReply;
      }, 'configured-test-provider', options.model);
    },
  });
  assert.deepEqual({ timeoutMs: captured?.timeoutMs, totalTimeoutMs: captured?.totalTimeoutMs },
    { timeoutMs: 200, totalTimeoutMs: 200 });
  assert.equal(result.status, 'diagnosed');
});

test('local inference default timeout is 120 seconds', async t => {
  const value = await completed(t);
  let captured: { timeoutMs?: number; totalTimeoutMs?: number } | undefined;
  const result = await diagnoseRun('job', {
    root: value.root,
    env: { NOX_OLLAMA_MODEL: 'test-model' },
    ollamaProviderFactory: options => {
      captured = options;
      return provider(validModelReply, 'default-timeout-provider', options.model);
    },
  });
  assert.deepEqual({ timeoutMs: captured?.timeoutMs, totalTimeoutMs: captured?.totalTimeoutMs },
    { timeoutMs: 120_000, totalTimeoutMs: 120_000 });
  assert.equal(result.status, 'diagnosed');
});

test('invalid diagnosis timeout values are rejected and release the owner lock', async t => {
  const value = await completed(t);
  let calls = 0;
  const model = provider(async () => { calls++; return validModelReply; });
  for (const timeoutMs of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 600_001]) {
    await assert.rejects(diagnoseRun('job', { root: value.root, provider: model, timeoutMs }),
      error => assertDiagnosisError(error, 'invalid-timeout'));
    const owner = new DatabaseSync(join(value.dir, 'owner.sqlite'));
    owner.exec('BEGIN IMMEDIATE');
    owner.close();
  }
  await assert.rejects(diagnoseRun('job', {
    root: value.root,
    provider: model,
    env: { NOX_DIAGNOSIS_TIMEOUT_MS: '12seconds' },
  }), error => assertDiagnosisError(error, 'invalid-timeout'));
  assert.equal(calls, 0);
});

test('Omega timeout exceptions are classified separately and release the owner lock', async t => {
  const value = await completed(t);
  const model: ModelProvider = {
    id: 'omega-timeout-test-provider',
    supports: ['text'],
    async generate() { throw new DOMException('provider deadline expired', 'TimeoutError'); },
  };
  const result = await diagnoseRun('job', { root: value.root, provider: model });
  assert.equal(result.status, 'failed');
  if (result.status === 'failed') assert.equal(result.reason, 'provider-timeout');
  const owner = new DatabaseSync(join(value.dir, 'owner.sqlite'));
  owner.exec('BEGIN IMMEDIATE');
  owner.close();
});

test('provider exception is returned without leaking provider error text', async t => {
  const value = await completed(t);
  const result = await diagnoseRun('job', {
    root: value.root,
    provider: provider(async () => { throw new Error('private provider response'); }),
  });
  assert.equal(result.status, 'failed');
  if (result.status === 'failed') assert.equal(result.reason, 'provider-error');
  assert.doesNotMatch(readFileSync(join(value.dir, 'diagnosis.json'), 'utf8'), /private provider response/);
});

test('incomplete investigation is rejected', async t => {
  const value = setup(t);
  mkdirSync(value.dir);
  new DatabaseSync(join(value.dir, 'owner.sqlite')).close();
  const db = new DatabaseSync(join(value.dir, 'journal.sqlite'));
  db.exec('CREATE TABLE steps (state TEXT, event TEXT)');
  db.prepare('INSERT INTO steps VALUES (?, ?)').run(JSON.stringify({ id: 'job' }), '{}');
  db.close();
  await assert.rejects(diagnoseRun('job', { root: value.root, provider: provider(validModelReply) }),
    error => assertDiagnosisError(error, 'run-incomplete'));
});

test('inconclusive investigation is rejected', async t => {
  const value = setup(t);
  const verdict = await investigate('job', {
    repo: value.input.repo,
    good: value.input.good,
    bad: value.input.commits[4]!,
  }, value.root);
  assert.deepEqual(verdict, { status: 'inconclusive', reason: 'bad did not reproduce' });
  await assert.rejects(diagnoseRun('job', { root: value.root, provider: provider(validModelReply) }),
    error => assertDiagnosisError(error, 'verdict-not-supported'));
});

test('invalid run IDs and traversal are rejected', async t => {
  const value = await completed(t);
  for (const runId of ['../job', '../../demo01', 'bad/id', '..']) {
    await assert.rejects(diagnoseRun(runId, { root: value.root, provider: provider(validModelReply) }),
      error => assertDiagnosisError(error, 'invalid-run-id'));
  }
});

test('active owner transaction prevents diagnosis race', async t => {
  const value = await completed(t);
  const owner = new DatabaseSync(join(value.dir, 'owner.sqlite'));
  owner.exec('BEGIN IMMEDIATE');
  try {
    await assert.rejects(diagnoseRun('job', { root: value.root, provider: provider(validModelReply) }),
      error => assertDiagnosisError(error, 'run-busy'));
  } finally {
    owner.close();
  }
});

test('mismatched checkpoint pins are rejected as stale', async t => {
  const value = await completed(t);
  const path = join(value.dir, 'journal.sqlite');
  const db = new DatabaseSync(path);
  const row = db.prepare('SELECT rowid, state FROM steps ORDER BY rowid DESC LIMIT 1').get() as { rowid: number; state: string };
  const state = JSON.parse(row.state) as { pins: { probe: string } };
  state.pins.probe = '0'.repeat(64);
  db.prepare('UPDATE steps SET state = ? WHERE rowid = ?').run(JSON.stringify(state), row.rowid);
  db.close();
  await assert.rejects(diagnoseRun('job', { root: value.root, provider: provider(validModelReply) }),
    error => assertDiagnosisError(error, 'stale-evidence'));
});

test('unexpected fields, missing fields and invalid decisions are rejected', async t => {
  const cases = [
    { code: 'invalid-model-shape', value: { ...JSON.parse(validModelReply), extra: true } },
    { code: 'invalid-model-shape', value: { rootCauseHypothesis: 'A multiplier changed.', supportingEvidenceIds: ['DIFF-01'], repairRecommendation: 'Review it.' } },
    { code: 'invalid-decision', value: { ...JSON.parse(validModelReply), decision: 'run command' } },
  ];
  for (const entry of cases) {
    const value = await completed(t);
    const result = await diagnoseRun('job', { root: value.root, provider: provider(JSON.stringify(entry.value)) });
    assert.equal(result.status, 'failed');
    if (result.status === 'failed') assert.equal(result.reason, entry.code);
  }
});

test('successful diagnosis survives unavailable provider and remains separate from current status', async t => {
  const value = await completed(t);
  const first = await diagnoseRun('job', { root: value.root, provider: provider(validModelReply) });
  assert.equal(first.status, 'diagnosed');
  const artifactPath = join(value.dir, 'diagnosis.json');
  const before = readFileSync(artifactPath);
  const unavailable = await diagnoseRun('job', { root: value.root, env: {} });
  assert.equal(unavailable.status, 'unavailable');
  if (unavailable.status === 'unavailable') assert.equal(unavailable.preservedArtifact, 'diagnosis.json');
  assert.deepEqual(readFileSync(artifactPath), before);
});

test('successful diagnosis survives provider failure on a cache miss and releases the owner lock', async t => {
  const value = await completed(t);
  await diagnoseRun('job', { root: value.root, provider: provider(validModelReply, 'provider-one') });
  const artifactPath = join(value.dir, 'diagnosis.json');
  const before = readFileSync(artifactPath);
  const failedAttempt = await diagnoseRun('job', {
    root: value.root,
    provider: provider(async () => { throw new Error('private provider response'); }, 'provider-two'),
  });
  assert.equal(failedAttempt.status, 'failed');
  if (failedAttempt.status === 'failed') {
    assert.equal(failedAttempt.reason, 'provider-error');
    assert.equal(failedAttempt.preservedArtifact, 'diagnosis.json');
  }
  assert.deepEqual(readFileSync(artifactPath), before);
  const owner = new DatabaseSync(join(value.dir, 'owner.sqlite'));
  owner.exec('BEGIN IMMEDIATE');
  owner.close();
});

test('identical requests reuse the diagnosis without a second provider call', async t => {
  const value = await completed(t);
  let calls = 0;
  const model = provider(async () => { calls++; return validModelReply; });
  const first = await diagnoseRun('job', { root: value.root, provider: model });
  const second = await diagnoseRun('job', { root: value.root, provider: model });
  assert.equal(calls, 1);
  assert.equal(first.status, 'diagnosed');
  assert.equal(second.status, 'diagnosed');
  if (first.status === 'diagnosed' && second.status === 'diagnosed') {
    assert.equal(first.reused, false);
    assert.equal(second.reused, true);
    assert.deepEqual(second.diagnosis, first.diagnosis);
  }
  const owner = new DatabaseSync(join(value.dir, 'owner.sqlite'));
  owner.exec('BEGIN IMMEDIATE');
  owner.close();
});

test('changed measured evidence prevents diagnosis reuse', async t => {
  const value = await completed(t);
  let calls = 0;
  const model = provider(async () => { calls++; return validModelReply; });
  const first = await diagnoseRun('job', { root: value.root, provider: model });
  const journal = new DatabaseSync(join(value.dir, 'journal.sqlite'));
  const row = journal.prepare('SELECT rowid, state FROM steps ORDER BY rowid DESC LIMIT 1').get() as { rowid: number; state: string };
  const state = JSON.parse(row.state) as { observations: Array<unknown>; verdict: { lastGood: string } };
  state.observations.push({ sha: state.verdict.lastGood, slot: 2, attempt: 2, outcome: 'pass' });
  journal.prepare('UPDATE steps SET state = ? WHERE rowid = ?').run(JSON.stringify(state), row.rowid);
  journal.close();
  const second = await diagnoseRun('job', { root: value.root, provider: model });
  assert.equal(calls, 2);
  assert.equal(first.status, 'diagnosed');
  assert.equal(second.status, 'diagnosed');
  if (first.status === 'diagnosed' && second.status === 'diagnosed')
    assert.notEqual(second.diagnosis.evidenceFingerprint, first.diagnosis.evidenceFingerprint);
});

test('changed provider or model identity prevents diagnosis reuse', async t => {
  const value = await completed(t);
  let calls = 0;
  const reply = async () => { calls++; return validModelReply; };
  await diagnoseRun('job', { root: value.root, provider: provider(reply, 'provider-one', 'model-one') });
  const changedModel = await diagnoseRun('job', { root: value.root, provider: provider(reply, 'provider-one', 'model-two') });
  const changedProvider = await diagnoseRun('job', { root: value.root, provider: provider(reply, 'provider-two', 'model-two') });
  assert.equal(calls, 3);
  assert.equal(changedModel.status, 'diagnosed');
  assert.equal(changedProvider.status, 'diagnosed');
  if (changedModel.status === 'diagnosed') assert.equal(changedModel.reused, false);
  if (changedProvider.status === 'diagnosed') assert.equal(changedProvider.reused, false);
});

test('injected diagnosis cannot satisfy a live-mode request', async t => {
  const value = await completed(t);
  await diagnoseRun('job', { root: value.root, provider: provider(validModelReply) });
  let calls = 0;
  const live = await diagnoseRun('job', {
    root: value.root,
    env: { NOX_OLLAMA_MODEL: 'test-live-model' },
    ollamaProviderFactory: options => provider(async () => { calls++; return validModelReply; }, 'test-live-provider', options.model),
  });
  assert.equal(calls, 1);
  assert.equal(live.status, 'diagnosed');
  if (live.status === 'diagnosed') {
    assert.equal(live.reused, false);
    assert.equal(live.diagnosis.inference, 'live');
  }
});

test('malformed cached diagnosis is treated as a miss', async t => {
  const value = await completed(t);
  await diagnoseRun('job', { root: value.root, provider: provider(validModelReply) });
  writeFileSync(join(value.dir, 'diagnosis.json'), '{"status":"diagnosed"}\n');
  let calls = 0;
  const result = await diagnoseRun('job', {
    root: value.root,
    provider: provider(async () => { calls++; return validModelReply; }),
  });
  assert.equal(calls, 1);
  assert.equal(result.status, 'diagnosed');
  if (result.status === 'diagnosed') assert.equal(result.reused, false);
});

test('recognizable credentials, private-key markers and local paths are rejected', async t => {
  const unsafe = [
    'Authorization: Bearer abcdefghijklmnopqrstuvwxyz123456',
    '-----BEGIN PRIVATE KEY-----',
    'Read /home/atharva/.ssh/id_rsa before changing the code.',
  ];
  for (const text of unsafe) {
    const value = await completed(t);
    const response = JSON.stringify({
      rootCauseHypothesis: text,
      supportingEvidenceIds: ['DIFF-01'],
      repairRecommendation: 'Review the multiplier.',
      decision: 'escalate',
    });
    const result = await diagnoseRun('job', { root: value.root, provider: provider(response) });
    assert.equal(result.status, 'failed');
    if (result.status === 'failed') assert.equal(result.reason, 'sensitive-output');
    assert.doesNotMatch(readFileSync(join(value.dir, 'diagnosis.json'), 'utf8'), /BEGIN PRIVATE KEY|Authorization: Bearer|\/home\/atharva/);
  }
});

test('checkpoint and deterministic verdict remain unchanged after cached reuse', async t => {
  const value = await completed(t);
  const journalPath = join(value.dir, 'journal.sqlite');
  const eventsPath = join(value.dir, 'events.jsonl');
  const journalBefore = readFileSync(journalPath);
  const eventsBefore = readFileSync(eventsPath);
  const model = provider(validModelReply);
  await diagnoseRun('job', { root: value.root, provider: model });
  const reused = await diagnoseRun('job', { root: value.root, provider: model });
  assert.equal(reused.status, 'diagnosed');
  if (reused.status === 'diagnosed') assert.equal(reused.reused, true);
  assert.deepEqual(readFileSync(journalPath), journalBefore);
  assert.deepEqual(readFileSync(eventsPath), eventsBefore);
});
