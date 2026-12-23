import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { fixture } from './fixture.js';

const cli = fileURLToPath(new URL('./nox.ts', import.meta.url));
const nodeArgs = ['--import', import.meta.resolve('tsx'), cli];
type Event = { kind: string; sha: string; slot: number };

function evidence(dir: string) {
  const db = new DatabaseSync(join(dir, 'journal.sqlite'), { readOnly: true });
  try {
    const rows = db.prepare('SELECT event, state FROM steps ORDER BY rowid').all();
    const events: Event[] = rows.map(row => JSON.parse(String(row.event)));
    const jsonl = readFileSync(join(dir, 'events.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(events, jsonl);
    const state = JSON.parse(String(rows.at(-1)?.state));
    const launches = events.filter(e => e.kind === 'launch');
    const observed = events.filter(e => e.kind === 'observed');
    const key = (e: Event) => `${e.sha}:${e.slot}`; // Never split retries into separate groups.
    assert.deepEqual(launches.map(key), observed.map(key));
    assert.deepEqual(state.observations.map(key), observed.map(key));
    assert.equal(new Set(launches.map(key)).size, launches.length);
    return { events, launches, state };
  } finally { db.close(); }
}

function checkLock(path: string, held: boolean) {
  assert.ok(existsSync(path));
  const db = new DatabaseSync(path);
  try {
    const acquire = () => db.exec('BEGIN IMMEDIATE');
    if (held) assert.throws(acquire, /locked/);
    else { acquire(); db.exec('ROLLBACK'); }
  } finally { db.close(); }
}

test('integrated SIGKILL: restore Omega checkpoint and continue from five durable observations',
  { timeout: 100_000 }, async t => {
    const cwd = mkdtempSync(join(tmpdir(), 'nox-recovery-'));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const { repo, good, bad, commits } = fixture();
    t.after(() => rmSync(repo, { recursive: true, force: true }));
    const id = randomUUID();
    const dir = join(cwd, 'runs', id);
    const base = join(cwd, 'runs', '.workflows', id);
    const workflow = () => JSON.parse(readFileSync(`${base}.json`, 'utf8'));
    const read = (name: string) => readFileSync(join(dir, name), 'utf8');
    const locks = [`${base}.sqlite`, join(dir, 'owner.sqlite')];
    const expected = [0, 0, 8, 8, 4, 6, 5].map(i => commits[i]);
    // Resolve the real CLI and loader above; the isolated cwd owns every run file.
    const env = { NOX_OLLAMA_MODEL: undefined };
    const child = spawn(process.execPath, [...nodeArgs, 'run', id, repo, good, bad], {
      cwd, shell: false, env: { ...env, NOX_PAUSE_AFTER_MIDPOINT: '1' }, stdio: ['ignore', 'pipe', 'inherit']
    });
    const exited = once(child, 'exit');
    const lines = createInterface({ input: child.stdout });
    try {
      const [signal] = await Promise.race([
        once(lines, 'line', { signal: AbortSignal.timeout(30_000) }),
        exited.then(() => { throw new Error('Workflow exited before saving midpoint'); })
      ]);
      assert.equal(signal, `Saved midpoint; SIGKILL PID ${child.pid}`);
      assert.equal(workflow().state, 'INVESTIGATING');
      const paused = evidence(dir);
      assert.deepEqual(paused.launches.map(e => e.sha), expected.slice(0, 5));
      assert.equal(paused.state.observations.length, 5);
      for (const path of locks) checkLock(path, true);
      assert.ok(child.kill('SIGKILL'));
      assert.deepEqual(await exited, [null, 'SIGKILL']);
      assert.deepEqual(evidence(dir), paused);
    } finally {
      lines.close();
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exited;
    }
    for (const path of locks) checkLock(path, false);
    const before = workflow();
    assert.equal(before.state, 'INVESTIGATING');
    assert.equal(before.completedAt, undefined);
    assert.equal(before.verdict, undefined);
    assert.ok(before.checkpoint.nextNodeIds.includes('investigate'));
    const saved = evidence(dir);
    assert.equal(saved.state.verdict, undefined);
    assert.equal(saved.state.pending, undefined);
    assert.ok(!existsSync(join(dir, 'summary.json')));

    async function resume() {
      const continuation = spawn(process.execPath, [...nodeArgs, 'continue', id], {
        cwd, shell: false, env, timeout: 30_000, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'inherit']
      });
      let output = '';
      continuation.stdout.on('data', chunk => { output += chunk; });
      assert.deepEqual(await once(continuation, 'close'), [0, null]);
      assert.equal(output.trim(), `${id} DEGRADED`);
    }
    await resume();
    const after = workflow();
    assert.equal(after.state, 'DEGRADED');
    assert.ok(after.checkpoint.completedNodeIds.includes('diagnose'));
    assert.ok(before.checkpoint.state.steps[0].startedAt);
    assert.deepEqual(after.checkpoint.state.steps[0], before.checkpoint.state.steps[0]);
    const final = evidence(dir);
    assert.deepEqual(final.events.slice(0, saved.events.length), saved.events);
    assert.deepEqual(final.state.observations.slice(0, 5), saved.state.observations);
    assert.deepEqual(final.launches.map(e => e.sha), expected);
    assert.deepEqual(final.launches.map(e => e.slot), [1, 2, 1, 2, 1, 1, 1]);
    assert.equal(new Set(final.launches.map(e => e.sha)).size, 5);
    assert.deepEqual(final.state.verdict, { status: 'supported', lastGood: commits[4], firstBad: commits[5] });
    const summary = JSON.parse(read('summary.json'));
    assert.equal(summary.state, 'DEGRADED');
    assert.equal(summary.probeExecutions, 7);
    assert.deepEqual(summary.investigation, final.state.verdict);
    assert.equal(summary.diagnosis.status, 'unavailable');
    assert.equal(JSON.parse(read('diagnosis.json')).status, 'unavailable');
    assert.match(read('morning-report.md'), /DEGRADED/);
    assert.match(read('morning-report.md'), /unavailable/);
    assert.deepEqual(summary.workflowTimeline.map((e: Event) => e.kind).filter((k: string) => k.endsWith('resumed')),
      ['resumed', 'investigation_resumed']);
    assert.equal(final.events.filter(e => e.kind === 'resumed').length, 1);
    const reports = ['morning-report.md', 'summary.json', 'diagnosis.json'];
    const snapshot = reports.map(read);
    await resume();
    assert.deepEqual(workflow(), after);
    assert.deepEqual(evidence(dir), final);
    assert.deepEqual(reports.map(read), snapshot);
    t.diagnostic(`${id} ${child.signalCode}: ${before.state} (${saved.launches.length}) -> ${after.state} (${final.launches.length})`);
    t.diagnostic(final.launches.map(e => `C${commits.indexOf(e.sha) + 1} ${e.sha}:${e.slot}`).join('\n'));
  });
