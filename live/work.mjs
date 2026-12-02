import { Vec3 } from './deps.mjs';
import { sleep, key, note, fmt, StopError } from './util.mjs';
import { canBreak, dropBelow, standable } from './world.mjs';
import { feet, walkTo } from './move.mjs';
import { breakBlock } from './tunnel.mjs';
import { travel } from './nav.mjs';
import { calm, maybeEat, hostileCount } from './guard.mjs';

/*
 * Two more jobs:
 *   digArea  clears a box of blocks, top layer first, row by row
 *   collect  fetches loose materials near the surface (logs, sand, dirt, gravel...)
 */

const JUNK = ['cobblestone', 'cobbled_deepslate', 'dirt', 'gravel', 'netherrack', 'tuff', 'andesite', 'diorite', 'granite'];
const eyeDist = (bot, p) => bot.entity.position.offset(0, 1.62, 0).distanceTo(p.offset(0.5, 0.5, 0.5));
const bagFull = bot => bot.inventory.emptySlotCount() === 0;

async function pickUpNear(bot, centre, radius, tok) {
  await sleep(300);
  const drops = Object.values(bot.entities).filter(e => e && e.name === 'item' && e.position && e.isValid !== false &&
    e.position.distanceTo(centre) <= radius);
  for (const d of drops.slice(0, 10)) {
    tok?.check();
    if (d.isValid === false) continue;
    const cell = d.position.floored();
    if (standable(bot, cell)) await walkTo(bot, cell, 4000, tok);
    else { try { await travel(bot, cell, { range: 1, ms: 5000, dig: false, tok }); } catch (e) { if (e instanceof StopError) throw e; } }
  }
}

/** Get close enough to break the block at p. True if it's now within reach. */
async function reach(bot, p, tok, dig) {
  if (eyeDist(bot, p) <= 4.4) return true;
  try { await travel(bot, p, { range: 2, ms: 30000, dig: false, tok }); } catch (e) { if (e instanceof StopError) throw e; }
  if (eyeDist(bot, p) <= 4.4) return true;
  if (!dig) return false;
  try { await travel(bot, p, { range: 2, ms: 30000, dig: true, tok }); } catch (e) { if (e instanceof StopError) throw e; }
  return eyeDist(bot, p) <= 4.4;
}

export async function digArea(bot, job, a) {
  const tok = job.tok;
  const minX = Math.min(a.x1, a.x2), maxX = Math.max(a.x1, a.x2);
  const minZ = Math.min(a.z1, a.z2), maxZ = Math.max(a.z1, a.z2);
  const top = Math.max(a.topY, a.bottomY), bottom = Math.min(a.topY, a.bottomY);
  const skipList = a.skip ?? [];
  const isSkipped = (x, y, z) => skipList.some(s => s.x === x && s.z === z && (s.y === undefined || s.y === y));
  let dug = 0, skipped = 0;
  for (let y = top; y >= bottom; y--) {
    let forward = true;
    for (let z = maxZ; z >= minZ; z--) {
      const xs = [];
      for (let x = minX; x <= maxX; x++) xs.push(x);
      if (!forward) xs.reverse();
      forward = !forward;
      for (const x of xs) {
        tok.check();
        await calm(bot, tok);
        if (isSkipped(x, y, z)) continue;
        const pos = new Vec3(x, y, z);
        const r = canBreak(bot, pos);
        if (r === 'open') continue;
        if (r !== 'ok') { skipped++; continue; }
        if (dropBelow(bot, pos) > 3) { skipped++; continue; } // over a cave: he'd fall in
        if (bot.health <= 8) return `Stopped: low health. Dug ${dug} blocks, left ${skipped}.`;
        if (bagFull(bot)) {
          if (a.tossJunk) for (const item of bot.inventory.items()) if (JUNK.includes(item.name)) { try { await bot.tossStack(item); } catch { /* ignore */ } }
          if (bagFull(bot)) return `Stopped: bag full at Y ${y}. Dug ${dug} blocks, left ${skipped}.`;
        }
        job.message = `Digging Y ${y}, row Z ${z}: ${dug} dug, ${skipped} left alone`;
        if (!(await reach(bot, pos, tok, true))) { skipped++; continue; }
        if (await breakBlock(bot, pos)) dug++; else skipped++;
      }
      await pickUpNear(bot, bot.entity.position, 6, tok);
      await maybeEat(bot);
    }
  }
  return `Finished: dug ${dug} blocks, left ${skipped} alone (protected, lava/water, or over a drop).`;
}

