import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { execFile } from 'child_process';
import { log } from './logger.js';

/*
 * Live behaviour code.
 *
 * The bot's behaviour (walking, digging, mining, defence...) lives in plain JavaScript in the
 * repo's live/ folder. This file loads it at start-up from the installed copy, and reload()
 * fetches the newest version from GitHub and swaps it in WITHOUT restarting the server, so a
 * fix can be tried in the real game straight away.
 *
 * If the live code can't be loaded, the built-in tools carry on as before.
 */

const REPO = process.env.CLAUDEBOT_REPO || 'https://github.com/Alhoon42/minecraft-mcp-server.git';
const BRANCH = process.env.CLAUDEBOT_BRANCH || 'main';
const liveRoot = path.join(os.homedir(), '.claudebot', 'live');

/* eslint-disable @typescript-eslint/no-explicit-any */
let live: any = null;
let liveLabel = 'not loaded';
let ctxBase: any = null;
let getBotFn: (() => any) | null = null;

export function getLive(): any { return live; }
export function liveActive(): boolean { return !!live; }
export function liveVersion(): string { return liveLabel; }

/** A live replacement for a built-in tool, if the live code has one. */
export function liveHandler(name: string): ((args: any) => Promise<any>) | null {
  const h = live?.handlers?.[name];
  return typeof h === 'function' ? h : null;
}

/** An extra live command (reached through the "run" tool). */
export function liveCommand(name: string): ((args: any) => Promise<any>) | null {
  const h = live?.commands?.[name] ?? live?.handlers?.[name];
  return typeof h === 'function' ? h : null;
}

export function liveCommandNames(): string[] {
  return [...new Set([...Object.keys(live?.commands ?? {}), ...Object.keys(live?.handlers ?? {})])].sort();
}

export function initLive(ctx: any, getBot: () => any): void {
  ctxBase = ctx;
  getBotFn = getBot;
}

/** Tell the live code a bot has (re)joined the world. */
export function liveOnBot(bot: any): void {
  try { live?.onBot?.(bot); } catch (e) { log('warn', `live onBot failed: ${e}`); }
}

async function swapIn(dir: string, label: string): Promise<string> {
  const entry = path.join(dir, 'index.mjs');
  if (!fs.existsSync(entry)) throw new Error(`no index.mjs in ${dir}`);
  const mod: any = await import(pathToFileURL(entry).href);
  if (typeof mod.start !== 'function') throw new Error('live code has no start()');
  const old = live;
  if (old) {
    try { await old.stop?.(); } catch (e) { log('warn', `old live stop failed: ${e}`); }
  }
  live = null;
  await mod.start({ ...ctxBase, label, dir });
  live = mod;
  liveLabel = label;
  const bot = getBotFn?.();
  if (bot?.entity) liveOnBot(bot);
  log('info', `live code loaded: ${label}`);
  return label;
}

/** Load the copy that came with this install (no network). */
export async function loadLocalLive(): Promise<string> {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url)); // .../dist
    const dir = path.join(here, '..', 'live');
    let ver = 'installed copy';
    try { ver = `installed copy ${String(fs.readFileSync(path.join(dir, 'VERSION'), 'utf8')).trim()}`; } catch { /* fine */ }
    return await swapIn(dir, ver);
  } catch (e) {
    log('warn', `could not load live code: ${e}`);
    return `not loaded (${e})`;
  }
}

function git(args: string[], cwd?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, windowsHide: true, timeout: 60000 }, (err, stdout, stderr) => {
      if (err) reject(new Error(String(stderr || err.message).trim().slice(0, 300)));
      else resolve(String(stdout).trim());
    });
  });
}

/** Fetch the newest code from GitHub and swap it in. Returns a short report. */
export async function reloadLive(): Promise<string> {
  fs.mkdirSync(liveRoot, { recursive: true });
  const stamp = new Date().toISOString().replace(/[^0-9]/g, '').slice(0, 14);
  const dir = path.join(liveRoot, stamp);
  await git(['clone', '--depth', '1', '--branch', BRANCH, REPO, dir]);
  let sha = '';
  try { sha = (await git(['rev-parse', '--short', 'HEAD'], dir)); } catch { /* fine */ }
  let msg = '';
  try { msg = (await git(['log', '-1', '--format=%s'], dir)).slice(0, 80); } catch { /* fine */ }
  const label = await swapIn(path.join(dir, 'live'), `${sha || stamp} "${msg}"`);
  // keep only the 3 newest downloads
  try {
    const all = fs.readdirSync(liveRoot).filter(n => /^\d{14}$/.test(n)).sort();
    for (const n of all.slice(0, -3)) fs.rmSync(path.join(liveRoot, n), { recursive: true, force: true });
  } catch { /* fine */ }
  let test = '';
  try { test = String((await live?.selfTest?.()) ?? ''); } catch (e) { test = `self-test failed: ${e}`; }
  return `Loaded ${label}.${test ? '\n' + test : ''}`;
}
