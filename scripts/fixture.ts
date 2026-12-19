import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { git } from './target.js';

// Synthetic only. Never initialize or commit in a caller-provided checkout.
export function fixture(overrides: Record<number, string> = {}) {
  const repo = mkdtempSync(join(tmpdir(), 'synthetic-nox-'));
  git(repo, 'init', '--object-format=sha1', '-b', 'main');
  const commits: string[] = [];
  for (let revision = 1; revision <= 9; revision++) {
    writeFileSync(join(repo, 'revision.txt'), `synthetic-nox-${revision}\n`);
    writeFileSync(join(repo, 'double.mjs'), overrides[revision] ?? `export const double = n => n * ${revision < 6 ? 2 : 3};\n`);
    git(repo, 'add', 'revision.txt', 'double.mjs');
    git(repo, '-c', 'user.name=Synthetic Fixture', '-c', 'user.email=fixture@example.invalid',
      'commit', '-m', `Synthetic ${revision}${revision === 6 ? ': double now triples' : ''}`);
    commits.push(git(repo, 'rev-parse', 'HEAD'));
  }
  return {repo, commits, good:commits[0], bad:commits[8]};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const {repo, good, bad} = fixture();
  console.log(`Synthetic only; commit 6 changes double(4) from 8 to 12.\nRepo: ${repo}\nGood: ${good}\nBad: ${bad}`);
}
