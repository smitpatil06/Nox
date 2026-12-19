import { investigate } from './investigate.js';
import { Refusal } from './target.js';

const [command, id, ...args] = process.argv.slice(2);
try {
  if (command === 'start' && id && args.length === 3) {
    const [repo, good, bad] = args;
    console.log(await investigate(id, {repo, good, bad}, undefined, process.env.NOX_PAUSE_AFTER_MIDPOINT === '1'));
  } else if (command === 'resume' && id && args.length === 0) {
    console.log(await investigate(id));
  } else throw new Refusal('Usage: nox start ID REPO GOOD BAD | nox resume ID');
} catch (error) {
  console.error(error instanceof Refusal ? error.message : 'Investigation unavailable; check run ID and local state');
  process.exitCode = 1;
}
