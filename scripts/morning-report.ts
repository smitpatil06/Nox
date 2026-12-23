import { DatabaseSync } from 'node:sqlite';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DiagnosisArtifact } from './diagnosis.js';
import { hash, Refusal } from './target.js';
import { atomicJson, atomicText, type Workflow } from './workflow-state.js';

type Event = { utc: string; kind: string; sha?: string; slot?: number; attempt?: number; outcome?: string };
function timeline(dir: string): Event[] {
  const file = join(dir, 'journal.sqlite');
  if (!existsSync(file)) return [];
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare('SELECT event FROM steps ORDER BY rowid').all().map(row => {
      const { utc, kind, sha, slot, attempt, outcome } = JSON.parse(String(row.event));
      return { utc, kind, sha, slot, attempt, outcome };
    });
  } finally { db.close(); }
}

// Only publish the artifact accepted by this attempt, never a preserved older success.
function accepted(dir: string, state: Workflow) {
  if (!state.diagnosis.digest) return;
  const raw = readFileSync(join(dir, 'diagnosis.json'), 'utf8');
  const value: DiagnosisArtifact = JSON.parse(raw);
  if (hash(raw) !== state.diagnosis.digest || value.status !== 'diagnosed' || value.runId !== state.id)
    throw new Refusal('Diagnosis artifact changed');
  return {
    model: value.modelId, inference: value.inference, generatedAt: value.generatedAt,
    rootCauseHypothesis: value.rootCauseHypothesis, supportingEvidenceIds: value.supportingEvidenceIds,
    recommendedRepair: value.repairRecommendation, decision: value.decision
  };
}

export function writeReport(dir: string, state: Workflow) {
  const events = timeline(dir);
  const hypothesis = accepted(dir, state);
  const { id, state: status, startedAt, completedAt, repositoryId, history, verdict } = state;
  const end = completedAt ?? history.at(-1)?.utc ?? startedAt;
  const limitations = [
    'Trusted synthetic double.mjs target only; boundary assumes a monotone symptom.',
    'Scout and Investigator use scripted providers. Probe counts include saved observations only.',
    'Elapsed wall time includes interruptions; it is not active inference time.'
  ];
  const humanAction = verdict?.status !== 'supported' ? 'Review the probe evidence and input range.' :
    hypothesis ? 'Verify the hypothesis against the measured boundary before making any changes.' :
    'Review the verified boundary; check provider availability and diagnosis errors.';
  const summary = {
    id, state: status, startedAt, completedAt, elapsedMs: Date.parse(end) - Date.parse(startedAt),
    repositoryId, knownGood: state.input.good, knownBad: state.input.bad,
    investigation: verdict ?? { status: 'unfinished' },
    probeExecutions: events.filter(event => event.kind === 'observed').length,
    investigationTimeline: events, workflowTimeline: history,
    diagnosis: { ...state.diagnosis, ...hypothesis }, limitations, humanAction
  };
  // Indent untrusted model text as literal Markdown, including embedded newlines.
  const literal = (text: string) => text.split(/\r\n?|\n/).map(line => `    ${line}`).join('\n');
  const markdown = [
    `# Nox ${id} — ${status}`, `Started: ${startedAt} | Completed: ${completedAt ?? 'pending'} | Elapsed: ${summary.elapsedMs} ms`,
    '## Deterministic investigation', `Repository: ${repositoryId}`,
    `Known good: ${summary.knownGood} | Known bad: ${summary.knownBad}`,
    `Verdict: ${summary.investigation.status} | Recorded probe executions: ${summary.probeExecutions}`,
    verdict?.status === 'supported' ? `Last verified good: ${verdict.lastGood}\n\nFirst supported bad: ${verdict.firstBad}` :
      verdict?.reason ?? 'No verdict recorded.',
    '## Diagnosis — model hypothesis, not verified fact',
    `Status: ${state.diagnosis.status} | Reused: ${state.diagnosis.reused ?? 'n/a'} | Reason: ${state.diagnosis.reason ?? 'none'}`,
    ...(hypothesis ? [literal(`Model: ${hypothesis.model} (${hypothesis.inference})\nHypothesis: ${hypothesis.rootCauseHypothesis}\nEvidence: ${hypothesis.supportingEvidenceIds.join(', ')} (see diagnosis.json)\nRecommended repair: ${hypothesis.recommendedRepair}`)] : []),
    '## Investigation timeline', ...events.map(e => `- ${[e.utc, e.kind, e.sha, e.outcome, e.attempt && `attempt ${e.attempt}`].filter(Boolean).join(' ')}`),
    '## Workflow, recovery and retries', ...history.map(e => `- ${[e.utc, e.kind, e.attempt && `attempt ${e.attempt}`, e.reason].filter(Boolean).join(' ')}`),
    '## Limitations', ...limitations.map(item => `- ${item}`), '## Human action', humanAction
  ].join('\n\n') + '\n';
  atomicJson(join(dir, 'summary.json'), summary);
  atomicText(join(dir, 'morning-report.md'), markdown);
  return summary;
}
