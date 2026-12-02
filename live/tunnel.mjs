import { Vec3 } from './deps.mjs';
import { sleep, key, note, limit, fmt } from './util.mjs';
import { canBreak, isSolid, isOpen, isLiquid, isHot, isFalling, inBaseZone, dropBelow } from './world.mjs';
import { walkTo, nudgeInto, atCell, feet } from './move.mjs';
import { calm } from './guard.mjs';

/*
 * Digging by hand, one step at a time, in straight lines.
 *
 * A "cell" is the block his feet are in. Every step goes to a cell next door (north, south,
 * east or west), on the same level or one up or one down, so tunnels are straight and slopes
 * are staircases. He never digs the block he is standing on.
 *
 * Before anything is broken the whole step is checked: nothing protected, nothing in the base,
 * no lava or water touching it, and solid ground to stand on at the other end.
 */

const FILLERS = ['cobblestone', 'cobbled_deepslate', 'dirt', 'netherrack', 'tuff', 'andesite', 'diorite', 'granite', 'stone', 'deepslate'];
const TOOLS = ['_pickaxe', '_shovel', '_axe', '_hoe', 'shears'];

export const DIRS = [[1, 0], [0, 1], [-1, 0], [0, -1]]; // east, south, west, north
export const DIR_NAMES = ['east', 'south', 'west', 'north'];

export async function equipFor(bot, block) {
  const tools = bot.inventory.items().filter(i => TOOLS.some(s => i.name.endsWith(s)));
  let best = null;
  let bestTime = Infinity;
  for (const tool of tools) {
    let t = Infinity;
    try { t = block.digTime(tool.type, false, false, false, [], []); } catch { t = Infinity; }
    if (block.harvestTools && !block.harvestTools[tool.type]) t *= 10; // wouldn't drop anything
    if (t < bestTime) { bestTime = t; best = tool; }
  }
  if (best && bot.heldItem?.type !== best.type) {
    try { await bot.equip(best, 'hand'); } catch { /* dig bare-handed */ }
  }
}

export function hasPickaxe(bot) { return bot.inventory.items().some(i => i.name.endsWith('_pickaxe')); }
export function fillerCount(bot) {
  return bot.inventory.items().filter(i => FILLERS.includes(i.name)).reduce((s, i) => s + i.count, 0);
}

/** Break one block (already checked as allowed). True if it's gone. */
export async function breakBlock(bot, pos) {
  const b = bot.blockAt(pos);
  if (!b || isOpen(b)) return true;
  await equipFor(bot, b);
  let ms = 4000;
  try { ms += bot.digTime(b); } catch { ms += 4000; }
  const r = await limit(bot.dig(b, true), ms);
  if (!r.ok) {
    try { bot.stopDigging(); } catch { /* ignore */ }
    await sleep(150);
  }
  await sleep(40);
  const after = bot.blockAt(pos);
  return !!after && (isOpen(after) || after.type !== b.type);
}

/** Clear a cell, digging again if gravel or sand falls into it. true, or 'blocked' / 'danger'. */
async function clearCell(bot, pos, opts) {
  let waits = 0;
  for (let tries = 0; tries < 16; tries++) {
    opts.tok?.check();
    const r = canBreak(bot, pos, opts);
    if (r === 'open') {
      // wait for anything loose above to finish falling in
      const above = bot.blockAt(pos.offset(0, 1, 0));
      if (tries > 0 && waits < 3 && isFalling(above)) { waits++; await sleep(400); continue; }
      return true;
    }
    if (r !== 'ok') return r;
    const eye = bot.entity.position.offset(0, 1.62, 0);
    if (eye.distanceTo(pos.offset(0.5, 0.5, 0.5)) > 5) return 'blocked';
    await calm(bot, opts.tok); // not while he's fighting something off
    await breakBlock(bot, pos);
    if (isFalling(bot.blockAt(pos.offset(0, 1, 0)))) await sleep(450);
  }
  return 'blocked';
}

/** Put a block at pos (to stand on). Never in the base. True if there's now something solid there. */
export async function placeAt(bot, pos, { allow = null, depth = 0 } = {}) {
  if (isSolid(bot.blockAt(pos))) return true;
  const here = bot.blockAt(pos);
  if (!here || isLiquid(here) || isHot(here)) return false;
  if (!(allow && allow.has(key(pos))) && inBaseZone(bot, pos)) return false;
  const item = bot.inventory.items().find(i => FILLERS.includes(i.name));
  if (!item) return false;
  for (const [dx, dy, dz] of [[0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0]]) {
    const ref = bot.blockAt(pos.offset(dx, dy, dz));
    if (!isSolid(ref)) continue;
    try {
      await bot.equip(item, 'hand');
      await limit(bot.placeBlock(ref, new Vec3(-dx, -dy, -dz)), 3000);
    } catch { /* check below */ }
    await sleep(120);
    if (isSolid(bot.blockAt(pos))) return true;
  }
  // Nothing next to it to build against (open cave): first put in a block that IS next to
  // something solid, nearest him, then build off that.
  if (depth < 2) {
    const me = bot.entity.position;
    const around = [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, -1, 0]] // (never the space above: he needs to stand there)
      .map(([dx, dy, dz]) => pos.offset(dx, dy, dz))
      .filter(q => { const b = bot.blockAt(q); return b && isOpen(b) && !(Math.floor(me.x) === q.x && Math.floor(me.z) === q.z && q.y >= Math.floor(me.y) && q.y <= Math.floor(me.y) + 1); })
      .sort((a, b) => a.distanceTo(me) - b.distanceTo(me));
    for (const q of around.slice(0, 3)) {
      if (await placeAt(bot, q, { allow, depth: depth + 1 })) {
        const ref = bot.blockAt(q);
        try {
          const item2 = bot.inventory.items().find(i => FILLERS.includes(i.name));
          if (!item2) return false;
          await bot.equip(item2, 'hand');
          await limit(bot.placeBlock(ref, new Vec3(pos.x - q.x, pos.y - q.y, pos.z - q.z)), 3000);
        } catch { /* check below */ }
        await sleep(120);
        if (isSolid(bot.blockAt(pos))) return true;
      }
    }
  }
  return false;
}

