// Entry point. One run = one alert email = one bank login.
//
//   node src/run.mjs --selftest
//   node src/run.mjs --register --bank FCB                  one-time: a person registers the bot's browser with the bank
//   node src/run.mjs --bank FCB --accounts 9086,7110        manual run on a PC (takes the picture, posts nothing)
//   node src/run.mjs --bank FCB --email-file sample.txt     same, from a saved alert email
//   node src/run.mjs --bank FCB                             cloud run: reads the trigger payload
//
// --parse-only  stop after reading the alert (no browser, no bank login)
// --no-post     log in and take the picture, but keep it away from the group (a rehearsal)
// --inspect     PC only: also write the structure of the exceptions area to a local file

import { readFileSync } from 'node:fs';
import { capture, selftest } from './capture.mjs';
import { triggerPayload, alertedAccounts } from './trigger.mjs';
import { deliver } from './deliver.mjs';
import { log, loadBank } from './common.mjs';

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(`--${name}`);
const arg = (name) => (flag(name) ? argv[argv.indexOf(`--${name}`) + 1] : undefined);
const inCloud = !!process.env.GITHUB_ACTIONS;

async function main() {
  if (flag('selftest')) return selftest();

  const bank = (arg('bank') || 'FCB').toUpperCase();
  if (flag('register')) return (await import('./register.mjs')).register({ bank });

  const payload = triggerPayload();
  if (arg('accounts')) payload.accounts = arg('accounts');
  if (arg('email-file')) Object.assign(payload, { emailText: readFileSync(arg('email-file'), 'utf8'), fromEmail: true });

  const { alerts, wanted, malformed, expectAtLeast } = alertedAccounts(bank, payload);
  // Counts only: the cloud log is public and other clients' account numbers do not belong in it.
  log(`${bank}: ${alerts.length} alerted account(s), ${wanted.length} on the capture list`);
  if (flag('parse-only') || flag('dry-run')) return { status: 'skipped', shots: [], message: 'parse only', alerts, malformed, expectAtLeast };

  const rehearsal = flag('no-post') || String(payload.dry) === 'true';

  let result;
  if (malformed) {
    result = { status: 'error', shots: [], message: 'The alert email could not be read (no usable account number was found), so nothing was captured. Please check the portal by hand.' };
  } else {
    try {
      // --inspect (PC only): also save the structure of the exceptions area to a local file.
      result = await capture({ bank, accounts: wanted.map((a) => a.account), expectAtLeast, inspect: flag('inspect') && !inCloud });
    } catch (err) {
      result = { status: 'error', shots: [], message: err.message };
    }
  }
  await deliver({ bank, bankLabel: loadBank(bank).label || bank, receivedAt: payload.receivedAt || '', ...result }, { rehearsal });
  return result;
}

main()
  .then((r) => {
    const fine = r.status === 'ok' || r.status === 'skipped';
    // The cloud log is public: say how it went, not what the portal showed. Details go to Teams.
    console.log(inCloud ? JSON.stringify({ status: r.status, pictures: r.shots?.length ?? 0, itemsRead: r.items ? r.items.length : null, itemsProblem: !!r.itemsError }) : JSON.stringify(r, null, 2));
    if (inCloud && r.logoutFailed) console.log('::warning::Log off from the bank could not be confirmed.');
    if (inCloud && !fine) console.log(`::error::The capture did not complete (${r.status}). Details were sent to the tool owner in Teams.`);
    process.exit(fine ? 0 : 2);
  })
  .catch((e) => {
    // Our own error texts are safe to show; anything else stays out of the public log.
    console.log(`::error::${/^The (Teams flow|TEAMS_WEBHOOK_URL)/.test(e.message) || !inCloud ? e.message : 'The run failed before it could report.'}`);
    process.exit(1);
  });
