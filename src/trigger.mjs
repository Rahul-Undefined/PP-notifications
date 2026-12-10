// What started this run, and which alerted accounts matter. Shared by the quick pre-check
// (check.mjs, no browser) and the real run (run.mjs).

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { loadBank, last4 } from './common.mjs';
import { parsers } from './parse.mjs';

/** Payload of the GitHub event that started the run: { emailText, receivedAt } or { accounts, dry }. */
export function triggerPayload() {
  if (!process.env.GITHUB_EVENT_PATH) return {};
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8').replace(/^﻿/, ''));
  return { ...(event.inputs || {}), ...(event.client_payload || {}), fromEmail: event.client_payload !== undefined };
}

/**
 * @returns {{
 *   alerts: object[],        every account named by the trigger
 *   wanted: object[],        those on the bank's capture list
 *   malformed: boolean,      an alert email arrived but no usable account could be read from it
 *   expectAtLeast: number    largest exception count the email reports for a wanted account
 * }}
 */
export function alertedAccounts(bank, { accounts, emailText, fromEmail } = {}) {
  const list = loadBank(bank).accounts;
  if (accounts) {
    const alerts = String(accounts).split(',').map((a) => ({ account: a.trim(), last4: last4(a) })).filter((a) => a.last4);
    return { alerts, wanted: alerts.filter((a) => !list || list[a.last4]), malformed: false, expectAtLeast: 0 };
  }
  const text = typeof emailText === 'string' ? emailText : '';
  const alerts = (parsers[bank] || (() => []))(text);
  // An email that talks about accounts but yields none (or a cut-off number) must not pass for
  // "not one of ours": that would silently stop every screenshot if the bank changes its wording.
  const looksLikeAlert = /account\s*id/i.test(text) || /-{3,}\s*MESSAGE/i.test(text);
  const malformed = fromEmail === true && (typeof emailText !== 'string' || !text.trim() || (looksLikeAlert && (alerts.length === 0 || alerts.some((a) => a.last4.length < 4))));
  const wanted = alerts.filter((a) => !list || list[a.last4]);
  const counts = wanted.map((a) => a.exceptionCount).filter((n) => Number.isFinite(n));
  return { alerts, wanted, malformed, expectAtLeast: counts.length ? Math.max(...counts) : 0 };
}

/**
 * A short name for "this alert", so that one alert gives one screenshot however many times it
 * reaches us. Seen on 8 and 9 Dec 2026: the mailbox holds the bank's mail AND a forwarded copy of
 * it ("FW: ...", two seconds later), both match the relay flow, and each started a run. The two
 * mails differ in text and arrival time, so the name is built from what they share: for every
 * alerted account its last four digits, the bank's own date line and the exception count.
 * Nothing in it is private (the last-4s are in this repository already).
 * @returns {string} '' when a run should never be treated as a repeat (a manual run without alert_id)
 */
export function alertFingerprint(bank, { emailText, receivedAt, alert_id: alertId, fromEmail } = {}) {
  const hash = (text) => createHash('sha256').update(text).digest('hex').slice(0, 32);
  if (alertId) return hash(`manual|${bank}|${alertId}`);
  if (fromEmail !== true) return '';
  const text = typeof emailText === 'string' ? emailText : '';
  const alerts = (parsers[bank] || (() => []))(text);
  // Every account must carry a date line: without it two different days could look the same and
  // the second day's alert would be dropped. Then fall back to the mail itself (no worse than before).
  if (alerts.length && alerts.every((a) => a.date && a.last4.length === 4)) {
    return hash([bank, ...alerts.map((a) => `${a.last4}|${a.date}|${a.exceptionCount}`).sort()].join('\n'));
  }
  return hash(`mail|${bank}|${receivedAt || ''}|${text.replace(/\s+/g, ' ').trim()}`);
}
