import {
  AgentWorkflowRunner, defineWorkflow, OmegaRuntime, tool, ToolRegistry, toolStep,
  type ModelProvider
} from '@future-agi/omega-core';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { diagnoseRun, DiagnosisError } from './diagnosis.js';
import { investigate } from './investigate.js';
import { writeReport } from './morning-report.js';
import { hash, Refusal, type Input } from './target.js';
import { openWorkflow, type Stage, type Workflow } from './workflow-state.js';

type Options = {
  root?: string;
  provider?: ModelProvider;
  env?: Record<string, string | undefined>;
  now?: () => Date;
  retryDiagnosis?: boolean;
  pauseAfterMidpoint?: boolean;
  onStage?: (stage: string) => void;
};
const maxAttempts = 3;
const terminal = new Set<Stage>(['COMPLETED', 'INCONCLUSIVE', 'DEGRADED', 'FAILED']);

export function regenerateReport(id: string, root = 'runs') {
  const store = openWorkflow(resolve(root), id);
  try { return writeReport(store.dir, store.saved!); } finally { store.close(); }
}

export async function orchestrate(id: string, input?: Input, options: Options = {}) {
  const root = resolve(options.root ?? 'runs');
  const now = options.now ?? (() => new Date());
  const startedAt = now().toISOString();
  const store = openWorkflow(root, id, input);
  try {
    const pins = store.pins;
    const state: Workflow = store.saved ?? {
      id, input: { repo: pins!.repo, good: pins!.good, bad: pins!.bad },
      repositoryId: pins!.identity, fingerprint: hash(JSON.stringify(pins)),
      startedAt, state: 'PENDING', attempts: 0, diagnosis: { status: 'skipped' }, history: []
    };
    function record(kind: string, reason?: string, attempt?: number) {
      state.history.push({ utc: now().toISOString(), kind, reason, attempt });
      store.save(state);
    }
    function transition(stage: Stage) {
      state.state = stage;
      record(stage);
      options.onStage?.(stage);
    }
    if (options.retryDiagnosis) {
      if (state.state !== 'DEGRADED' || !['unavailable', 'failed'].includes(state.diagnosis.status))
        throw new Refusal('Only a provider outage can be retried');
      delete state.completedAt;
      delete state.checkpoint;
      state.attempts = 0;
      state.diagnosis = { status: 'pending' };
      state.state = 'INVESTIGATED';
      record('diagnosis_retry_requested');
    } else if (terminal.has(state.state)) {
      return writeReport(store.dir, state);
    } else if (store.saved) record('resumed');
    else transition('PENDING');

    async function measure() {
      if (state.verdict) return;
      transition('INVESTIGATING');
      const resume = existsSync(store.dir);
      if (resume) record('investigation_resumed');
      state.verdict = await investigate(id, resume ? undefined : state.input, root, options.pauseAfterMidpoint);
      state.diagnosis = { status: state.verdict.status === 'supported' ? 'pending' : 'skipped' };
      transition('INVESTIGATED');
    }

    async function diagnose() {
      if (state.verdict?.status !== 'supported' || state.diagnosis.status !== 'pending') return;
      transition('DIAGNOSING');
      while (state.attempts < maxAttempts) {
        record('diagnosis_attempt', undefined, ++state.attempts);
        const result = await diagnoseRun(id, { root, provider: options.provider, now, env: options.env });
        if (result.status === 'diagnosed') {
          const artifact = readFileSync(join(store.dir, 'diagnosis.json'), 'utf8');
          if (JSON.stringify(JSON.parse(artifact)) !== JSON.stringify(result.diagnosis))
            throw new Refusal('Diagnosis changed');
          state.diagnosis = {
            status: result.diagnosis.inference === 'injected-test-provider' ? 'offline-test' :
              result.reused ? 'cached-live' : 'fresh-live',
            reused: result.reused, digest: hash(artifact)
          };
          record('diagnosis_saved');
          options.onStage?.('ARTIFACT_SAVED');
          return;
        }
        const transient = result.status === 'failed' && ['provider-timeout', 'provider-error'].includes(result.reason);
        if (transient && state.attempts < maxAttempts) {
          record('retry_scheduled', result.reason, state.attempts);
          continue;
        }
        state.diagnosis = {
          status: result.status === 'unavailable' ? 'unavailable' : transient ? 'failed' : 'invalid',
          reason: result.reason
        };
        record('diagnosis_stopped', result.reason);
        return;
      }
      state.diagnosis = { status: 'failed', reason: 'interruption-limit' };
      record('diagnosis_stopped', 'interruption-limit');
    }

    // Each native step returns a stage label only. The journal and diagnosis artifact
    // own the detailed evidence, not the graph's serialized intermediate outputs.
    const tools = new ToolRegistry();
    let interrupted: unknown;
    function step(name: string, run: () => Promise<void>) {
      tools.register(tool({
        name, description: `Run the local Nox ${name} stage`, inputSchema: {},
        execute: async () => {
          try { await run(); } catch (error) {
            interrupted = error;
            throw new Error('Local Nox stage stopped');
          }
          return { stage: state.state };
        }
      }));
      return toolStep(name, name, { arguments: {} });
    }
    const graph = defineWorkflow({
      id: 'nox-v1', name: 'Nox regression investigation',
      steps: [step('investigate', measure), step('diagnose', diagnose)]
    }).workflow;
    const runner = new AgentWorkflowRunner({
      runtime: new OmegaRuntime({ tools }), durability: 'sync',
      onCheckpoint(checkpoint) {
        if (interrupted) return;
        state.checkpoint = checkpoint;
        store.save(state);
      }
    });
    if (state.state !== 'REPORTING') {
      const request = { input: { id } };
      const checkpoint = state.checkpoint as Parameters<typeof runner.resume>[2]['checkpoint'] | undefined;
      try {
        const result = checkpoint ? await runner.resume(graph, request, { checkpoint }) : await runner.run(graph, request);
        if (interrupted) throw interrupted;
        if (result.status !== 'succeeded' || !state.verdict || state.diagnosis.status === 'pending')
          throw new Refusal('Workflow did not complete');
      } catch (error) {
        const cause = interrupted ?? error;
        if (!(cause instanceof DiagnosisError || cause instanceof Refusal)) throw cause;
        const reason = cause instanceof DiagnosisError ? cause.code : cause.message;
        if (reason === 'run-busy' || reason === 'Run busy') throw cause;
        if (cause instanceof DiagnosisError) state.diagnosis = { status: 'invalid', reason };
        state.completedAt = now().toISOString();
        state.state = 'FAILED';
        record('FAILED', reason);
        if (existsSync(store.dir)) writeReport(store.dir, state);
        throw cause;
      }
      transition('REPORTING');
    }
    const outcome = state.verdict?.status === 'inconclusive' ? 'INCONCLUSIVE' :
      state.diagnosis.digest ? 'COMPLETED' : 'DEGRADED';
    state.completedAt = now().toISOString();
    transition(outcome);
    // Reports are projections. A kill between these writes needs no graph replay.
    return writeReport(store.dir, state);
  } finally { store.close(); }
}
