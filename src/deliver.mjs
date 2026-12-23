// Hands the result to the "post to Teams" flow (a Teams-webhook flow in Power Automate, separate from
// the alert flows). The bot itself holds no Microsoft login: it only knows this one webhook address.
//
// Body sent:  { bank, status, title, routeKey, message, receivedAt, shots, hostedContents, imagesHtml }
//   status "ok"  -> the flow looks up routeKey in the PositivePayRouting list, posts every picture
//                   (hostedContents + imagesHtml: one per exception) into the Positive Pay group and
//                   tags that row's owner. Names of clients and people come from that list, never
//                   from this (public) repository.
//   anything else -> no pictures and routeKey is "", so the flow posts nothing to the group and
//                   sends title + message to the tool owner only.
// A skipped run posts nothing at all.

import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { dataDir, ensureDir, log, teamsWebhook } from './common.mjs';

const inCloud = () => !!process.env.GITHUB_ACTIONS;

/** Left behind once this run has said its piece, so the last-resort step knows not to speak again. */
export const reportedMarker = () => path.join(dataDir, 'reported');
function markReported() {
  writeFileSync(path.join(ensureDir(dataDir), 'reported'), new Date().toISOString());
}

/**
 * What the portal's own totals say. The portal's total includes exceptions that already have a
 * decision, so "still needing a decision" is only claimed when both numbers were read.
 */
function showsFor({ count, decided }) {
  const known = (n) => n !== null && n !== undefined;
  if (!known(count)) return 'portal view of today\'s exceptions';
  if (count === 0) return 'portal shows no exceptions';
  const total = `portal shows ${count} exception${count === 1 ? '' : 's'}`;
  if (!known(decided)) return total;
  const pending = Math.max(0, count - decided);
  return `${total}, ${pending === 0 ? 'none' : pending} still needing a decision`;
}

/**
 * Text read from the bank page, made safe to drop into the Teams message. The flow pastes the title
 * into HTML that itself sits inside a JSON string, so besides the HTML characters a double quote or
 * a backslash must not get through as such.
 */
export const safe = (text) =>
  String(text ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/\\/g, '&#92;')
    .trim();

/** One line per pending item: "1. $66,053.85 - Bill.com - Payables (Unauthorized ACH Transaction, account ending 9086)". */
export function itemLines(result) {
  const items = result.items || [];
  const lines = items.map((it, i) => {
    const about = [it.type, it.account && `account ending ${it.account}`].filter(Boolean).join(', ');
    return `${i + 1}. ${safe(it.amount) || 'amount not shown'} - ${safe(it.description) || 'no description shown'}${about ? ` (${safe(about)})` : ''}`;
  });
  const more = (result.itemsTotal || 0) - items.length;
  if (more > 0) lines.push(`... and ${more} more (see the portal)`);
  // One picture per item is the rule; say so when the pictures stop before the list does.
  const pictures = (result.shots || []).filter((s) => s.item).length;
  if (pictures && pictures < items.length) lines.push(`(Pictures are attached for the first ${pictures} items.)`);
  if (result.itemsError) lines.push('(The item details could not be read automatically this time; please see the picture.)');
  return lines;
}

/** One English line that says exactly what the picture covers. */
export function titleFor(result, now = new Date()) {
  const when = `${now.toLocaleString('en-US', { timeZone: 'America/New_York', dateStyle: 'medium', timeStyle: 'short' })} ET`;
  const shot = result.shots?.[0];
  // bankLabel: how the bank is written for people ("Busey"); bank stays the code used for routing ("BUSEY").
  const name = result.bankLabel || result.bank;
  if (result.status !== 'ok' || !shot) return `${name} - screenshot not posted (${result.status}) at ${when}`;
  const ends = shot.last4.split('+');
  const alert = `alert for account${ends.length > 1 ? 's' : ''} ending ${ends.join(', ')}`;
  // The item lines ride along in the title, separated by line breaks: the flow prints the title as
  // HTML, so the list appears under the headline without the flow having to change.
  return [`${name} - ${alert} - ${showsFor(result)} (all accounts of this login) as of ${when}`, ...itemLines(result)].join('<br>');
}

