import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { shellLog } from './deps.mjs';

const FAST = process.env.CLAUDEBOT_FAST === '1'; // tests only: don't really wait
export const sleep = ms => new Promise(r => setTimeout(r, FAST ? 0 : ms));
export const key = p => `${p.x},${p.y},${p.z}`;
export const fmt = p => `${Math.floor(p.x)}, ${Math.floor(p.y)}, ${Math.floor(p.z)}`;

// ---- A short memory of what he's been doing, so problems can be looked into afterwards ----
const lines = [];
export function note(text) {
  const t = new Date().toISOString().slice(11, 19);
  lines.push(`${t} ${text}`);
  if (lines.length > 300) lines.splice(0, lines.length - 300);
  try { shellLog('info', `[live] ${text}`); } catch { /* ignore */ }
}
export function recentNotes(n = 30) { return lines.slice(-n); }

// ---- Saved settings (home, mine, where he died...) on the player's PC ----
export const dataDir = process.env.CLAUDEBOT_DIR || path.join(os.homedir(), '.claudebot');
export function loadJson(name, fallback) {
  try { return JSON.parse(fs.readFileSync(path.join(dataDir, name), 'utf8')); } catch { return fallback; }
}
export function saveJson(name, value) {
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, name), JSON.stringify(value, null, 2));
  } catch (e) { note(`could not save ${name}: ${e}`); }
}

/** Thrown when the player says stop (or he dies): unwinds whatever he was doing. */
export class StopError extends Error {
  constructor(reason = 'stopped') { super(reason); this.name = 'StopError'; }
}

/** Run a promise with a time limit. Resolves to { ok, value } or { ok:false, error }. */
export async function limit(promise, ms) {
  let id;
  const timeout = new Promise(resolve => { id = setTimeout(() => resolve({ ok: false, error: new Error('timeout') }), ms); });
  try {
    return await Promise.race([
      promise.then(value => ({ ok: true, value }), error => ({ ok: false, error })),
      timeout,
    ]);
  } finally { clearTimeout(id); }
}
