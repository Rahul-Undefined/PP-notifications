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
import { dataDir, ensureDir, loadConfig, loadBank, statePath, siteOf, stamp, log } from './common.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Runs inside the page. Lists visible, structurally interesting elements; no input values. */
function outline() {
  const out = [];
  const attr = (el, n) => el.getAttribute(n) || undefined;
  const walk = (root, shadow) => {
    for (const el of root.querySelectorAll('*')) {
      if (out.length >= 3000) return;
      const tag = el.tagName.toLowerCase();
      const custom = tag.includes('-');
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      const visible = r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
      const big = r.width >= 250 && r.height >= 150;
      const named = el.matches('a,button,select,option,input,textarea,iframe,table,h1,h2,h3,h4,label,[role],[test-id],[data-test],[id],[aria-label]');
      // Portals built from plain divs (Busey's Positive Pay): also note what can be clicked and
      // every piece of text that sits directly in an element.
      const ownText = [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim());
      const clickable = s.cursor === 'pointer';
      if (visible && (named || custom || big || clickable || ownText)) {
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
          click: clickable || undefined,
          parent: el.parentElement ? `${el.parentElement.tagName.toLowerCase()}${el.parentElement.id ? '#' + el.parentElement.id : ''}${typeof el.parentElement.className === 'string' && el.parentElement.className.trim() ? '.' + el.parentElement.className.trim().split(/\s+/).slice(0, 4).join('.') : ''}` : undefined,
        };
        if (tag === 'select') item.selected = el.selectedOptions[0]?.text;
        if (custom && attr(el, 'type') !== 'password') {
          item.attrs = Object.fromEntries([...el.attributes].filter((a) => !/^(class|id|style|value)$/.test(a.name)).slice(0, 12).map((a) => [a.name, a.value.slice(0, 60)]));
        }
        out.push(item);
      }
      if (el.shadowRoot) walk(el.shadowRoot, `${shadow ? shadow + ' > ' : ''}${tag}${attr(el, 'test-id') ? `[test-id='${attr(el, 'test-id')}']` : ''}`);
    }
  };
  walk(document, '');
  return out;
}

/** Runs inside the page. The body as a nested tree: tag, id, classes, a few attributes, own text. No input values. */
function tree() {
  let budget = 5000;
  const walk = (node, depth) => {
    if (depth > 22 || budget-- <= 0) return null;
    const tag = node.tagName.toLowerCase();
    if (/^(script|style|svg|path|noscript|link|meta)$/.test(tag)) return null;
    const r = node.getBoundingClientRect();
    const own = [...node.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent.trim()).filter(Boolean).join(' ').slice(0, 80);
    const attrs = Object.fromEntries([...node.attributes].filter((a) => /^(role|type|name|title|href|aria-|data-|ng-|test-id|for)/.test(a.name) && a.name !== 'value').slice(0, 8).map((a) => [a.name, a.value.slice(0, 60)]));
    return {
      tag,
      id: node.id || undefined,
      cls: (typeof node.className === 'string' && node.className.trim().slice(0, 100)) || undefined,
      attrs: Object.keys(attrs).length ? attrs : undefined,
      text: own || undefined,
      shown: r.width > 0 && r.height > 0 ? undefined : false,
      kids: [...node.children, ...(node.shadowRoot ? node.shadowRoot.children : [])].map((c) => walk(c, depth + 1)).filter(Boolean),
    };
  };
  return walk(document.body, 0);
}

