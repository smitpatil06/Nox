import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { ModelProvider } from '@future-agi/omega-core';
import { diagnoseRun } from './diagnosis.js';
import { fixture } from './fixture.js';
import { orchestrate, regenerateReport } from './orchestrator.js';
import { git } from './target.js';

const reply = {
  rootCauseHypothesis: 'The multiplier changed from two to three.',
  supportingEvidenceIds: ['OBS-LAST-GOOD', 'OBS-FIRST-BAD', 'DIFF-01'],
  repairRecommendation: 'Restore the intended multiplier and add a regression check.',
  decision: 'repair',
};
const start = '2026-01-10T01:00:00.000Z';
const finish = '2026-01-10T02:00:00.000Z';

function setup(t: TestContext, generate: (attempt: number) => Promise<string> = async () => JSON.stringify(reply)) {
  const { commits, ...input } = fixture();
  const root = mkdtempSync(join(tmpdir(), 'nox-orchestration-'));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(input.repo, { recursive: true, force: true });
  });
  let calls = 0;
  let time = start;
  const provider: ModelProvider = {
    id: 'orchestration-test', supports: ['text'],
    async generate() {
      time = finish;
      return { content: await generate(++calls) };
    },
  };
  const options = { root, provider, env: {}, now: () => new Date(time) };
  const path = (name: string) => join(root, 'job', name);
  const read = (name: string) => readFileSync(path(name), 'utf8');
  const summary = () => JSON.parse(read('summary.json'));
  const launches = () => read('events.jsonl').trim().split('\n').filter(line => JSON.parse(line).kind === 'launch');
  const interrupt = (at: string) => assert.rejects(orchestrate('job', input, {
    ...options, onStage(stage) { if (stage === at) throw new Error('simulated crash'); },
  }), /simulated crash/);
  return { input, commits, options, calls: () => calls, path, read, summary, launches, interrupt };
}

test('supported investigation completes with measured probes and offline diagnosis', async t => {
  const s = setup(t);
  assert.equal((await orchestrate('job', s.input, s.options)).state, 'COMPLETED');
  const summary = s.summary();
  assert.equal(summary.state, 'COMPLETED');
  assert.equal(summary.probeExecutions, 7);
  assert.equal(s.launches().length, 7);
  assert.equal(summary.diagnosis.status, 'offline-test');
  assert.equal(summary.startedAt, start);
  assert.equal(summary.completedAt, finish);
  assert.equal(s.calls(), 1);
  const artifact = JSON.parse(s.read('diagnosis.json'));
  assert.equal(artifact.lastGood, s.commits[4]);
  assert.equal(artifact.firstBad, s.commits[5]);
});

test('inconclusive investigation skips diagnosis', async t => {
  const s = setup(t);
  await orchestrate('job', { ...s.input, bad: s.commits[4] }, s.options);
  assert.equal(s.summary().diagnosis.status, 'skipped');
  assert.equal(s.calls(), 0);
});

test('provider outage preserves investigation; only explicit retry runs diagnosis again', async t => {
  const s = setup(t, async attempt => {
    if (attempt <= 3) throw new Error('provider unavailable');
    return JSON.stringify(reply);
  });
  assert.equal((await orchestrate('job', s.input, s.options)).state, 'DEGRADED');
  const launches = s.launches();
  assert.equal(launches.length, 7);
  assert.equal(s.calls(), 3);
  assert.equal((await orchestrate('job', undefined, s.options)).state, 'DEGRADED');
  assert.equal(s.calls(), 3);
  assert.equal((await orchestrate('job', undefined, { ...s.options, retryDiagnosis: true })).state, 'COMPLETED');
  assert.equal(s.calls(), 4);
  assert.deepEqual(s.launches(), launches);
});

test('existing valid diagnosis is reused without another generation', async t => {
  const s = setup(t);
  await s.interrupt('INVESTIGATED');
  assert.equal((await diagnoseRun('job', s.options)).status, 'diagnosed');
  const artifact = s.read('diagnosis.json');
  assert.equal((await orchestrate('job', undefined, s.options)).state, 'COMPLETED');
  assert.equal(s.summary().diagnosis.reused, true);
  assert.equal(s.summary().diagnosis.status, 'offline-test');
  assert.equal(s.read('diagnosis.json'), artifact);
  assert.equal(s.calls(), 1);
});

test('resume before diagnosis does not launch probes again', async t => {
  const s = setup(t);
  await s.interrupt('INVESTIGATED');
  assert.equal(s.calls(), 0);
  const launches = s.launches();
  assert.equal((await orchestrate('job', undefined, s.options)).state, 'COMPLETED');
  assert.deepEqual(s.launches(), launches);
  assert.equal(s.calls(), 1);
});

