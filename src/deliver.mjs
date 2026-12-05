// Hands the result to the "post to Teams" flow (a Teams-webhook flow in Power Automate, separate from
// the alert flows). The bot itself holds no Microsoft login: it only knows this one webhook address.
//
// Body sent:  { bank, status, title, message, receivedAt, shots: [{ last4, client, imageBase64 }] }
// The flow "Positive Pay Screenshot - Post to Teams (Pilot)" prints title and the first shot's image.
// A skipped run posts nothing. A failed run posts status + message so the flow can tell the tool
// owner only (never the client owners or seniors).

import { readFileSync } from 'node:fs';
import { log, teamsWebhook } from './common.mjs';

/** One English line for the Teams message, e.g. "FCB - Proton Fusion LLC (account ending 9086) - items needing a decision as of Dec 4, 2026, 9:33 AM ET". */
export function titleFor(result, now = new Date()) {
  const when = now.toLocaleString('en-US', { timeZone: 'America/New_York', dateStyle: 'medium', timeStyle: 'short' });
  const shot = result.shots?.[0];
  if (result.status !== 'ok' || !shot) return `${result.bank} - screenshot could not be taken (${result.status}) at ${when} ET`;
  const ends = shot.last4.split('+');
  return `${result.bank} - ${shot.client || 'account'} (account${ends.length > 1 ? 's' : ''} ending ${ends.join(', ')}) - items needing a decision as of ${when} ET`;
}

export async function deliver(result) {
  if (result.status === 'skipped') return;
  const url = process.env.PPBOT_NO_POST ? '' : teamsWebhook();
  if (!url) {
    log('No Teams flow address configured (or PPBOT_NO_POST set): result stays local, nothing posted.');
    return;
  }
  const body = {
    bank: result.bank,
    status: result.status,
    title: titleFor(result),
    message: result.message || '',
    receivedAt: result.receivedAt || '',
    shots: (result.shots || []).map((s) => ({ last4: s.last4, client: s.client, imageBase64: readFileSync(s.file).toString('base64') })),
  };
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`Teams flow did not accept the result (HTTP ${res.status}).`);
  log(`handed ${body.shots.length} screenshot(s) to the Teams flow`);
}
