import { readFileSync, existsSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Browser profile, screenshots and diagnostics. On a cloud runner PPBOT_DATA points at a temp folder
// that is thrown away after the run; on a Windows PC it stays outside Documents/OneDrive on purpose.
export const dataDir =
  process.env.PPBOT_DATA ||
  (process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'PositivePayBot') : path.join(root, '.data'));

export function ensureDir(dir) {
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function loadConfig() {
  const cfg = JSON.parse(readFileSync(path.join(root, 'config.json'), 'utf8'));
  if (process.env.PPBOT_CHANNEL) cfg.browserChannel = process.env.PPBOT_CHANNEL;
  if (process.env.PPBOT_HEADLESS) cfg.headless = process.env.PPBOT_HEADLESS === 'true';
  if (Number(process.env.PPBOT_STEP_TIMEOUT_MS) > 0) cfg.stepTimeoutMs = Number(process.env.PPBOT_STEP_TIMEOUT_MS);
  return cfg;
}

export function loadBank(bank) {
  const file = path.join(process.env.PPBOT_BANKS || path.join(root, 'banks'), `${bank.toLowerCase()}.json`);
  if (!existsSync(file)) throw new Error(`No bank file for "${bank}" (${file}).`);
  return JSON.parse(readFileSync(file, 'utf8'));
}

/** List of "TODO" values still left in a bank file, as dotted paths. */
export function findTodos(value, at = '') {
  if (typeof value === 'string') return value.startsWith('TODO') ? [at] : [];
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([k, v]) => (k === '_note' ? [] : findTodos(v, at ? `${at}.${k}` : k)));
}

/**
 * Saved login for a bank. Never log the return value.
 *  - Cloud runner: encrypted secrets arrive as PPBOT_<BANK>_USER_ID / _PASSWORD / _COMPANY_ID.
 *  - Windows PC:   file written by set-credentials.ps1 (DPAPI: only that Windows user on that PC can read it).
 */
export function loadCreds(bank) {
  const env = (name) => process.env[`PPBOT_${bank.toUpperCase()}_${name}`];
  if (env('USER_ID') && env('PASSWORD')) {
    return { userId: env('USER_ID'), password: env('PASSWORD'), ...(env('COMPANY_ID') ? { companyId: env('COMPANY_ID') } : {}) };
  }
  const file = path.join(dataDir, `${bank.toLowerCase()}.cred`);
  if (!existsSync(file)) {
    throw new Error(`No saved login for ${bank}: set the PPBOT_${bank.toUpperCase()}_* secrets, or run set-credentials.ps1 on a PC.`);
  }
  try {
    return JSON.parse(readProtected(file));
  } catch {
    // No details on purpose: the underlying error text must never carry the login.
    throw new Error(`The saved login for ${bank} could not be read on this PC/user. Run set-credentials.ps1 again.`);
  }
}

/** Reads a DPAPI-protected text file (only the Windows user who wrote it, on that PC, can). */
function readProtected(file) {
  // .Trim(): the file ends with a line break, which ConvertTo-SecureString rejects.
  // UTF-8 out: otherwise a password with a non-ASCII character arrives garbled.
  const ps =
    "$ErrorActionPreference = 'Stop';" +
    '[Console]::OutputEncoding = [Text.Encoding]::UTF8;' +
    '$s = (Get-Content -LiteralPath $env:PPBOT_CRED -Raw).Trim() | ConvertTo-SecureString;' +
    '$p = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($s);' +
    'try { [Runtime.InteropServices.Marshal]::PtrToStringBSTR($p) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($p) }';
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
    env: { ...process.env, PPBOT_CRED: file },
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
}

/**
 * Address of the "post to Teams" flow. Treat it as a secret: whoever has it can start that flow.
 * Cloud: PPBOT_TEAMS_WEBHOOK. PC: teams-webhook.cred in the data folder (DPAPI), and only when
 * PPBOT_POST=1 is set on purpose: the flow posts into the real Positive Pay group and tags the
 * account owner, so a test run on a PC must never post by accident.
 */
export function teamsWebhook() {
  if (process.env.PPBOT_TEAMS_WEBHOOK) return process.env.PPBOT_TEAMS_WEBHOOK;
  if (process.env.PPBOT_POST !== '1') return '';
  const file = path.join(dataDir, 'teams-webhook.cred');
  if (process.platform !== 'win32' || !existsSync(file)) return '';
  try {
    return readProtected(file);
  } catch {
    return '';
  }
}

/** Where register.mjs saves the registered-device state on a PC. */
export const statePath = (bank) => path.join(dataDir, `${bank.toLowerCase()}.state.json`);

/**
 * Registered-device state. Cloud: PPBOT_<BANK>_STATE holds the saved state file, base64.
 * PC: the state file written by register.mjs.
 */
export function loadState(bank) {
  const b64 = process.env[`PPBOT_${bank.toUpperCase()}_STATE`];
  if (b64) {
    try {
      return JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
    } catch {
      throw new Error(`PPBOT_${bank.toUpperCase()}_STATE is not valid (expected the base64 text copied by register-device.ps1).`);
    }
  }
  // PC: the same saved state in a clean browser, exactly like the cloud. The registration profile
  // itself is NOT used for captures: the browser's password manager saved the login there, its
  // autofill ran before the bot typed, and the password ended up in the field twice (5 Dec 2026).
  const file = statePath(bank);
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new Error(`The saved device state for ${bank} cannot be read. Run register-device.ps1 again.`);
  }
}

/** "digitalbanking.firstcitizens.com" -> "firstcitizens.com"; IPs and localhost stay whole. */
export function siteOf(url) {
  const host = new URL(url).hostname;
  return /^[\d.]+$/.test(host) || !host.includes('.') ? host : host.split('.').slice(-2).join('.');
}

export const last4 =(account) => String(account).replace(/\D/g, '').slice(-4);

export function stamp(d = new Date()) {
  return d.toISOString().replace(/[:.]/g, '-').slice(0, 19);
}

export function log(...parts) {
  console.log(new Date().toISOString(), ...parts);
}
