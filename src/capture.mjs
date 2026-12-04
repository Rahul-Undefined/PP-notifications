// Capture engine: one login with the saved view-only user, walk the fixed steps from the bank file
// for each alerted account, take a screenshot, log out. It only ever clicks/fills what the bank file
// lists, and it stops (instead of guessing) when the portal shows anything unexpected such as an
// OTP or captcha page.

import { chromium } from 'playwright-core';
import path from 'node:path';
import { dataDir, ensureDir, loadConfig, loadBank, loadCreds, loadState, findTodos, last4, stamp, log } from './common.mjs';

export class NeedsHuman extends Error {}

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

/**
 * Step options: "frame" (iframe selector the element lives in) and "unlessVisible" (skip the step
 * when that selector is already on screen, e.g. do not click a menu group that is already open).
 */
export async function runSteps(page, steps, vars, creds, timeout) {
  for (const [i, step] of steps.entries()) {
    const selector = step.selector ? fillTemplate(step.selector, vars, null) : '';
    const what = `${step.type} ${selector || step.url || ''}`.trim();
    const target = () => locate(page, selector, step.frame);
    try {
      if (step.unlessVisible && (await locate(page, fillTemplate(step.unlessVisible, vars, null), step.frame).isVisible().catch(() => false))) continue;
      if (step.type === 'goto') await page.goto(fillTemplate(step.url, vars, null), { timeout });
      else if (step.type === 'click') await target().click({ timeout });
      else if (step.type === 'fill') await target().fill(fillTemplate(step.value, vars, creds), { timeout });
      else if (step.type === 'select') await target().selectOption(fillTemplate(step.value, vars, null), { timeout });
      else if (step.type === 'waitFor') await target().waitFor({ state: 'visible', timeout });
      else if (step.type === 'expectValue') {
        // Guard: the field must already show this value, otherwise the picture would be of the wrong view.
        const deadline = Date.now() + timeout;
        let got = '';
        while ((got = (await target().inputValue({ timeout })).trim()) !== step.value && Date.now() < deadline) await page.waitForTimeout(500);
        if (got !== step.value) throw new Error(`expected "${step.value}" but the field shows "${got}"`);
      }
      else if (step.type === 'pause') await page.waitForTimeout(step.ms ?? 1000);
      else throw new Error(`Unknown step type "${step.type}"`);
    } catch (err) {
      // Only the first line of the browser error: later lines can echo the typed value.
      const reason = String(err.message).split('\n')[0].replace(/^locator\.\w+: /, '');
      throw new Error(`Step ${i + 1} failed (${what}): ${step.type === 'fill' ? 'could not fill the field' : reason}`);
    }
  }
}

async function anyVisible(page, selectors) {
  for (const s of selectors || []) {
    if (await page.locator(s).first().isVisible().catch(() => false)) return s;
  }
  return null;
}

async function login(page, bank, creds, timeout) {
  await page.goto(bank.loginUrl, { timeout });
  const isIn = () => page.locator(bank.loggedInSelector).first().isVisible().catch(() => false);
  if (await isIn()) return;
  await runSteps(page, bank.loginSteps, {}, creds, timeout);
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
 * @param {{bank: string, accounts: string[]}} job  accounts = account ids or last-4s from the alert email
 * @returns {{status: 'ok'|'skipped'|'needs-human'|'error', shots: {last4:string, client:string, file:string}[], message?: string, diagnostic?: string}}
 */
export async function capture({ bank: bankName, accounts }) {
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

  // Cloud run: fresh browser + the saved registered-device state. PC: the bot's own profile, which
  // was registered in place by register.mjs.
  const state = loadState(bankName);
  const launch = { channel: cfg.browserChannel, headless: cfg.headless };
  const browser = state ? await chromium.launch(launch) : null;
  const context = browser
    ? await browser.newContext({ storageState: state, viewport: cfg.viewport })
    : await chromium.launchPersistentContext(ensureDir(path.join(dataDir, `profile-${bankName.toLowerCase()}`)), { ...launch, viewport: cfg.viewport });
  const page = context.pages()[0] || (await context.newPage());
  let loggedIn = false;
  try {
    await login(page, bank, creds, timeout);
    loggedIn = true;
    // perAccount:false = the portal shows every account's exceptions on one page, so one picture per run.
    const rounds = bank.perAccount === false ? [wanted.join('+')] : wanted;
    for (const acct of rounds) {
      const client = [...new Set(acct.split('+').map((a) => bank.accounts?.[a] || ''))].filter(Boolean).join(', ');
      const vars = { account: acct, last4: acct, client };
      await runSteps(page, bank.steps, vars, null, timeout);
      const file = path.join(outDir, `${bankName}-${acct}-${stamp()}.png`);
      if (bank.screenshot?.selector) await locate(page, fillTemplate(bank.screenshot.selector, vars, null), bank.screenshot.frame).screenshot({ path: file });
      else await page.screenshot({ path: file, fullPage: bank.screenshot?.fullPage !== false });
      shots.push({ last4: acct, client, file });
      log('captured', bankName, acct);
    }
    return { status: 'ok', shots };
  } catch (err) {
    const diagnostic = path.join(ensureDir(path.join(dataDir, 'diagnostics')), `${bankName}-${stamp()}.png`);
    await page.screenshot({ path: diagnostic }).catch(() => {});
    return { status: err instanceof NeedsHuman ? 'needs-human' : 'error', shots, message: err.message, diagnostic };
  } finally {
    if (loggedIn) await runSteps(page, bank.logoutSteps || [], {}, null, 10000).catch((e) => log('logout failed:', e.message));
    await context.close();
    await browser?.close();
  }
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
  return { status: 'ok', shots: [{ last4: '', client: 'selftest', file }] };
}
