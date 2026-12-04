// Entry point. One run = one alert email = one bank login.
//
//   node src/run.mjs --selftest
//   node src/run.mjs --register --bank FCB                  one-time: a person registers the bot's browser with the bank
//   node src/run.mjs --bank FCB --accounts 9086,7110        manual run
//   node src/run.mjs --bank FCB --email-file sample.txt     parse a saved alert email
//   node src/run.mjs --bank FCB                             cloud run: reads the trigger payload
//
// Add --dry-run to stop after parsing (no browser, no login, nothing posted).

import { readFileSync } from 'node:fs';
import { capture, selftest } from './capture.mjs';
import { parsers } from './parse.mjs';
import { deliver } from './deliver.mjs';
import { log } from './common.mjs';

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(`--${name}`);
const arg = (name) => (flag(name) ? argv[argv.indexOf(`--${name}`) + 1] : undefined);

/** What started this run on the cloud runner (GitHub writes it to a JSON file). */
function triggerPayload() {
  if (!process.env.GITHUB_EVENT_PATH) return {};
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
  return { ...(event.inputs || {}), ...(event.client_payload || {}) };
}

async function main() {
  if (flag('selftest')) return selftest();

  const bank = (arg('bank') || 'FCB').toUpperCase();
  if (flag('register')) return (await import('./register.mjs')).register({ bank });
  const payload = triggerPayload();
  const manual = arg('accounts') || payload.accounts;
  const emailText = arg('email-file') ? readFileSync(arg('email-file'), 'utf8') : payload.emailText || '';

  const alerts = manual
    ? String(manual).split(',').map((a) => ({ account: a.trim() })).filter((a) => a.account)
    : (parsers[bank] || (() => []))(emailText);
  log(`${bank}: ${alerts.length} alerted account(s)`, alerts.map((a) => a.last4 || a.account).join(', '));
  if (flag('dry-run')) return { status: 'skipped', shots: [], message: 'dry run', alerts };

  let result;
  try {
    result = await capture({ bank, accounts: alerts.map((a) => a.account) });
  } catch (err) {
    result = { status: 'error', shots: [], message: err.message };
  }
  await deliver({ bank, receivedAt: payload.receivedAt || '', alerts, ...result });
  return result;
}

main()
  .then((r) => {
    console.log(JSON.stringify(r, null, 2));
    process.exit(r.status === 'ok' || r.status === 'skipped' ? 0 : 2);
  })
  .catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
