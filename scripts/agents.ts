import { OmegaRuntime, ProviderRegistry, type ModelProvider } from '@future-agi/omega-core';
import { target, type Outcome } from './target.js';

export type Observation = { sha: string; slot: number; attempt: number; outcome: Outcome };
type ScoutFacts = { clean: true; linear: true; probe: string; symptom: string; good: string; bad: string };
export type Handoff = ScoutFacts & { to: 'Investigator' };
export type Verdict = { status: 'inconclusive'; reason: string } | { status: 'supported'; lastGood: string; firstBad: string };
type Evidence = { handoff: Handoff; observations: Observation[]; left: string; right: string; adjacent: boolean; stop?: string };

function scout(facts: ScoutFacts): Handoff {
  if (!facts.clean || !facts.linear || facts.symptom !== target || !/^[a-f0-9]{64}$/.test(facts.probe))
    throw new Error('Invalid scout preflight');
  return { ...facts, to: 'Investigator' };
}
function interpret({ handoff, observations, left, right, adjacent, stop }: Evidence): Verdict {
  if (stop) return { status: 'inconclusive', reason: stop };
  const count = (sha: string, outcome: string) => observations.filter(o => o.sha === sha && o.outcome === outcome).length;
  if (adjacent && count(handoff.good, 'pass') === 2 && count(handoff.bad, target) === 2 &&
      count(left, 'pass') && count(right, target)) return { status: 'supported', lastGood: left, firstBad: right };
  return { status: 'inconclusive', reason: 'Missing adjacent evidence' };
}

// Scripted offline ModelProvider test double, not inference. No tools or credentials.
const offline: ModelProvider = {
  id: 'nox-offline-double', supports: ['text'],
  async generate(request) {
    const user = [...request.messages].reverse().find(m => m.role === 'user');
    const { role, facts } = JSON.parse(String(user?.content));
    return { content: JSON.stringify(role === 'Scout' ? scout(facts) : interpret(facts)) };
  }
};

export function agents(provider: ModelProvider = offline) {
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider) });
  async function ask<T extends Handoff | Verdict>(role: string, instructions: string, facts: unknown, expected: T): Promise<T> {
    const reply = await runtime.run({ id: role.toLowerCase(), name: role, instructions, model: provider.id, tools: [] },
      { input: JSON.stringify({ role, facts }) });
    // Only admit the exact finite, evidence-backed schema. Never persist free-form model text.
    const value = JSON.parse(String(reply.content));
    if (!value || Object.keys(value).length !== Object.keys(expected).length ||
        Object.entries(expected).some(([key, field]) => value[key] !== field)) throw new Error('Unsupported agent response');
    return value;
  }
  return {
    scout: (facts: ScoutFacts) => ask('Scout', 'Require clean linear history, SHA256 probe identity and double(4): expected 8 got 12. Return facts plus to: Investigator as JSON.', facts, scout(facts)),
    investigator: (facts: Evidence) => ask('Investigator', 'On stop return JSON {status:inconclusive,reason:stop}. Otherwise require two endpoint confirmations and adjacent pass and matching symptom. Return JSON {status:supported,lastGood:left,firstBad:right}.', facts, interpret(facts))
  };
}
