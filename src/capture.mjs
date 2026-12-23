// Capture engine: one login with the saved view-only user, walk the fixed steps from the bank file,
// take the picture, log off. It only ever clicks/fills what the bank file lists, and it stops
// (instead of guessing) when the portal shows anything unexpected such as an OTP or captcha page.
//
// The picture goes to a group that includes directors, so the engine must be able to say WHY the
// picture is right: the page reported its own total (a positive "loaded" signal), the total agrees
// with the alert email, and the content had stopped changing.

import { chromium } from 'playwright-core';
import path from 'node:path';
import { writeFileSync } from 'node:fs';
import { dataDir, ensureDir, loadConfig, loadBank, loadCreds, loadState, findTodos, last4, stamp, log } from './common.mjs';

/** The portal asked for something only a person may answer (one-time code, captcha, new password). */
export class NeedsHuman extends Error {}
/** The portal and the alert email disagree, so a picture would mislead. */
export class Mismatch extends Error {}

function fillTemplate(text, vars, creds) {
  return String(text).replace(/\{(cred\.)?(\w+)\}/g, (whole, isCred, key) => {
    const source = isCred ? creds : vars;
    if (!source || source[key] === undefined) {
      if (isCred) throw new Error(`Step needs {cred.${key}} but it is not in the saved login.`);
      return whole;
    }
    return source[key];
  });
}

/** Locator for a selector, inside an iframe when the step/shot names one with "frame". */
function locate(page, selector, frame) {
  return (frame ? page.frameLocator(frame) : page).locator(selector).first();
}

const squash = (text) => String(text).replace(/\s+/g, ' ').trim();

/** Resolves once the element's text has been identical for `reads` looks in a row. */
async function untilStable(page, locator, timeout, { reads = 3, everyMs = 1500 } = {}) {
  const deadline = Date.now() + timeout;
  let last = null;
  let same = 0;
  for (;;) {
    const now = squash(await locator.innerText({ timeout }));
    same = now === last ? same + 1 : 1;
    last = now;
    if (same >= reads) return now;
    if (Date.now() > deadline) throw new Error('the page content kept changing');
    await page.waitForTimeout(everyMs);
  }
}

/**
 * Step options: "frame" (iframe selector the element lives in), "unlessVisible" (skip the step
 * when that selector is already on screen, e.g. do not click a menu group that is already open)
 * and "optional" (try briefly, carry on if it is not there: used when logging off, where a page
 * may or may not have been reached).
 *
 * Some banks open Positive Pay in a second browser tab (Busey, 23 Dec 2026). "clickNewTab" clicks
 * and carries on in the tab that opens; "useTab" goes back to the first tab or on to the newest.
 * @returns the tab the steps ended on
 */