const fail = (why, pos, detail = '') => ({ ok: false, why, at: pos, detail });

/**
 * Dig (if needed) and step from `from` to the neighbouring cell `to`.
 * Returns { ok: true } or { ok: false, why, at, detail } where why is:
 *   'blocked'  something he mustn't or can't break is in the way
 *   'danger'   lava or water
 *   'gap'      no floor at the other end and nothing to fill it with
 *   'move'     dug it but couldn't walk in
 */
export async function digStep(bot, from, to, { allow = null, tok = null } = {}) {
  tok?.check();
  await calm(bot, tok);
  if (!atCell(bot, from)) {
    if (!(await walkTo(bot, from, 4000, tok))) return fail('move', from, `not at the start of the step (at ${fmt(bot.entity.position)})`);
  }
  const dy = to.y - from.y;
  const cells = [to.offset(0, 1, 0), to];              // head first, so loose blocks fall before he steps in
  if (dy < 0) cells.unshift(to.offset(0, 2, 0));       // head room while stepping down
  if (dy > 0) cells.unshift(from.offset(0, 2, 0));     // head room to jump up
  const planned = new Set(cells.map(key));
  const opts = { allow, planned, tok };

  // 1. Check the whole step before breaking anything
  for (const c of cells) {
    const r = canBreak(bot, c, opts);
    if (r === 'blocked' || r === 'danger') return fail(r, c, bot.blockAt(c)?.name ?? 'not loaded');
  }
  const floorPos = to.offset(0, -1, 0);
  const floor = bot.blockAt(floorPos);
  if (!floor) return fail('blocked', floorPos, 'not loaded');
  if (isLiquid(floor) || isHot(floor)) return fail('danger', floorPos, floor.name);
  if (!isSolid(floor) && dropBelow(bot, to) >= 8) {
    // a deep hole: only carry on if he can bridge it
    if (!bot.inventory.items().some(i => FILLERS.includes(i.name))) return fail('gap', floorPos, 'deep drop and nothing to bridge with');
  }

  // 2. Dig
  for (const c of cells) {
    const r = await clearCell(bot, c, opts);
    if (r !== true) return fail(r, c, bot.blockAt(c)?.name ?? '');
  }
  // digging may have uncovered lava or water
  for (const c of cells) {
    const b = bot.blockAt(c);
    if (isLiquid(b) || isHot(b)) return fail('danger', c, b.name);
  }

  // 3. Make sure there's a floor
  if (!isSolid(bot.blockAt(floorPos))) {
    if (!(await placeAt(bot, floorPos, { allow }))) return fail('gap', floorPos, 'no floor and could not place one');
  }

  // 4. Step in
  if (await walkTo(bot, to, 5000, tok)) return { ok: true };
  if (await walkTo(bot, to, 5000, tok)) return { ok: true };
  if (await nudgeInto(bot, to, tok)) return { ok: true };
  return fail('move', to, `dug it but could not step in (at ${fmt(bot.entity.position)})`);
}

/**
 * Tunnel in straight lines towards a target: first along the longer side, then the shorter,
 * with stairs for any height difference. Stops after maxSteps.
 * Returns { status, steps } where status is 'arrived', 'more' (ran out of steps), 'steep' (the
 * target is more up/down than across: stairs can't get there) or the reason a step failed.
 */
export async function tunnelToward(bot, target, { maxSteps = 16, reach = 1, allow = null, tok = null, route = null } = {}) {
  let steps = 0;
  let axisFirst = null;
  let last = null;
  for (;;) {
    tok?.check();
    const cur = feet(bot);
    const ddx = target.x - cur.x, ddz = target.z - cur.z, ddy = target.y - cur.y;
    const across = Math.abs(ddx) + Math.abs(ddz);
    if (across <= reach && Math.abs(ddy) <= 1) return { status: 'arrived', steps };
    if (Math.abs(ddy) > across) return { status: 'steep', steps, last };
    if (steps >= maxSteps) return { status: 'more', steps };
    if (axisFirst === null) axisFirst = Math.abs(ddx) >= Math.abs(ddz) ? 'x' : 'z';
    const dirs = [];
    const xDir = ddx ? [Math.sign(ddx), 0] : null;
    const zDir = ddz ? [0, Math.sign(ddz)] : null;
    if (axisFirst === 'x') { if (xDir) dirs.push(xDir); if (zDir) dirs.push(zDir); }
    else { if (zDir) dirs.push(zDir); if (xDir) dirs.push(xDir); }
    const sy = Math.sign(ddy);
    let stepped = false;
    for (const [hx, hz] of dirs) {
      const tries = sy !== 0 ? [sy, 0] : [0];
      for (const y of tries) {
        // a flat step is only worth it if there's still room to make up the height later
        if (y === 0 && sy !== 0 && Math.abs(ddy) > across - 1) continue;
        const to = cur.offset(hx, y, hz);
        const r = await digStep(bot, cur, to, { allow, tok });
        if (r.ok) { stepped = true; route?.push(to); break; }
        last = r;
        if (r.why === 'move') break;
      }
      if (stepped) break;
    }
    if (!stepped) return { status: last?.why ?? 'blocked', steps, last };
    steps++;
  }
}
