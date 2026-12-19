import { DatabaseSync } from 'node:sqlite';
import { appendFileSync, existsSync, mkdirSync, readFileSync, truncateSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { agents, type Handoff, type Observation, type Verdict } from './agents.js';
import { git, hash, inspect, measure, probe, Refusal, target, type Input } from './target.js';

type Attempt = Omit<Observation, 'outcome'>;
type State = {
  id: string; pins: ReturnType<typeof inspect>; lo: number; hi: number;
  observations: Observation[]; pending?: Attempt; handoff?: Handoff; verdict?: Verdict;
};

// Each row commits the full checkpoint and its public event in one SQLite statement.
function journal(dir: string) {
  const db = new DatabaseSync(join(dir, 'journal.sqlite'));
  db.exec('PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS steps (state TEXT, event TEXT)');
  const file = join(dir, 'events.jsonl');
  function syncLog() {
    const bytes = existsSync(file) ? readFileSync(file) : Buffer.alloc(0);
    const complete = bytes.lastIndexOf(10) + 1;
    if (complete !== bytes.length) truncateSync(file, complete);
    const count = bytes.subarray(0, complete).toString().split('\n').length - 1;
    for (const row of db.prepare('SELECT event FROM steps WHERE rowid > ? ORDER BY rowid').all(count))
      appendFileSync(file, `${row.event}\n`);
  }
  syncLog();
  return {
    close: () => db.close(),
    load: (): State => {
      const row = db.prepare('SELECT state FROM steps ORDER BY rowid DESC LIMIT 1').get();
      if (!row) throw new Refusal('No saved run');
      return JSON.parse(String(row.state));
    },
    save(s: State, kind: string, detail: object = {}) {
      const event = { utc: new Date().toISOString(), id: s.id, kind, lo: s.pins.commits[s.lo], hi: s.pins.commits[s.hi], ...detail };
      db.prepare('INSERT INTO steps VALUES (?, ?)').run(JSON.stringify(s), JSON.stringify(event));
      syncLog();
      const history = readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
      writeFileSync(join(dir, 'report.md'), [`# ${s.id} — offline model double`,
        `Probe: ${s.pins.probe} | Environment: ${s.pins.environment}`,
        `Bounds: ${event.lo} .. ${event.hi}`,
        `Decision: ${JSON.stringify(s.verdict ?? 'pending')}. Assumes a monotone symptom; unmeasured revisions remain unknown.`,
        ...history.filter(e => ['resumed','interrupted','observed'].includes(e.kind)).map(e =>
          `- ${e.utc} ${e.kind} ${e.sha ?? ''} ${e.slot ?? ''}/${e.attempt ?? ''} ${e.outcome ?? ''}`)
      ].join('\n\n') + '\n');
    }
  };
}

export function next(s: State): {sha: string; slot: number} | {stop?: string} {
  const { commits, good, bad } = s.pins;
  const invalid = s.observations.find(o => o.outcome !== 'pass' && o.outcome !== target);
  if (invalid) return {stop: invalid.outcome};
  for (const sha of [good, bad]) {
    const pair = s.observations.filter(o => o.sha === sha);
    if (pair.length < 2) return {sha, slot: pair.length + 1};
    if (pair[0].outcome !== pair[1].outcome) return {stop: 'inconsistent endpoint'};
  }
  if (s.observations[0].outcome !== 'pass') return {stop: 'good did not pass'};
  if (s.observations[2].outcome !== target) return {stop: 'bad did not reproduce'};
  // Reconcile a saved result even if killed before moving either bound.
  while (s.hi - s.lo > 1) {
    const mid = Math.floor((s.lo + s.hi) / 2);
    const sha = commits[mid];
    const observed = s.observations.find(o => o.sha === sha);
    if (!observed) return {sha, slot: 1};
    if (observed.outcome === 'pass') s.lo = mid;
    else s.hi = mid;
  }
  return {};
}

export async function investigate(id: string, input?: Input, root = resolve('runs'), pauseAfterMidpoint = false) {
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(id)) throw new Refusal('Invalid run ID');
  const dir = join(root, id);
  const initial = input && inspect(input);
  if (initial) {
    if (resolve(root).startsWith(initial.repo + '/') || resolve(root) === initial.repo) throw new Refusal('Runs must be external');
    mkdirSync(root, {recursive:true, mode:0o700});
    mkdirSync(dir, {mode:0o700});
  }
  // Separate connection: this transaction holds only a process-lifetime lock, never unsaved evidence.
  const lock = new DatabaseSync(join(dir, 'owner.sqlite'));
  let log: ReturnType<typeof journal> | undefined;
  try {
    try { lock.exec('BEGIN IMMEDIATE'); } catch { throw new Refusal('Run busy'); }
    log = journal(dir);
    const s: State = initial ? {id, pins: initial, observations: [], lo: 0, hi: initial.commits.length - 1} : log.load();
    const p = s.pins;
    if (id !== s.id || JSON.stringify(inspect(p)) !== JSON.stringify(p)) throw new Refusal('Inputs changed');
    log.save(s, initial ? 'started' : 'resumed', {probe:p.probe, environment:p.environment});
    const tree = join(dir, 'tree');
    const remove = () => {
      if (git(p.repo, 'worktree', 'list', '--porcelain', '-z').split('\0').includes(`worktree ${tree}`))
        git(p.repo, 'worktree', 'remove', '--force', tree);
    };
    remove();
    if (s.verdict) return s.verdict;
    const team = agents();
    if (!s.handoff) {
      s.handoff = await team.scout({clean:true, linear:true, probe:p.probe, symptom:target, good:p.good, bad:p.bad});
      log.save(s, 'scouted', s.handoff);
    }
    try {
      for (;;) {
        const decision = next(s);
        if (s.pending) log.save(s, 'interrupted', s.pending);
        if (!('sha' in decision) || (s.pending?.attempt ?? 0) >= 2) {
          s.verdict = await team.investigator({handoff:s.handoff, observations:s.observations,
            left:p.commits[s.lo], right:p.commits[s.hi], adjacent:s.hi === s.lo + 1,
            stop:'sha' in decision ? 'interruption retry limit' : decision.stop});
          delete s.pending;
          log.save(s, 'decision', s.verdict);
          return s.verdict;
        }
        if (!existsSync(tree)) git(p.repo, 'worktree', 'add', '--detach', tree, decision.sha);
        else git(tree, 'checkout', '--detach', decision.sha);
        const source = probe();
        if (hash(source) !== p.probe) throw new Refusal('Probe changed');
        s.pending = {...decision, attempt:(s.pending?.attempt ?? 0) + 1};
        log.save(s, 'launch', s.pending);
        const result = {...s.pending, outcome:measure(tree, source)};
        s.observations.push(result);
        delete s.pending;
        log.save(s, 'observed', result);
        if (pauseAfterMidpoint && s.observations.length === 5) {
          console.log(`Saved midpoint; SIGKILL PID ${process.pid}`);
          await new Promise(resolve => setTimeout(resolve, 60000));
        }
      }
    } finally { remove(); }
  } finally { log?.close(); lock.close(); }
}