test('resume after artifact persistence does not repeat inference', async t => {
  const s = setup(t);
  await s.interrupt('ARTIFACT_SAVED');
  const artifact = s.read('diagnosis.json');
  const launches = s.launches();
  assert.equal(s.calls(), 1);
  assert.equal((await orchestrate('job', undefined, s.options)).state, 'COMPLETED');
  assert.equal(s.calls(), 1);
  assert.equal(s.read('diagnosis.json'), artifact);
  assert.deepEqual(s.launches(), launches);
});

test('a concurrent owner and a duplicate start cannot repeat the workflow', async t => {
  let entered!: () => void;
  let release!: () => void;
  const generating = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const s = setup(t, async attempt => {
    entered();
    if (attempt === 1) await gate;
    return JSON.stringify(reply);
  });
  const owner = orchestrate('job', s.input, s.options);
  try {
    await Promise.race([generating, owner.then(() => assert.fail('provider was not reached'))]);
    await assert.rejects(orchestrate('job', undefined, s.options));
  } finally {
    release();
    await owner;
  }
  await assert.rejects(orchestrate('job', s.input, s.options));
  assert.equal(s.calls(), 1);
  assert.equal(s.launches().length, 7);
});

test('transient provider failures can recover on the third attempt', async t => {
  const s = setup(t, async attempt => {
    if (attempt < 3) throw new Error('transient outage');
    return JSON.stringify(reply);
  });
  assert.equal((await orchestrate('job', s.input, s.options)).state, 'COMPLETED');
  assert.equal(s.calls(), 3);
  assert.equal(s.launches().length, 7);
});

test('morning report and summary regenerate from persisted results without execution', async t => {
  const s = setup(t);
  await orchestrate('job', s.input, s.options);
  const report = s.read('morning-report.md');
  assert.match(report, /COMPLETED/i);
  const summary = s.summary();
  const launches = s.launches();
  rmSync(s.path('morning-report.md'));
  rmSync(s.path('summary.json'));
  regenerateReport('job', s.options.root);
  assert.equal(s.read('morning-report.md'), report);
  assert.deepEqual(s.summary(), summary);
  assert.deepEqual(s.launches(), launches);
  assert.equal(s.calls(), 1);
});

test('invalid evidence degrades immediately without retry or publishing the hypothesis', async t => {
  const s = setup(t, async () => JSON.stringify({ ...reply, supportingEvidenceIds: ['OBS-UNKNOWN'] }));
  assert.equal((await orchestrate('job', s.input, s.options)).state, 'DEGRADED');
  assert.equal(s.calls(), 1);
  assert.ok(!s.read('morning-report.md').includes(reply.rootCauseHypothesis));
});

test('no configured provider produces a useful partial report without pretending to infer', async t => {
  const s = setup(t);
  await orchestrate('job', s.input, { ...s.options, provider: undefined });
  const summary = s.summary();
  assert.equal(summary.state, 'DEGRADED');
  assert.equal(summary.diagnosis.status, 'unavailable');
  assert.equal(summary.investigation.firstBad, s.commits[5]);
  assert.match(s.read('morning-report.md'), /unavailable/);
  assert.equal(s.calls(), 0);
});

test('a conflicting boundary fails permanently before provider invocation', async t => {
  const s = setup(t);
  await s.interrupt('INVESTIGATED');
  const db = new DatabaseSync(s.path('journal.sqlite'));
  try {
    const row = db.prepare('SELECT rowid, state FROM steps ORDER BY rowid DESC LIMIT 1').get()!;
    const checkpoint = JSON.parse(String(row.state));
    checkpoint.hi = checkpoint.lo;
    db.prepare('UPDATE steps SET state = ? WHERE rowid = ?').run(JSON.stringify(checkpoint), row.rowid);
  } finally { db.close(); }
  await assert.rejects(orchestrate('job', undefined, s.options), /boundary-mismatch/);
  assert.equal(s.summary().state, 'FAILED');
  await assert.rejects(orchestrate('job', undefined, { ...s.options, retryDiagnosis: true }));
  assert.equal(s.calls(), 0);
});

test('changed repository pins block resume before inference', async t => {
  const s = setup(t);
  await s.interrupt('INVESTIGATED');
  const launches = s.launches();
  git(s.input.repo, 'checkout', '--detach', s.input.good);
  await assert.rejects(orchestrate('job', undefined, s.options));
  assert.equal(s.calls(), 0);
  assert.deepEqual(s.launches(), launches);
});
