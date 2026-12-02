import { goals, Vec3 } from './deps.mjs';
import { note, fmt, StopError } from './util.mjs';
import { useWalk, useDig, pfGoto, arrived, feet, settle, atCell, walkTo } from './move.mjs';
import { tunnelToward, digStep } from './tunnel.mjs';
import { trailRoute, unlink } from './trail.mjs';
import { standable } from './world.mjs';

/*
 * Getting from A to B. In order:
 *   1. walk, if the route planner can find an open way
 *   2. follow his own trail of breadcrumbs, if he's been there before
 *   3. dig a straight tunnel towards it (stairs for height), a stretch at a time
 *   4. let the route planner dig its own way round whatever blocked the straight tunnel
 * After each stage he checks where he actually is. If nothing gets him closer he stops and
 * says exactly where he's stuck.
 */

// The mine tells us how to get out of it (up its own stairs) instead of digging a new way up.
let exitHelper = null;
export function setExitHelper(fn) { exitHelper = fn; }

const dist = (bot, t) => Math.hypot(bot.entity.position.x - (t.x + 0.5), bot.entity.position.y - t.y, bot.entity.position.z - (t.z + 0.5));

/**
 * Walk a list of cells in order (a route he dug or walked before). If a step is blocked
 * (gravel fell in?) he digs just that step. Returns true if he reached the end.
 */
export async function followRoute(bot, cells, tok, { allow = null, dig = true } = {}) {
  let i = 0;
  let fails = 0;
  // start from whichever cell on the route he's nearest to
  let bestD = Infinity;
  cells.forEach((c, n) => { const d = dist(bot, c); if (d < bestD - 0.01) { bestD = d; i = n; } });
  while (i < cells.length - 1) {
    tok?.check();
    const hop = Math.min(i + 5, cells.length - 1);
    if (await walkTo(bot, cells[hop], 12000, tok)) { i = hop; fails = 0; continue; }
    // didn't make the long hop: where did he end up? carry on one step at a time
    let near = i;
    bestD = Infinity;
    for (let n = Math.max(0, i - 2); n <= hop; n++) { const d = dist(bot, cells[n]); if (d < bestD) { bestD = d; near = n; } }
    i = near;
    const next = cells[i + 1];
    if (await walkTo(bot, next, 6000, tok)) { i++; fails = 0; continue; }
    const cur = feet(bot);
    const adjacent = Math.abs(next.x - cur.x) + Math.abs(next.z - cur.z) === 1 && Math.abs(next.y - cur.y) <= 1;
    if (dig && adjacent) {
      const r = await digStep(bot, cur, next, { allow, tok });
      if (r.ok) { i++; fails = 0; continue; }
      note(`route step to ${fmt(next)} failed: ${r.why} ${r.detail}`);
    }
    if (++fails >= 3) return false;
    i++; // try for the one after
  }
  return atCell(bot, cells[cells.length - 1]) || dist(bot, cells[cells.length - 1]) <= 2;
}

async function tryTrail(bot, target, range, tok) {
  const route = trailRoute(bot.entity.position, target, Math.max(4, range + 2));
  if (!route || route.length < 2) return false;
  note(`following my trail (${route.length} crumbs)`);
  useWalk(bot);
  let fails = 0;
  for (let i = 1; i < route.length; i++) {
    tok?.check();
    const hop = Math.min(i + 2, route.length - 1);
    const c = route[hop];
    await pfGoto(bot, new goals.GoalNear(c.x, c.y, c.z, 1), 10000, tok, { stallMs: 5000 });
    await settle(bot);
    if (dist(bot, c) <= 2.4) { i = hop; fails = 0; continue; }
    // that hop didn't work: try the very next crumb, and drop the link if that fails too
    const n = route[i];
    await pfGoto(bot, new goals.GoalNear(n.x, n.y, n.z, 1), 8000, tok, { stallMs: 4000 });
    await settle(bot);
    if (dist(bot, n) <= 2.4) { fails = 0; continue; }
    unlink(route[i - 1], n);
    if (++fails >= 2) return false;
  }
  return true;
}

/**
 * Go to a block. Throws an Error saying where he's stuck if he can't get there.
 * opts: range (how close counts), ms (time limit), dig (may he dig through? default yes), tok.
 */
export async function travel(bot, target, { range = 1, ms = 180000, dig = true, tok = null } = {}) {
  target = new Vec3(Math.floor(target.x), Math.floor(target.y), Math.floor(target.z));
  const deadline = Date.now() + ms;
  const left = () => deadline - Date.now();
  if (arrived(bot, target, range)) return;
  let triedTrail = false;
  let why = '';
  if (exitHelper) {
    try { await exitHelper(bot, target, tok); } catch (e) { if (e instanceof StopError) throw e; note(`mine exit: ${e?.message ?? e}`); }
    if (arrived(bot, target, range)) return;
  }
  for (let round = 0; round < 14 && left() > 0; round++) {
    tok?.check();
    const startDist = dist(bot, target);

    // 1. walk
    useWalk(bot);
    const r = await pfGoto(bot, new goals.GoalNear(target.x, target.y, target.z, range), Math.min(left(), 120000), tok);
    await settle(bot);
    if (arrived(bot, target, range)) return;
    why = `walking: ${r}`;
    if (left() <= 0) break;

    // 2. his own trail
    if (!triedTrail) {
      triedTrail = true;
      let ok = false;
      try { ok = await tryTrail(bot, target, range, tok); } catch (e) { if (e instanceof StopError) throw e; note(`trail: ${e}`); }
      if (arrived(bot, target, range)) return;
      if (ok || dist(bot, target) < startDist - 3) continue; // got closer: try walking again from here
    }
    if (!dig) break;

    // 3. straight tunnel, up to 16 steps
    const before = dist(bot, target);
    const t = await tunnelToward(bot, target, { maxSteps: 16, reach: Math.max(1, Math.floor(range)), tok });
    if (arrived(bot, target, range)) return;
    if (t.status !== 'arrived' && t.status !== 'more') why = `tunnel: ${t.status}${t.last ? ` at ${fmt(t.last.at)} (${t.last.detail})` : ''}`;
    if (dist(bot, target) < before - 1.5) continue;

    // 4. route planner with digging allowed, one stretch of up to 24 blocks
    useDig(bot);
    try {
      const here = bot.entity.position;
      const d = dist(bot, target);
      const goal = d > 24
        ? new goals.GoalNear(Math.floor(here.x + (target.x - here.x) * 24 / d), Math.floor(here.y + (target.y - here.y) * 24 / d), Math.floor(here.z + (target.z - here.z) * 24 / d), 3)
        : new goals.GoalNear(target.x, target.y, target.z, range);
      const r2 = await pfGoto(bot, goal, Math.min(Math.max(left(), 1000), 60000), tok, { stallMs: 12000 });
      why += `; digging round: ${r2}`;
    } finally {
      useWalk(bot);
    }
    await settle(bot);
    if (arrived(bot, target, range)) return;
    if (dist(bot, target) < before - 1.5) continue;
    break;
  }
  if (arrived(bot, target, range)) return;
  const p = bot.entity.position;
  const here = `${fmt(p)}`;
  const footing = standable(bot, feet(bot)) ? '' : ' (not on firm ground)';
  throw new Error(`Couldn't get to ${fmt(target)}. I'm at ${here}${footing}, ${Math.round(dist(bot, target))} blocks away. Last problem: ${why || 'ran out of time'}`);
}
