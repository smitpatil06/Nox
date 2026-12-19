import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';

export const hash = (text: string) => createHash('sha256').update(text).digest('hex');
export const probe = () => readFileSync(new URL('./probe.mjs', import.meta.url), 'utf8');
const env = { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_NO_REPLACE_OBJECTS: '1', GIT_OPTIONAL_LOCKS: '0', GIT_ALLOW_PROTOCOL: '', LC_ALL: 'C' };

export class Refusal extends Error {}
export function git(cwd: string, ...args: string[]) {
  const result = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
    '-c', 'submodule.recurse=false', ...args], { cwd, env, encoding: 'utf8', timeout: 10000 });
  if (result.status !== 0) throw new Refusal('Git operation failed; check fixture, ancestry and SHAs');
  return result.stdout.trimEnd();
}

export type Input = { repo: string; good: string; bad: string };
export function inspect({repo, good, bad}: Input) {
  repo = realpathSync(repo);
  if (![good, bad].every(s => /^[a-f0-9]{40}$/.test(s)) || good === bad)
    throw new Refusal('Expected distinct full SHA-1 endpoints');
  if (git(repo, 'rev-parse', '--show-toplevel') !== repo || git(repo, 'status', '--porcelain', '--untracked-files=all'))
    throw new Refusal('Expected clean fixture root');
  git(repo, 'merge-base', '--is-ancestor', good, bad);
  const range = `${good}..${bad}`;
  if (git(repo, 'rev-list', '--merges', range)) throw new Refusal('Merge in range');
  const commits = [good, ...git(repo, 'rev-list', '--reverse', range).split('\n')];
  for (const sha of commits) {
    if (git(repo, 'ls-tree', '--name-only', sha) !== 'double.mjs\nrevision.txt' ||
        !git(repo, 'ls-tree', sha).split('\n').every(row => row.startsWith('100644 blob ')) ||
        !/^synthetic-nox-[1-9]$/.test(git(repo, 'show', `${sha}:revision.txt`)))
      throw new Refusal('Not a synthetic Nox fixture');
  }
  const {dev, ino} = statSync(join(repo, '.git'));
  return { repo, good, bad, commits, identity: hash(`${repo}:${dev}:${ino}`),
    head: git(repo, 'rev-parse', 'HEAD'), probe: hash(probe()),
    environment: hash(JSON.stringify([process.version, process.platform, process.arch, process.execPath,
      git(repo, '--version'), env, 'double-v1', 2000])) };
}

export type Outcome = 'pass' | 'double(4): expected 8 got 12' | 'unrelated' | 'build-error' | 'timeout';
export const target = 'double(4): expected 8 got 12';
export function measure(tree: string, source: string): Outcome {
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', source], {
    cwd: tree, env: {}, input: readFileSync(join(tree, 'double.mjs')), timeout: 2000, killSignal: 'SIGKILL'
  });
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT') return 'timeout';
  switch (result.status) {
    case 0: return 'pass';
    case 10: return target;
    case 20: return 'build-error';
    default: return 'unrelated';
  }
}
