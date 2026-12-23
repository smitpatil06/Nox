import { investigate } from './investigate.js';
import { Refusal } from './target.js';

const [command, id, ...args] = process.argv.slice(2);
try {
  if (command === 'start' && id && args.length === 3) {
    const [repo, good, bad] = args;
    console.log(await investigate(id, {repo, good, bad}, undefined, process.env.NOX_PAUSE_AFTER_MIDPOINT === '1'));
  } else if (command === 'resume' && id && args.length === 0) {
    console.log(await investigate(id));
  } else if (command === 'run' && id && args.length === 3) {
    const { orchestrate } = await import('./orchestrator.js');
    const [repo, good, bad] = args;
    const result = await orchestrate(id, { repo, good, bad }, {
      pauseAfterMidpoint: process.env.NOX_PAUSE_AFTER_MIDPOINT === '1'
    });
    console.log(id, result.state);
    if (result.state === 'FAILED') process.exitCode = 1;
  } else if (id && !args.length && ['continue', 'retry-diagnosis', 'report'].includes(command)) {
    const { orchestrate, regenerateReport } = await import('./orchestrator.js');
    const result = command === 'report' ? regenerateReport(id) :
      await orchestrate(id, undefined, { retryDiagnosis: command === 'retry-diagnosis' });
    console.log(id, result.state);
    if (result.state === 'FAILED') process.exitCode = 1;
  } else throw new Refusal('Usage: nox start|run ID REPO GOOD BAD | nox resume|continue|retry-diagnosis|report ID');
} catch (error) {
  console.error(error instanceof Refusal ? error.message : 'Investigation unavailable; check run ID and local state');
  process.exitCode = 1;
}
