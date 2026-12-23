import { DatabaseSync } from 'node:sqlite';
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Verdict } from './agents.js';
import { hash, inspect, Refusal, type Input } from './target.js';

export type Stage = 'PENDING' | 'INVESTIGATING' | 'INVESTIGATED' | 'DIAGNOSING' | 'REPORTING' |
  'COMPLETED' | 'INCONCLUSIVE' | 'DEGRADED' | 'FAILED';
export type Workflow = {
  id: string;
  input: Input;
  repositoryId: string;
  fingerprint: string;
  state: Stage;
  startedAt: string;
  completedAt?: string;
  verdict?: Verdict;
  attempts: number;
  diagnosis: {
    status: 'skipped' | 'pending' | 'offline-test' | 'fresh-live' | 'cached-live' | 'unavailable' | 'invalid' | 'failed';
    reason?: string;
    digest?: string;
    reused?: boolean;
  };
  history: Array<{ utc: string; kind: string; attempt?: number; reason?: string }>;
  checkpoint?: unknown;
};

export function atomicJson(path: string, value: unknown) {
  atomicText(path, JSON.stringify(value, null, 2) + '\n');
}

export function atomicText(path: string, text: string) {
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, text, { mode: 0o600, flush: true });
  renameSync(temp, path);
}

function location(root: string, id: string) {
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(id)) throw new Refusal('Invalid run ID');
  return join(root, '.workflows', id);
}

// Keep the outer lock separate: investigate and diagnose each take owner.sqlite themselves.
export function openWorkflow(root: string, id: string, input?: Input) {
  const base = location(root, id);
  const path = base + '.json';
  const dir = join(root, id);
  const pins = input && inspect(input);
  if (pins && (root === pins.repo || root.startsWith(pins.repo + '/'))) throw new Refusal('Runs must be external');
  if (!input && !existsSync(path)) throw new Refusal('No saved workflow');
  mkdirSync(join(root, '.workflows'), { recursive: true, mode: 0o700 });
  const lock = new DatabaseSync(base + '.sqlite');
  try {
    try { lock.exec('BEGIN IMMEDIATE'); } catch { throw new Refusal('Workflow busy'); }
    if (pins && (existsSync(path) || existsSync(dir))) throw new Refusal('Run already exists');
    if (existsSync(dir) && !lstatSync(dir).isDirectory()) throw new Refusal('Invalid run directory');
    const saved: Workflow | undefined = pins ? undefined : JSON.parse(readFileSync(path, 'utf8'));
    if (saved && (saved.id !== id || hash(JSON.stringify(inspect(saved.input))) !== saved.fingerprint))
      throw new Refusal('Inputs changed');
    return { saved, pins, dir, save: (state: Workflow) => atomicJson(path, state), close: () => lock.close() };
  } catch (error) {
    lock.close();
    throw error;
  }
}