/** Which block types does the player mean? 'log' = every kind of log, 'sand', 'oak_log'... */
export function blockIdsFor(bot, name) {
  const n = String(name).toLowerCase().trim().replace(/\s+/g, '_').replace(/s$/, '');
  const all = bot.registry.blocksArray;
  const words = n === 'wood' || n === 'tree' ? ['log'] : [n];
  const ids = new Set();
  for (const b of all) {
    for (const w of words) {
      if (b.name === w || b.name.endsWith(`_${w}`)) ids.add(b.id);
    }
  }
  if (words[0] === 'log') for (const b of all) if (b.name.startsWith('stripped_')) ids.delete(b.id);
  return ids;
}

export async function collect(bot, job, ids, wanted, { atNight = false, maxDistance = 48, label = 'blocks' } = {}) {
  const tok = job.tok;
  const start = feet(bot);
  const skip = new Set();
  const before = new Map();
  for (const i of bot.inventory.items()) before.set(i.name, (before.get(i.name) ?? 0) + i.count);
  let broken = 0;
  let reason = '';
  while (broken < wanted) {
    tok.check();
    await calm(bot, tok);
    await maybeEat(bot);
    if (bot.health <= 8) { reason = 'low health'; break; }
    if (bagFull(bot)) { reason = 'bag full'; break; }
    const me = bot.entity.position;
    const found = bot.findBlocks({ matching: [...ids], maxDistance, count: 200 })
      .filter(p => !skip.has(key(p)) && p.distanceTo(start) <= maxDistance + 8)
      .sort((p, q) => p.distanceTo(me) - q.distanceTo(me));
    if (found.length === 0) { reason = `no more ${label} within ${maxDistance} blocks`; break; }
    const p = found[0];
    const outside = (bot.blockAt(p.offset(0, 1, 0))?.skyLight ?? 0) > 3 || (bot.blockAt(p.offset(1, 0, 0))?.skyLight ?? 0) > 3;
    if (outside && !bot.time.isDay && !atNight) { reason = "it's night and that's outside (too many monsters). Ask again in the morning, or tell me to go anyway"; break; }
    if (outside && hostileCount(bot, 16) >= 3) { reason = 'too many monsters about'; break; }
    if (canBreak(bot, p) !== 'ok') { skip.add(key(p)); continue; }
    job.message = `Getting ${label}: ${broken}/${wanted} (at ${fmt(p)})`;
    if (!(await reach(bot, p, tok, false))) { skip.add(key(p)); continue; }
    if (await breakBlock(bot, p)) { broken++; await pickUpNear(bot, p.offset(0.5, 0, 0.5), 4, tok); }
    else skip.add(key(p));
  }
  let back = '';
  try {
    job.message = 'Coming back';
    await travel(bot, start, { range: 1, ms: 180000, dig: false, tok });
  } catch (e) {
    if (e instanceof StopError) throw e;
    back = ` I couldn't walk back to where I started: I'm at ${fmt(bot.entity.position)}.`;
    note(`collect return: ${e?.message ?? e}`);
  }
  const gained = [];
  const after = new Map();
  for (const i of bot.inventory.items()) after.set(i.name, (after.get(i.name) ?? 0) + i.count);
  for (const [name, n] of after) { const d = n - (before.get(name) ?? 0); if (d > 0) gained.push(`${d} ${name}`); }
  return `${reason ? `Stopped: ${reason}. ` : ''}Broke ${broken} of ${wanted} ${label}. Picked up: ${gained.join(', ') || 'nothing'}.${back}`;
}