/** POSTs to the flow. Error texts are fixed on purpose: they must never carry the address. */
export async function post(url, body) {
  let host = '';
  try {
    const u = new URL(url);
    if (u.protocol === 'https:') host = u.hostname;
  } catch {
    /* handled below */
  }
  if (!/\.(powerplatform\.com|logic\.azure\.com)$/.test(host)) {
    throw new Error('The Teams flow address does not look like a Power Automate address; nothing was sent.');
  }
  for (let attempt = 1; ; attempt++) {
    let res;
    try {
      res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(30000) });
    } catch (err) {
      // No retry after a timeout: the flow may have started, and a second post would duplicate it.
      if (err?.name === 'TimeoutError' || attempt >= 3) throw new Error('The Teams flow could not be reached.');
      await new Promise((r) => setTimeout(r, attempt * 3000));
      continue;
    }
    if (res.ok) return;
    const retry = res.status === 429 || res.status >= 500;
    if (!retry || attempt >= 3) throw new Error(`The Teams flow did not accept the result (HTTP ${res.status}).`);
    await new Promise((r) => setTimeout(r, attempt * 3000));
  }
}

/**
 * @param result    what capture() returned, plus bank and receivedAt
 * @param rehearsal true = prove the run works without anything reaching the group: in the cloud the
 *                  tool owner gets a private note, on a PC nothing is sent.
 */
export async function deliver(result, { rehearsal = false } = {}) {
  if (result.status === 'skipped') return markReported();
  if (rehearsal && !inCloud()) return log('Rehearsal on a PC: nothing sent to Teams.');

  const url = teamsWebhook(); // cloud: the secret; PC: only when PPBOT_POST=1 was set on purpose
  if (!url) {
    if (inCloud()) throw new Error('The TEAMS_WEBHOOK_URL secret is missing, so the result could not be handed over.');
    return log('Not posting to Teams: runs on a PC only post when PPBOT_POST=1 is set. Result stays local.');
  }

  const ok = result.status === 'ok' && result.shots?.length > 0;
  const base = { bank: result.bank, receivedAt: result.receivedAt || '' };
  const pics = ok && !rehearsal ? result.shots.map((s) => readFileSync(s.file).toString('base64')) : [];
  const body = rehearsal
    ? { ...base, status: 'rehearsal', title: `REHEARSAL, nothing was posted to the group - ${titleFor(result)}`, routeKey: '', message: ok ? `The run worked: ${result.shots.length} picture(s) taken.` : result.message || '', shots: [], hostedContents: [], imagesHtml: '' }
    : {
        ...base,
        status: result.status,
        title: titleFor(result),
        routeKey: ok ? `${result.bank}-${result.shots[0].last4.split('+')[0]}` : '',
        message: [result.message, result.logoutFailed ? 'Log off could not be confirmed.' : ''].filter(Boolean).join(' '),
        // shots: kept for the earlier version of the flow, which posts the first picture only.
        shots: pics.map((b64, i) => ({ last4: result.shots[i].last4, ...(i === 0 ? { imageBase64: b64 } : {}) })),
        // Every picture, in the shape Teams wants for pictures inside a message. The flow drops both
        // values into its message body as they are: hostedContents as a list, imagesHtml as text.
        hostedContents: pics.map((b64, i) => ({ '@microsoft.graph.temporaryId': String(i + 1), contentBytes: b64, contentType: 'image/png' })),
        // The flow pastes this inside a JSON string, so the quotes arrive already escaped.
        imagesHtml: pics.map((_, i) => `<img src=\\"../hostedContents/${i + 1}/$value\\">`).join('<br>'),
      };
  await post(url, body);
  markReported();
  log(ok && !rehearsal ? `handed ${body.shots.length} screenshot(s) to the Teams flow` : 'reported to the tool owner through the Teams flow');
}