export async function runSteps(startPage, steps, vars, creds, fullTimeout) {
  let page = startPage;
  for (const [i, step] of steps.entries()) {
    const selector = step.selector ? fillTemplate(step.selector, vars, null) : '';
    const what = `${step.type} ${selector || step.url || step.which || ''}`.trim();
    const target = () => locate(page, selector, step.frame);
    const timeout = step.optional ? Math.min(fullTimeout, step.timeoutMs ?? 5000) : fullTimeout;
    try {
      if (step.unlessVisible && (await locate(page, fillTemplate(step.unlessVisible, vars, null), step.frame).isVisible().catch(() => false))) continue;
      if (step.type === 'goto') await page.goto(fillTemplate(step.url, vars, null), { timeout });
      else if (step.type === 'click') await target().click({ timeout });
      else if (step.type === 'clickNewTab') {
        const [tab] = await Promise.all([page.context().waitForEvent('page', { timeout }), target().click({ timeout })]);
        await tab.waitForLoadState('domcontentloaded', { timeout });
        page = tab;
      }
      else if (step.type === 'useTab') {
        const tabs = page.context().pages().filter((p) => !p.isClosed());
        page = (step.which === 'first' ? tabs[0] : tabs.at(-1)) || page;
        await page.bringToFront().catch(() => {});
      }
      else if (step.type === 'menuClick') {
        // A menu entry that is only on screen while its parent ("via") is open. Seen on FCB after the
        // menu moved to a top bar (15 and 22 Dec 2026): the parent was clicked, the entry never showed
        // and the run stopped after 30 s. A drop-down can ignore a click made while the page is still
        // loading, or close again by itself, so: open, click, check, and try again a few times.
        // "until" (optional) is something that must be on screen once the entry has really opened.
        const parent = locate(page, fillTemplate(step.via, vars, null), step.frame);
        const arrived = step.until ? page.locator(fillTemplate(step.until, vars, null)).first() : null;
        const tries = step.tries ?? 4;
        let done = false;
        for (let attempt = 1; attempt <= tries && !done; attempt++) {
          try {
            if (!(await target().isVisible().catch(() => false))) {
              await parent.click({ timeout: attempt === 1 ? timeout : 10000 });
              await target().waitFor({ state: 'visible', timeout: step.openWithinMs ?? 4000 });
            }
            await target().click({ timeout: 8000 });
            if (arrived) await arrived.waitFor({ state: 'visible', timeout: step.arriveWithinMs ?? 12000 });
            done = true;
          } catch {
            if (attempt < tries) await page.waitForTimeout(1000);
          }
        }
        if (!done) throw new Error(`the menu entry could not be opened in ${tries} tries`);
      }
      else if (step.type === 'fill') {
        // Read the field back before going on. A browser's own autofill can run before or after
        // the bot types and leave something else in the field (seen: the password twice). A wrong
        // value must never be submitted: at a bank each wrong password counts towards a lock-out.
        const value = fillTemplate(step.value, vars, creds);
        let kept = false;
        for (let attempt = 0; attempt < 3 && !kept; attempt++) {
          await target().fill('', { timeout });
          await target().fill(value, { timeout });
          await page.waitForTimeout(300);
          kept = (await target().inputValue({ timeout })) === value;
        }
        if (!kept) throw new Error('the field did not keep the typed value');
      }
      else if (step.type === 'select') await target().selectOption(fillTemplate(step.value, vars, null), { timeout });
      else if (step.type === 'waitFor') await target().waitFor({ state: 'visible', timeout });
      else if (step.type === 'expectValue') {
        // Guard: the field must already show this value, otherwise the picture would be of the wrong view.
        const deadline = Date.now() + timeout;
        let got = '';
        while ((got = (await target().inputValue({ timeout })).trim()) !== step.value && Date.now() < deadline) await page.waitForTimeout(500);
        if (got !== step.value) throw new Error(`expected "${step.value}" but the field shows something else`);
      }
      else if (step.type === 'waitStable') await untilStable(page, target(), timeout, { reads: step.reads, everyMs: step.everyMs });
      else if (step.type === 'pause') await page.waitForTimeout(step.ms ?? 1000);
      else throw new Error(`Unknown step type "${step.type}"`);
    } catch (err) {
      if (step.optional) continue;
      // Only the first line of the browser error: later lines can echo the typed value.
      const reason = String(err.message).split('\n')[0].replace(/^(locator|browserContext|page)\.\w+: /, '');
      throw new Error(`Step ${i + 1} failed (${what}): ${step.type === 'fill' ? 'could not fill the field correctly, so nothing was submitted' : reason}`);
    }
  }
  return page;
}

async function anyVisible(page, selectors) {
  for (const s of selectors || []) {
    if (await page.locator(s).first().isVisible().catch(() => false)) return s;
  }
  return null;
}

/**
 * The numbers the page itself reports, e.g. "Total Exceptions (2) ... Total Decisioned (1)".
 * total counts every exception of the day, INCLUDING those already decisioned (seen on the real
 * portal, 5 Dec 2026); decided is null when the page does not show it.
 */
