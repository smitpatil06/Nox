// External allowlisted behavioral probe. Only a literal arithmetic fixture can run.
import { readFileSync } from 'node:fs';
const source = readFileSync(0, 'utf8');
if (!/^export const double = n => n \* [0-9];\n$/.test(source)) process.exit(20);
const { double } = await import('data:text/javascript,' + encodeURIComponent(source));
const actual = double(4);
process.exit(actual === 8 ? 0 : actual === 12 ? 10 : 11);
