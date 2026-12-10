// Pulls the alerted accounts out of a bank alert email. Kept in code (not in the flow) so the new
// Power Automate flow stays a two-step relay and the parsing can be tested against the real samples.

import { last4 } from './common.mjs';

/** FCB: "----- MESSAGE n -----" blocks with Client / Account ID / Exception count lines. */
export function parseFcb(text) {
  // Real FCB mails are plain text that "Html to text" re-wraps, so never rely on line breaks.
  const flat = String(text || '').replace(/\s+/g, ' ');
  const seen = new Map();
  for (const block of flat.split(/-{3,}\s*MESSAGE\s*\d+\s*-{3,}/i).slice(1)) {
    const account = /Account ID:\s*(\S+)/i.exec(block)?.[1];
    if (!account) continue;
    const key = last4(account);
    if (seen.has(key)) continue; // banks repeat the same message several times in one mail
    seen.set(key, {
      account,
      last4: key,
      client: /Client:\s*(.+?)\s*Account ID:/i.exec(block)?.[1] || '',
      // The bank's own time stamp of the alert, e.g. "12/09/2026 09:50 AM". It is the same in the
      // original mail and in any forwarded copy of it, which is what makes one alert recognisable.
      date: /Date:\s*(.+?)\s*Subject:/i.exec(block)?.[1] || '',
      exceptionCount: Number(/Exception count:\s*(\d+)/i.exec(block)?.[1] ?? NaN),
    });
  }
  return [...seen.values()];
}

export const parsers = { FCB: parseFcb };