async function readCounts(page, loaded) {
  const text = squash(await locate(page, loaded.selector, loaded.frame).innerText({ timeout: 5000 }).catch(() => ''));
  const total = new RegExp(loaded.countPattern, 'i').exec(text);
  const decided = loaded.decidedPattern ? new RegExp(loaded.decidedPattern, 'i').exec(text) : null;
  return { total: total ? Number(total[1]) : null, decided: decided ? Number(decided[1]) : null };
}
const readCount = async (page, loaded) => (await readCounts(page, loaded)).total;

/**
 * Positive proof that the data is on screen, then a cross-check with the alert email.
 * @returns {{total: number, decided: number|null}} what the portal shows
 */
async function waitLoaded(page, loaded, expectAtLeast, timeout) {
  const deadline = Date.now() + timeout;
  let count;
  while ((count = await readCount(page, loaded)) === null) {
    if (Date.now() > deadline) throw new Error('the totals line never appeared, so the page may not have finished loading');
    await page.waitForTimeout(500);
  }
  if (expectAtLeast > 0 && count === 0) {
    // The email says there are items but the page shows none: most likely still loading. Give it time.
    const until = Date.now() + (loaded.waitForItemsMs ?? 20000);
    while (count === 0 && Date.now() < until) {
      await page.waitForTimeout(1000);
      count = (await readCount(page, loaded)) ?? 0;
    }
    // Temporary test switch: "allowEmptyUntil" in the bank file lets the picture through until that
    // moment, so the chain can be tried on a day with nothing pending. It expires by itself.
    const overrideUntil = loaded.allowEmptyUntil ? Date.parse(loaded.allowEmptyUntil) : 0;
    if (count === 0 && overrideUntil > Date.now()) {
      log('Test override active: taking the picture although the email reports exceptions and the portal shows none.');
    } else if (count === 0) {
      throw new Mismatch(`The alert email reports ${expectAtLeast} exception(s) but the portal showed none after waiting. No picture was posted; please check the portal by hand.`);
    }
  }
  await untilStable(page, locate(page, loaded.selector, loaded.frame), timeout);
  const final = await readCounts(page, loaded);
  return { total: final.total ?? count, decided: final.decided };
}

const DEFAULT_LABELS = [
  'Account Name', 'Account Number', 'Paid Date', 'SEC Code', 'Description', 'Transaction Type', 'Company ID', 'Company Name',
  'Individual Name', 'Individual ID', 'Trace Number', 'Check Number', 'Serial Number', 'Payee', 'Payee Name', 'Issued Date',
  'Issue Date', 'Issued Amount', 'Paid Amount', 'Amount', 'Reason', 'Exception Reason', 'Exception Type',
];

/**
 * Turns the text of one exception's details pane into fields.
 * e.g. "$66,053.85 Unauthorized ACH Transaction Account Name: ACHPP/RPP_69086 ... Description: Bill.com - Payables Transaction Type: Debit ... Pay Return"
 */
export function parseItem(rowText, detailsText, labels = DEFAULT_LABELS) {
  const text = squash(detailsText);
  const any = labels.map((l) => l.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).sort((a, b) => b.length - a.length).join('|');
  const field = (label) => {
    const found = new RegExp(`(?:^|\\s)${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:\\s*(.*?)(?=\\s+(?:${any}):|\\s+Pay(?:\\s+Return)?\\s*$|\\s+Return\\s*$|$)`, 'i').exec(text);
    return found ? found[1].trim() : '';
  };
  const amount = (/\$\s?[\d,]+\.\d{2}/.exec(text) || /\$\s?[\d,]+\.\d{2}/.exec(squash(rowText)) || [''])[0];
  // The heading sits between the amount and the first labelled field.
  const head = new RegExp(`^(.*?)(?=\\s+(?:${any}):|$)`, 'i').exec(text)?.[1] || '';
  const type = head.replace(amount, '').trim();
  const check = field('Check Number') || field('Serial Number');
  const payee = field('Payee') || field('Payee Name');
  const description = field('Description') || [check && `Check ${check}`, payee].filter(Boolean).join(' - ') || field('Company Name') || field('Individual Name');
  return { amount, type, description, account: last4(field('Account Name') || field('Account Number')) };
}

