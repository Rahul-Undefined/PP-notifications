// What started this run, and which alerted accounts matter. Shared by the quick pre-check
// (check.mjs, no browser) and the real run (run.mjs).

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
