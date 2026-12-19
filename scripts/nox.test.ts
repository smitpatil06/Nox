import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fixture } from './fixture.js';
import { investigate, next } from './investigate.js';
import { git, inspect, target } from './target.js';

function setup(t: TestContext, overrides?: Record<number, string>) {
  const input = fixture(overrides);
  mkdirSync('runs', {recursive:true});
  const dir = mkdtempSync(resolve('runs/test-'));
  const root = join(dir, 'runs');
  t.after(() => {
    rmSync(dir, {recursive:true, force:true});
    rmSync(input.repo, {recursive:true, force:true});
  });
  const events = () => readFileSync(join(root, 'job/events.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  return {input, dir, root, events};
}

test('offline Omega double: adjacent measured boundary, clean checkout and no replay', async t => {
  const {input, root, events} = setup(t);
  const expected = {status:'supported', lastGood:input.commits[4], firstBad:input.commits[5]};
  assert.deepEqual(await investigate('job', input, root), expected);
  assert.deepEqual(await investigate('job', undefined, root), expected);
  assert.deepEqual(events().filter(e => e.kind === 'launch').map(e => e.sha),
    [0,0,8,8,4,6,5].map(i => input.commits[i]));
  assert.equal(git(input.repo, 'rev-parse', 'HEAD'), input.bad);
  assert.equal(git(input.repo, 'status', '--porcelain'), '');
  assert.equal(git(input.repo, 'worktree', 'list').split('\n').length, 1);
});

test('reversed ancestry, non-reproducing bad and failing good', async t => {
  const {input, root} = setup(t);
  assert.throws(() => inspect({...input, good:input.bad, bad:input.good}), /Git operation/);
  assert.deepEqual(await investigate('passing', {...input, bad:input.commits[4]}, root),
    {status:'inconclusive', reason:'bad did not reproduce'});
  assert.deepEqual(await investigate('failing', {...input, good:input.commits[5]}, root),
    {status:'inconclusive', reason:'good did not pass'});
});

for (const [reason, source] of [['unrelated', 'export const double = n => n * 4;\n'], ['build-error', 'not javascript']]) {
  test(`${reason} midpoint cannot move the boundary`, async t => {
    const {input, root, events} = setup(t, {5:source});
    assert.deepEqual(await investigate('job', input, root), {status:'inconclusive', reason});
    assert.equal(events().filter(e => e.kind === 'launch').length, 5);
  });
}

test('timeout and conflicting repeats stop the search', t => {
  const {input} = setup(t);
  const first = {sha:input.good, slot:1, attempt:1, outcome:'pass' as const};
  const base = {id:'job', pins:inspect(input), lo:0, hi:8};
  assert.deepEqual(next({...base, observations:[{...first, outcome:'timeout'}]}), {stop:'timeout'});
  assert.deepEqual(next({...base, observations:[first, {...first, slot:2, outcome:target}]}), {stop:'inconsistent endpoint'});
});

test('SIGKILL after saved midpoint: exclude another owner, refuse changed probe, reuse results', {timeout:45000}, async t => {
  const {input, dir, root, events} = setup(t);
  // Change only a private copy of the allowlisted probe, never the developer file.
  for (const name of ['agents.ts','investigate.ts','target.ts','probe.mjs','nox.ts'])
    copyFileSync(join('scripts', name), join(dir, name));
  const child = spawn(process.execPath, ['--import', 'tsx', 'nox.ts', 'start', 'job', input.repo, input.good, input.bad],
    {cwd:dir, env:{NOX_PAUSE_AFTER_MIDPOINT:'1'}, stdio:['ignore','pipe','inherit']});
  const exited = once(child, 'exit');
  try {
    await Promise.race([new Promise<void>(resolveReady => {
      child.stdout.on('data', chunk => { if (String(chunk).includes('Saved midpoint')) resolveReady(); });
    }), exited.then(() => { throw new Error('Child exited before checkpoint'); })]);
    await assert.rejects(investigate('job', undefined, root), /busy/);
    assert.equal(events().filter(e => e.kind === 'observed').length, 5);
  } finally { child.kill('SIGKILL'); await exited; }
  assert.equal((await exited)[1], 'SIGKILL');
  appendFileSync(join(dir, 'probe.mjs'), '\n// changed\n');
  const changed = spawn(process.execPath, ['--import','tsx','nox.ts','resume','job'], {cwd:dir, env:{}});
  let error = '';
  changed.stderr.on('data', chunk => { error += chunk; });
  assert.equal((await once(changed, 'close'))[0], 1);
  assert.match(error, /Inputs changed/);
  assert.equal(events().filter(e => e.kind === 'launch').length, 5);
  assert.deepEqual(await investigate('job', undefined, root),
    {status:'supported', lastGood:input.commits[4], firstBad:input.commits[5]});
  assert.equal(events().filter(e => e.kind === 'launch').length, 7);
  assert.equal(events().filter(e => e.kind === 'launch' && e.sha === input.commits[4]).length, 1);
});