/**
 * Reads every exception in the list. A row only shows its details when it is selected, so each row
 * is clicked in turn. The only thing ever clicked is a row of the list named in the bank file:
 * never Pay, Return or Submit.
 * @returns {{items: object[], total: number}} total = rows in the list (items may be capped)
 */
async function readItems(page, cfg, timeout, shoot = null) {
  const scope = cfg.frame ? page.frameLocator(cfg.frame) : page;
  const rows = scope.locator(cfg.row);
  const details = locate(page, cfg.details, cfg.frame);
  const text = (loc) => loc.first().innerText({ timeout: 3000 }).then(squash).catch(() => '');
  // expandAll: sub-groups inside the list that hide their rows until clicked (Busey groups the
  // exceptions of one kind under a header). Each one that is on screen and still closed is opened.
  if (cfg.expandAll) {
    for (let n = 0; n < 20; n++) {
      const closed = scope.locator(cfg.expandAll).first();
      if (!(await closed.isVisible().catch(() => false))) break;
      await closed.click({ timeout });
      await page.waitForTimeout(400);
    }
  }
  const total = await rows.count();
  const items = [];
  const shots = []; // one picture per item, taken while that item's details are on screen
  for (let i = 0; i < Math.min(total, cfg.max ?? 15); i++) {
    const row = rows.nth(i);
    const rowText = await row.innerText({ timeout });
    // Without a named spot for the amount, the money figure in the row's own text is used.
    const rowAmount = cfg.rowAmount ? await text(row.locator(cfg.rowAmount)) : (/\$\s?[\d,]+\.\d{2}/.exec(rowText) || [''])[0];
    await row.scrollIntoViewIfNeeded({ timeout });
    // The row itself takes the click. On FCB the parts inside a row do not accept clicks, so
    // "rowClick" is left unset there; a bank file may name an inner spot where that is needed.
    await (cfg.rowClick ? row.locator(cfg.rowClick).first() : row).click({ timeout });

    // The pane must show THIS row before it is read: the row is marked selected and, where both
    // are known, the amount in the pane equals the amount in the row. Otherwise the previous
    // item's details could be read twice.
    // Only the money figure is compared: one bank shows "$1,718.68" in the pane, another "Amount: $1,718.68".
    const money = (s) => (/\$\s?[\d,]+\.\d{2}/.exec(s) || [s])[0];
    const deadline = Date.now() + timeout;
    for (;;) {
      const selected = !cfg.rowActiveClass || (await row.evaluate((el, cls) => el.classList.contains(cls), cfg.rowActiveClass).catch(() => false));
      const paneAmount = cfg.amount && rowAmount ? await text(details.locator(cfg.amount)) : rowAmount;
      if (selected && money(paneAmount) === money(rowAmount)) break;
      if (Date.now() > deadline) throw new Error(`the details of item ${i + 1} did not open`);
      await page.waitForTimeout(250);
    }
    const shown = await untilStable(page, details, timeout, { reads: 2, everyMs: 400 });

    if (cfg.field) {
      // Labelled fields: read each "Label: value" block as a pair, whatever the labels are.
      const pairs = Object.fromEntries(
        await details.locator(cfg.field).evaluateAll(
          (els, labelSel) =>
            els.map((el) => {
              const label = ((labelSel && el.querySelector(labelSel)?.textContent) || '').trim();
              const all = el.textContent.replace(/\s+/g, ' ').trim();
              const value = label ? all.replace(label, '') : all.slice(all.indexOf(':') + 1);
              return [(label || all.slice(0, Math.max(0, all.indexOf(':')))).replace(/:\s*$/, '').trim(), value.trim()];
            }),
          cfg.fieldLabel || null,
        ),
      );
      const check = pairs['Check Number'] || pairs['Serial Number'] || pairs['Check #'] || '';
      const payee = pairs.Payee || pairs['Payee Name'] || pairs['Issued Payee'] || '';
      // "description": a bank that shows the description as free lines without a label (Busey) names
      // where those lines are; "accountLabel": the label that carries the account (Busey: Client ID).
      const free = cfg.description ? squash((await details.locator(cfg.description).allInnerTexts().catch(() => [])).join(' ')) : '';
      items.push({
        amount: money((cfg.amount && (await text(details.locator(cfg.amount)))) || rowAmount || (/\$\s?[\d,]+\.\d{2}/.exec(shown) || [''])[0]),
        type: cfg.type ? await text(details.locator(cfg.type)) : '',
        description: pairs.Description || free || [check && `Check ${check}`, payee].filter(Boolean).join(' - ') || pairs['Company Name'] || pairs['Individual Name'] || '',
        account: last4((cfg.accountLabel && pairs[cfg.accountLabel]) || pairs['Account Name'] || pairs['Account Number'] || ''),
      });
    } else {
      items.push(parseItem(rowText, shown, cfg.labels));
    }
    // The picture of this item: its row is selected and its details are open and settled.
    if (shoot && i < (cfg.maxShots ?? 10)) shots.push(await shoot(i));
  }
  return { items, total, shots };
}

