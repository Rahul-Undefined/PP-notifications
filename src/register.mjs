// One-time device registration, done by a person.
//
// The bank asks for a one-time code when it sees a browser it does not know. The bot never answers
// that. Instead a person logs in ONCE in the bot's own browser, takes the code, picks "Register
// device", logs off and closes the window. After that the bank knows this browser and the bot can
// log in without a code. The registered-device state is saved so cloud runs can carry it too.
//
// While the window is open the bot also notes the STRUCTURE of each page the person visits (element
// names and positions, never typed values) so the portal steps can be written from one visit.

import { chromium } from 'playwright-core';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { dataDir, ensureDir, loadConfig, loadBank, statePath, siteOf, log } from './common.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Runs inside the page. Lists visible, structurally interesting elements; no input values. */
function outline() {
  const out = [];
  const attr = (el, n) => el.getAttribute(n) || undefined;
  const walk = (root, shadow) => {
    for (const el of root.querySelectorAll('*')) {
      if (out.length >= 1500) return;
      const tag = el.tagName.toLowerCase();
      const custom = tag.includes('-');
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      const visible = r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
      const big = r.width >= 250 && r.height >= 150;
      const named = el.matches('a,button,select,option,input,textarea,iframe,table,h1,h2,h3,h4,label,[role],[test-id],[data-test],[id],[aria-label]');
      if (visible && (named || custom || big)) {
        const leaf = custom || el.matches('a,button,option,label,h1,h2,h3,h4,[role=tab],[role=menuitem],[role=option],[role=button]');
        const own = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join(' ');
        const item = {
          tag,
          id: el.id || undefined,
          cls: (typeof el.className === 'string' && el.className.trim().slice(0, 80)) || undefined,
          testId: attr(el, 'test-id') || attr(el, 'data-test'),
          role: attr(el, 'role'),
          aria: attr(el, 'aria-label'),
          type: attr(el, 'type'),
          text: (leaf ? el.innerText || el.textContent || '' : own).replace(/\s+/g, ' ').trim().slice(0, 60) || undefined,
          box: [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)],
          shadow: shadow || undefined,
        };
        if (tag === 'select') item.selected = el.selectedOptions[0]?.text;
        if (custom && attr(el, 'type') !== 'password') {
          item.attrs = Object.fromEntries([...el.attributes].filter((a) => !/^(class|id|style)$/.test(a.name)).slice(0, 12).map((a) => [a.name, a.value.slice(0, 60)]));
        }
        out.push(item);
      }
      if (el.shadowRoot) walk(el.shadowRoot, `${shadow ? shadow + ' > ' : ''}${tag}${attr(el, 'test-id') ? `[test-id='${attr(el, 'test-id')}']` : ''}`);
    }
  };
  walk(document, '');
  return out;
}

async function snapshot(page, file) {
  const frames = [];
  for (const frame of page.frames()) {
    const elements = await frame.evaluate(outline).catch(() => null);
    if (elements) frames.push({ url: frame.url().split('?')[0], name: frame.name() || undefined, main: frame === page.mainFrame(), elements });
  }
  writeFileSync(file, JSON.stringify({ url: page.url().split('?')[0], at: new Date().toISOString(), frames }, null, 1));
}

/**
 * @param {{bank: string, drive?: (page: import('playwright-core').Page) => Promise<void>}} job
 *   drive is only for automated tests: it plays the person and then the window is closed.
 */
export async function register({ bank: bankName, drive }) {
  const cfg = loadConfig();
  const bank = loadBank(bankName);
  if (!bank.loginUrl || bank.loginUrl.startsWith('TODO')) throw new Error(`banks/${bankName.toLowerCase()}.json has no loginUrl yet.`);
  const profile = ensureDir(path.join(dataDir, `profile-${bankName.toLowerCase()}`));
  const notes = ensureDir(path.join(dataDir, 'discover'));

  const context = await chromium.launchPersistentContext(profile, { channel: cfg.browserChannel, headless: !!drive && cfg.headless, viewport: drive ? cfg.viewport : null });
  let open = true;
  context.on('close', () => (open = false));
  const page = context.pages()[0] || (await context.newPage());
  await page.goto(bank.loginUrl);
  if (drive) drive(page).catch((e) => log('test driver failed:', e.message)).finally(() => context.close().catch(() => {}));
  else {
    log('A browser window is open. In that window:');
    log('  1. log in and enter the one-time code yourself; choose "Register device" when asked');
    log('  2. open the Positive Pay exceptions page exactly as you normally would, set Status = Decision Needed');
    log('  3. click Log Off and CLOSE the window. This script continues by itself.');
  }

  // Note the structure of each settled page view (skipping login / one-time-code pages).
  let seen = '';
  let pending = '';
  let count = 0;
  while (open) {
    await sleep(drive ? 300 : 1500);
    const current = context.pages().filter((p) => !p.isClosed()).at(-1);
    if (!current || count >= 40) continue;
    const url = current.url();
    if (/login|mfa|signin|#otp/i.test(url)) continue;
    const size = await current.evaluate(() => document.querySelectorAll('*').length + document.body.innerText.length).catch(() => -1);
    const sig = `${url}|${size}`;
    if (size < 0 || sig === seen) continue;
    if (sig !== pending) { pending = sig; continue; } // wait until two looks agree = page settled
    seen = sig;
    await snapshot(current, path.join(notes, `${String(++count).padStart(2, '0')}.json`)).catch(() => count--);
  }

  // The window is closed: session cookies are gone, what is left in the profile is the registered device.
  const again = await chromium.launchPersistentContext(profile, { channel: cfg.browserChannel, headless: true });
  let state;
  try {
    state = await again.storageState({ indexedDB: true });
  } finally {
    await again.close();
  }
  const site = siteOf(bank.loginUrl);
  state.cookies = state.cookies.filter((c) => c.domain.replace(/^\./, '').endsWith(site));
  state.origins = state.origins.filter((o) => new URL(o.origin).hostname.endsWith(site));
  const file = statePath(bankName);
  writeFileSync(file, JSON.stringify(state));
  return {
    status: state.cookies.length ? 'ok' : 'error',
    message: state.cookies.length
      ? `Saved registered-device state for ${site} (${state.cookies.length} cookies). Noted ${count} page view(s).`
      : `No ${site} cookies were left after closing: the device was probably not registered.`,
    stateFile: file,
    notes,
    shots: [],
  };
}
