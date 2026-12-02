import { Vec3 } from './deps.mjs';
import { sleep, key, note, fmt, StopError } from './util.mjs';
import { canBreak, dropBelow, standable, isSolid } from './world.mjs';
import { feet, walkTo, settle } from './move.mjs';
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


const BLOCKS_TO_STACK = ['cobblestone', 'cobbled_deepslate', 'dirt', 'netherrack', 'tuff', 'andesite', 'diorite', 'granite', 'stone', 'deepslate'];

/** The first solid block below p (so he knows where to stand to reach a high log). */
function groundBelow(bot, p) {
  for (let y = p.y; y > p.y - 24; y--) {
    const b = bot.blockAt(new Vec3(p.x, y, p.z));
    if (b && b.boundingBox === 'block' && !/_log$|_wood$|_leaves$/.test(b.name)) return y;
  }
  return p.y;
}

/**
 * Climb by stacking blocks under his feet (jump, place, land) until p is in reach. The blocks
 * go in `tower` so he can take them down again, one at a time, when he's done. True if p is in reach.
 */
async function climbFor(bot, p, tok, tower) {
  for (let n = 0; n < 14 && eyeDist(bot, p) > 4.4; n++) {
    tok.check();
    await calm(bot, tok);
    const f = feet(bot);
    // room to rise: the two blocks above his head must be clear (leaves, usually)
    for (const dy of [2, 3]) {
      const c = f.offset(0, dy, 0);
      const r = canBreak(bot, c);
      if (r === 'open') continue;
      if (r !== 'ok' || !(await breakBlock(bot, c))) { note(`climb: can't clear ${fmt(c)}`); return false; }
    }
    // build with logs if he has any (cutting them back down returns them), else with rock
    const inv = bot.inventory.items();
    const item = inv.find(i => /_log$/.test(i.name)) ?? inv.find(i => BLOCKS_TO_STACK.includes(i.name));
    const floor = bot.blockAt(f.offset(0, -1, 0));
    if (!item || !isSolid(floor)) { note('climb: nothing to stack or nothing to stand on'); return false; }
    try { await bot.equip(item, 'hand'); } catch { /* try anyway */ }
    bot.setControlState('jump', true);
    const t0 = Date.now();
    while (Date.now() - t0 < 1200 && bot.entity.position.y < f.y + 1.05) await sleep(30);
    try { await bot.placeBlock(floor, new Vec3(0, 1, 0)); } catch { /* checked below */ }
    bot.setControlState('jump', false);
    await sleep(200);
    await settle(bot);
    if (isSolid(bot.blockAt(f))) tower.push(f);
    else { note(`climb: block did not go in at ${fmt(f)}`); return false; }
  }
  return eyeDist(bot, p) <= 4.4;
}

/** Take his own stack of blocks down again, top first, dropping one block each time. */
async function climbDown(bot, tower, tok) {
  while (tower.length) {
    tok?.check();
    const top = tower[tower.length - 1];
    const here = feet(bot);
    if (here.x === top.x && here.z === top.z && here.y === top.y + 1) {
      await breakBlock(bot, top);
      await sleep(150);
      await settle(bot);
    } else if (bot.blockAt(top) && isSolid(bot.blockAt(top)) && bot.entity.position.distanceTo(top.offset(0.5, 0.5, 0.5)) < 4.5) {
      await breakBlock(bot, top);
    }
    tower.pop();
  }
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
  const tower = [];
  while (broken < wanted) {
    tok.check();
    await calm(bot, tok);
    await maybeEat(bot);
    if (bot.health <= 8) { reason = 'low health'; break; }
    if (bagFull(bot)) { reason = 'bag full'; break; }
    const me = bot.entity.position;
    // Leave in good time to be home before dark: sooner the further he is from where he started
    const tNow = bot.time?.timeOfDay;
    if (!atNight && typeof tNow === 'number' && tNow < 23000) {
      const leaveBy = 12500 - 6000 - Math.round(me.distanceTo(start)) * 10; // about five minutes before dark, a little earlier the further out he is
      if (tNow >= leaveBy) { reason = 'dusk is coming and I need to be home before dark'; break; }
    }
    const found = bot.findBlocks({ matching: [...ids], maxDistance, count: 200 })
      .filter(p => !skip.has(key(p)) && !tower.some(t => key(t) === key(p)) && p.distanceTo(start) <= maxDistance + 8)
      .sort((p, q) => p.distanceTo(me) - q.distanceTo(me));
    if (found.length === 0) { reason = `no more ${label} within ${maxDistance} blocks`; break; }
    const p = found[0];
    const outside = (bot.blockAt(p.offset(0, 1, 0))?.skyLight ?? 0) > 3 || (bot.blockAt(p.offset(1, 0, 0))?.skyLight ?? 0) > 3;
    if (outside && !bot.time.isDay && !atNight) { reason = "it's night and that's outside (too many monsters). Ask again in the morning, or tell me to go anyway"; break; }
    if (outside && hostileCount(bot, 16) >= 3) { reason = 'too many monsters about'; break; }
    { const cb = canBreak(bot, p); if (cb !== 'ok') { note(`collect: skipping ${fmt(p)}: ${cb}${cb === 'blocked' ? ` (${bot.blockAt(p)?.name})` : ''}`); skip.add(key(p)); continue; } }
    job.message = `Getting ${label}: ${broken}/${wanted} (at ${fmt(p)})`;
    if (tower.length && eyeDist(bot, p) > 4.4) await climbDown(bot, tower, tok);
    let ok = eyeDist(bot, p) <= 4.4;
    if (!ok) {
      const ground = groundBelow(bot, p);
      if (p.y - ground >= 4) {
        // a high log: walk to the foot of the tree, then climb
        try { await travel(bot, new Vec3(p.x, ground + 1, p.z), { range: 2, ms: 20000, dig: false, tok }); } catch (e) { if (e instanceof StopError) throw e; }
        ok = eyeDist(bot, p) <= 4.4 || await climbFor(bot, p, tok, tower);
      } else {
        ok = await reach(bot, p, tok, false);
      }
    }
    if (!ok) { note(`collect: skipping ${fmt(p)}: couldn't get within reach (I'm at ${fmt(bot.entity.position)}, ${eyeDist(bot, p).toFixed(1)} blocks off)`); skip.add(key(p)); continue; }
    if (await breakBlock(bot, p)) { broken++; await pickUpNear(bot, p.offset(0.5, 0, 0.5), 4, tok); }
    else { note(`collect: couldn't break ${fmt(p)}`); skip.add(key(p)); }
  }
  if (tower.length) await climbDown(bot, tower, tok);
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