async function login(page, bank, creds, timeout, onSubmitted) {
  await page.goto(bank.loginUrl, { timeout });
  const isIn = () => page.locator(bank.loggedInSelector).first().isVisible().catch(() => false);
  if (await isIn()) return;
  await runSteps(page, bank.loginSteps, {}, creds, timeout);
  onSubmitted();
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await isIn()) return;
    const blocker = await anyVisible(page, bank.stopIfVisible);
    if (blocker) throw new NeedsHuman(`The portal asked for something the bot must not answer (${blocker}).`);
    await page.waitForTimeout(500);
  }
  throw new NeedsHuman('Login did not reach the home page in time.');
}

/**
 * Logs off and confirms it. Throws when the session cannot be seen to have ended.
 * @param page    the tab the login was made in; "logged in" is judged there
 * @param current the tab the run is on now (a second tab at banks that open one); the log-off
 *                steps start there and say themselves when to go back to the first tab
 */
async function logout(page, bank, graceMs = 0, current = page) {
  const link = page.locator(bank.loggedInSelector).first();
  // After a login that timed out the home page may still be on its way: look for it briefly.
  if (graceMs) await link.waitFor({ state: 'visible', timeout: graceMs }).catch(() => {});
  if (!(await link.isVisible().catch(() => false))) return; // never got in: nothing to log off
  await runSteps(current.isClosed() ? page : current, bank.logoutSteps || [], {}, null, 10000);
  await link.waitFor({ state: 'hidden', timeout: 10000 });
}

/**
 * PC only (--inspect): writes the structure of the exceptions area (tags, classes, short texts) to a
 * local file, so the row/details selectors in the bank file can be checked against the real page.
 */
async function dumpStructure(page, cfg, file) {
  const root = locate(page, cfg.inspectRoot || cfg.details, cfg.frame);
  const tree = await root.evaluate((el) => {
    const walk = (node, depth) => {
      if (depth > 18) return null;
      const own = [...node.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent.trim()).filter(Boolean).join(' ').slice(0, 80);
      return {
        tag: node.tagName.toLowerCase(),
        id: node.id || undefined,
        cls: (typeof node.className === 'string' && node.className.trim().slice(0, 80)) || undefined,
        testId: node.getAttribute('test-id') || undefined,
        role: node.getAttribute('role') || undefined,
        text: own || undefined,
        shadow: node.shadowRoot ? true : undefined,
        kids: [...node.children].map((c) => walk(c, depth + 1)).filter(Boolean),
      };
    };
    return walk(el, 0);
  });
  writeFileSync(file, JSON.stringify(tree, null, 1));
  return file;
}

