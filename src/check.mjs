// Quick pre-check for the cloud run: is there anything to do for this alert?
// No browser and no secrets. Alert emails for other accounts end here, so they never enter the
// one-at-a-time capture queue, where a burst could push a wanted run out.
//
//   node src/check.mjs --bank FCB      -> writes wanted=true|false for the next job

import { appendFileSync } from 'node:fs';
import { triggerPayload, alertedAccounts } from './trigger.mjs';

const argv = process.argv.slice(2);
const bank = (argv.includes('--bank') ? argv[argv.indexOf('--bank') + 1] : 'FCB').toUpperCase();

const { alerts, wanted, malformed } = alertedAccounts(bank, triggerPayload());
// Counts only: this log is public and other clients' account numbers do not belong in it.
console.log(`${bank}: ${alerts.length} alerted account(s), ${wanted.length} on the capture list${malformed ? ', email could not be read' : ''}`);
// An unreadable alert email also goes on: the next job reports it to the tool owner.
if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `wanted=${wanted.length > 0 || malformed}\n`);