async function snapshot(page, file) {
  const frames = [];
  for (const frame of page.frames()) {
    const elements = await frame.evaluate(outline).catch(() => null);
    const body = elements ? await frame.evaluate(tree).catch(() => null) : null;
    if (elements) frames.push({ url: frame.url().split('?')[0], name: frame.name() || undefined, main: frame === page.mainFrame(), elements, tree: body || undefined });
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
  // One folder per bank (FCB's first visit, 4 Dec 2026, is in the folder above).
  // and one per visit, so the notes of two visits never mix.
  const notes = ensureDir(path.join(dataDir, 'discover', bankName.toLowerCase(), stamp()));

  const context = await chromium.launchPersistentContext(profile, { channel: cfg.browserChannel, headless: !!drive && cfg.headless, viewport: drive ? cfg.viewport : null });
  let open = true;
  context.on('close', () => (open = false));
  const page = context.pages()[0] || (await context.newPage());
  await page.goto(bank.loginUrl);
  if (drive) drive(page).catch((e) => log('test driver failed:', e.message)).finally(() => context.close().catch(() => {}));
  else {
    log('A browser window is open. In that window:');
    for (const line of bank.registerHelp || [
      '1. log in and enter the one-time code yourself; choose "Register device" when asked',
      '2. open the Positive Pay exceptions page exactly as you normally would, set Status = Decision Needed',
      '3. click Log Off and CLOSE the window. This script continues by itself.',
    ]) log(`  ${line}`);
  }

  // Note the structure of each settled page view (skipping login / one-time-code pages).
  // Every open tab is watched: a bank may open Positive Pay in a second tab while the first one
  // still has to be logged off afterwards (Busey).
  const looks = new WeakMap(); // tab -> { seen, pending }
  let count = 0;
  while (open) {
    await sleep(drive ? 300 : 1500);
    for (const current of context.pages().filter((p) => !p.isClosed())) {
      if (!open || count >= 60) break;
      const look = looks.get(current) || { seen: '', pending: '' };
      looks.set(current, look);
      const url = current.url();
      // The login form is noted too (the names of its fields are needed); what is typed into a
      // field is never read, only the structure of the page.
      const size = await current.evaluate(() => document.querySelectorAll('*').length + document.body.innerText.length).catch(() => -1);
      const sig = `${url}|${size}`;
      if (size < 0 || sig === look.seen) continue;
      if (sig !== look.pending) { look.pending = sig; continue; } // wait until two looks agree = page settled
      look.seen = sig;
      await snapshot(current, path.join(notes, `${String(++count).padStart(2, '0')}.json`)).catch(() => count--);
    }
  }

  // The window is closed: session cookies are gone, what is left in the profile is the registered device.
  const again = await chromium.launchPersistentContext(profile, { channel: cfg.browserChannel, headless: true });
  let state;
  try {
    // A bank may remember the device in the page's local storage instead of a cookie (Busey keeps a
    // device token there). The browser only hands local storage over for a site that has a page
    // open, so open one on the bank's address WITHOUT contacting the bank: every request of this
    // page is answered here with an empty page.
    const blank = await again.newPage();
    await blank.route('**/*', (r) => r.fulfill({ status: 200, contentType: 'text/html', body: '<html><body></body></html>' }));
    await blank.goto(`${new URL(bank.loginUrl).origin}/ppbot-read-state`, { waitUntil: 'domcontentloaded' }).catch(() => {});
    state = await again.storageState({ indexedDB: true });
  } finally {
    await again.close();
  }
  const site = siteOf(bank.loginUrl);
  state.cookies = state.cookies.filter((c) => c.domain.replace(/^\./, '').endsWith(site));
  state.origins = state.origins.filter((o) => new URL(o.origin).hostname.endsWith(site));
  const file = statePath(bankName);
  writeFileSync(file, JSON.stringify(state));
  const kept = state.cookies.length + state.origins.reduce((n, o) => n + (o.localStorage?.length || 0) + (o.indexedDB?.length || 0), 0);
  return {
    status: kept ? 'ok' : 'error',
    message: kept
      ? `Saved registered-device state for ${site} (${state.cookies.length} cookies, ${kept - state.cookies.length} stored item(s)). Noted ${count} page view(s).`
      : `Nothing from ${site} was left in the browser after closing: the device was probably not registered.`,
    stateFile: file,
    notes,
    shots: [],
  };
}