/**
 * PC only (--inspect): writes the portal's own menu (links and buttons that carry a test-id, with
 * their text, whether they are on screen and where) to a local file. Used when the bank changes the
 * page layout, to see which menu names still exist. Menu entries only: no account data is read.
 */
async function dumpNav(page, file) {
  const nav = await page
    .evaluate(() => {
      const out = [];
      const walk = (root) => {
        for (const el of root.querySelectorAll('*')) {
          const id = el.getAttribute('test-id') || '';
          // Entries with a menu test-id (FCB), and any link or button inside a navigation area or
          // an open drawer (Busey has no test-ids).
          const inNav = /^(A|BUTTON)$/.test(el.tagName) && !!el.closest('nav,[role=navigation],[role=dialog],[role=menu]');
          if (/^(menu|nav|btnMenu|btnMore|logoff|logout)/i.test(id) || (el.tagName === 'A' && /^menu/i.test(id)) || inNav) {
            const r = el.getBoundingClientRect();
            const style = getComputedStyle(el);
            out.push({
              tag: el.tagName.toLowerCase(),
              testId: id || undefined,
              id: el.id || undefined,
              href: el.getAttribute('href') ? el.getAttribute('href').split('?')[0].slice(0, 60) : undefined,
              qa: el.getAttribute('data-qa') || undefined,
              cls: (typeof el.className === 'string' && el.className.trim().split(/\s+/).slice(0, 3).join(' ')) || undefined,
              text: (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40),
              shown: r.width > 0 && r.height > 0 && style.visibility !== 'hidden' && style.display !== 'none',
              x: Math.round(r.x),
              y: Math.round(r.y),
              expanded: el.getAttribute('aria-expanded') || undefined,
              parent: el.parentElement ? `${el.parentElement.tagName.toLowerCase()}.${String(el.parentElement.className || '').trim().split(/\s+/).slice(0, 3).join('.')}` : undefined,
            });
          }
          if (el.shadowRoot) walk(el.shadowRoot);
        }
      };
      walk(document);
      return { width: window.innerWidth, height: window.innerHeight, url: location.hash.slice(0, 60), items: out };
    })
    .catch((err) => ({ error: String(err.message).split('\n')[0] }));
  writeFileSync(file, JSON.stringify(nav, null, 1));
  return file;
}

// If the run is cancelled (GitHub sends SIGINT, then SIGTERM) still try to leave the bank cleanly.
let active = null;
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, async () => {
    try {
      if (active) await logout(active.home, active.bank, 0, active.page());
    } catch {
      /* nothing more can be done here */
    }
    process.exit(130);
  });
}

/**
 * @param {{bank: string, accounts: string[], expectAtLeast?: number}} job
 *   accounts = account ids or last-4s from the alert; expectAtLeast = exception count the email reported
 * @returns {{status: 'ok'|'skipped'|'needs-human'|'mismatch'|'error', shots: {last4:string, file:string}[], count?: number|null, decided?: number|null, message?: string, logoutFailed?: boolean}}
 *   count = all exceptions the portal lists for the day; decided = how many already have a decision
 */
export async function capture({ bank: bankName, accounts, expectAtLeast = 0, inspect = false }) {
  const cfg = loadConfig();
  const bank = loadBank(bankName);
  const todos = findTodos(bank);
  if (todos.length) throw new Error(`banks/${bankName.toLowerCase()}.json is not finished yet: ${todos.join(', ')}`);

  const wanted = [...new Set((accounts || []).map(last4))].filter((a) => a && (!bank.accounts || bank.accounts[a]));
  if (!wanted.length) return { status: 'skipped', shots: [], message: 'None of the alerted accounts is on the capture list.' };

  const creds = loadCreds(bankName);
  const outDir = ensureDir(path.join(dataDir, 'out'));
  const timeout = cfg.stepTimeoutMs;
  const shots = [];
  let count = null; // every exception the portal lists for the day
  let decided = null; // how many of those already have a decision
  let items = null; // amount / description of each pending item, when the bank file asks for it
  let itemsTotal = 0;
  let itemsError = '';
  let inspectFile = '';
  let inspectRows = false;
  let navFile = '';
  let result;

  // Cloud run: fresh browser + the saved registered-device state. PC: the bot's own profile, which
  // was registered in place by register.mjs.
  const state = loadState(bankName);
  const launch = { channel: cfg.browserChannel, headless: cfg.headless };
  const browser = state ? await chromium.launch(launch) : null;
  const context = browser
    ? await browser.newContext({ storageState: state, viewport: cfg.viewport })
    : await chromium.launchPersistentContext(ensureDir(path.join(dataDir, `profile-${bankName.toLowerCase()}`)), { ...launch, viewport: cfg.viewport });
  // home = the tab the login is made in. page = the tab the run is on: the same one, except at a
  // bank that opens Positive Pay in a second tab.
  const home = context.pages()[0] || (await context.newPage());
  let page = home;
  let submitted = false; // credentials were sent, so a bank session may exist
  let loggedIn = false;
  try {
    await login(home, bank, creds, timeout, () => { submitted = true; active = { home, page: () => page, bank }; });
    loggedIn = true;
    active = { home, page: () => page, bank };
    if (inspect) navFile = await dumpNav(page, path.join(outDir, `${bankName}-nav-${stamp()}.json`));
    // perAccount:false = the portal shows every account's exceptions on one page, so one picture per run.
    const rounds = bank.perAccount === false ? [wanted.join('+')] : wanted;
    for (const acct of rounds) {
      const vars = { account: acct, last4: acct };
      page = await runSteps(page, bank.steps, vars, null, timeout);
      if (bank.loaded) ({ total: count, decided } = await waitLoaded(page, bank.loaded, expectAtLeast, timeout));
      const file = path.join(outDir, `${bankName}-${acct}-${stamp()}.png`);
      if (bank.screenshot?.selector) await locate(page, fillTemplate(bank.screenshot.selector, vars, null), bank.screenshot.frame).screenshot({ path: file });
      else await page.screenshot({ path: file, fullPage: bank.screenshot?.fullPage !== false });
      shots.push({ last4: acct, file });
    }
    // After the picture: read amount and description of every pending item for the message text.
    // If this part fails the picture is still posted, just without the list.
    if (bank.items) {
      try {
        if (inspect) {
          // PC inspect only: optional extra steps (e.g. show already-decisioned rows too) so the list
          // has rows to look at on a day when nothing is pending. Never used for a posted picture.
          if (bank.items.inspectSteps) {
            page = await runSteps(page, bank.items.inspectSteps, {}, null, timeout);
            await untilStable(page, locate(page, bank.items.inspectRoot || bank.items.details, bank.items.frame), timeout);
          }
          inspectFile = await dumpStructure(page, bank.items, path.join(outDir, `${bankName}-inspect-${stamp()}.json`));
        }
        // shotEach: one picture per item (its row selected, its details open) instead of the single
        // overview above, which only ever shows the first item's details.
        const label = rounds[0];
        const shoot = bank.items.shotEach && bank.screenshot?.selector
          ? async (i) => {
              const file = path.join(outDir, `${bankName}-${label}-item${i + 1}-${stamp()}.png`);
              await locate(page, fillTemplate(bank.screenshot.selector, { account: label, last4: label }, null), bank.screenshot.frame).screenshot({ path: file, timeout });
              return file;
            }
          : null;
        // prepareSteps: what must be done before the rows can be seen, e.g. open the group that
        // holds the pending items (Busey). Only what the bank file lists; each step may be skipped
        // with unlessVisible when the rows are already showing.
        // PC inspect only: on a day with nothing pending, read the rows of the list named by
        // inspectRow instead (already-decisioned items), so the reading can be checked on real
        // rows. The result is marked so it is never mistaken for pending items.
        const checkOnly = inspect && !!bank.items.inspectRow && (count ?? 0) - (decided ?? 0) <= 0;
        // Not with inspectRow: on Busey opening one group closes the other, which would hide the rows again.
        if (bank.items.prepareSteps && !checkOnly) page = await runSteps(page, bank.items.prepareSteps, {}, null, Math.min(timeout, bank.items.timeoutMs ?? 8000));
        // A short limit per action: if the list cannot be read, the picture must not be held up long.
        let itemShots = [];
        let itemCfg = bank.items;
        if (checkOnly) {
          itemCfg = { ...bank.items, row: bank.items.inspectRow };
          inspectRows = true;
        }
        ({ items, total: itemsTotal, shots: itemShots } = await readItems(page, itemCfg, Math.min(timeout, bank.items.timeoutMs ?? 8000), shoot));
        // Only a complete set replaces the overview; anything less keeps the overview picture.
        if (itemShots.length && itemShots.length === Math.min(items.length, bank.items.maxShots ?? 10)) {
          shots.splice(0, shots.length, ...itemShots.map((file, i) => ({ last4: label, file, item: i + 1 })));
        }
        // The totals say something is pending but no row was found: say so rather than show nothing.
        const pending = (count ?? 0) - (decided ?? 0);
        if (pending > 0 && items.length === 0) itemsError = 'the totals show pending items but no rows were found in the list';
      } catch (err) {
        itemsError = String(err.message).split('\n')[0];
        log('The item list could not be read; posting the picture without it.');
      }
    }
    result = { status: 'ok', shots, count, decided, items, itemsTotal, ...(itemsError ? { itemsError } : {}), ...(inspectFile ? { inspectFile } : {}), ...(inspectRows ? { inspectRows: 'the items listed are already-decisioned ones, read for checking only' } : {}), ...(navFile ? { navFile } : {}) };
  } catch (err) {
    const diagnostic = path.join(ensureDir(path.join(dataDir, 'diagnostics')), `${bankName}-${stamp()}.png`);
    await page.screenshot({ path: diagnostic }).catch(() => {});
    // PC inspect: the menu as it stood when the run stopped, to see what the bank changed.
    const navAtStop = inspect ? await dumpNav(page, path.join(outDir, `${bankName}-nav-stopped-${stamp()}.json`)) : '';
    const status = err instanceof NeedsHuman ? 'needs-human' : err instanceof Mismatch ? 'mismatch' : 'error';
    result = { status, shots: [], count, message: err.message, diagnostic, ...(navFile ? { navFile } : {}), ...(navAtStop ? { navAtStop } : {}) };
  } finally {
    if (submitted) {
      try {
        await logout(home, bank, loggedIn ? 0 : 5000, page);
      } catch {
        result = { ...result, logoutFailed: true };
        log('Log off could not be confirmed.');
      }
    }
    active = null;
    // A failure while closing must not replace a good result.
    await context.close().catch(() => {});
    await browser?.close().catch(() => {});
  }
  return result;
}

/** Proves Node + Playwright + the installed browser work on this host. Touches no bank and no saved login. */
export async function selftest() {
  const cfg = loadConfig();
  const file = path.join(ensureDir(path.join(dataDir, 'diagnostics')), `selftest-${stamp()}.png`);
  const browser = await chromium.launch({ channel: cfg.browserChannel, headless: true });
  try {
    const page = await browser.newPage({ viewport: cfg.viewport });
    await page.setContent('<body style="font:24px Segoe UI;padding:40px"><h1>Positive Pay Screenshot Bot</h1><p id="ok">Self-test page</p></body>');
    await runSteps(page, [{ type: 'waitFor', selector: '#ok' }], {}, null, 5000);
    await page.screenshot({ path: file });
  } finally {
    await browser.close();
  }
  return { status: 'ok', shots: [{ last4: '', file }] };
}
