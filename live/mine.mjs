import { Vec3, registry } from './deps.mjs';
import { sleep, key, note, fmt, loadJson, saveJson, limit, StopError } from './util.mjs';
import { canBreak, isSolid, isOpen, standable, state } from './world.mjs';
import { feet, atCell, walkTo } from './move.mjs';
import { digStep, tunnelToward, breakBlock, placeAt, hasPickaxe, DIRS, DIR_NAMES } from './tunnel.mjs';
import { travel, followRoute } from './nav.mjs';
import { calm, maybeEat } from './guard.mjs';

/*
 * The mine.
 *
 *   entrance ──┐  a straight staircase going down in one direction (1 down, 1 forward)
 *              └─┐
 *                └── landing at Y 16 ── staircase carries on down ── landing at Y -4 ── ...
 *                       │
 *            branch ────┴──── branch      straight tunnels at 90° to the stairs, 100 new
 *                                         blocks per trip (the next trip carries on from the end)
 *
 * While he digs a branch he looks for the wanted ore up to 32 blocks either side. When he's
 * level with some, he digs ONE straight side tunnel to it, takes the whole vein, and walks back
 * to the branch. Every step is remembered and he comes home the same way he went.
 */

const LANDINGS = [16, -4, -24, -44, -58];
const LEVELS = {
  coal: [16, -4], iron: [16, -4, -24, -44], copper: [16, -4], lapis: [-4, -24, -44, 16], gold: [-24, -44, -4, -58],
  redstone: [-58, -44], diamond: [-58, -44], emerald: [16], stone: [16, -4, -24],
};
const DROPS = {
  coal: ['coal'], iron: ['raw_iron'], copper: ['raw_copper'], gold: ['raw_gold'], diamond: ['diamond'], redstone: ['redstone'],
  lapis: ['lapis_lazuli'], emerald: ['emerald'], stone: ['cobblestone', 'cobbled_deepslate'],
};
const BRANCH_PER_TRIP = 100;
const BRANCH_MAX = 400;
const SIDE_REACH = 32;
const SIDE_HEIGHT = 6;
const JUNK = ['cobblestone', 'cobbled_deepslate', 'dirt', 'gravel', 'tuff', 'andesite', 'diorite', 'granite', 'netherrack', 'flint', 'stone', 'deepslate'];

let mine = null;
export function loadMine() {
  const m = loadJson('mine.json', null);
  mine = {
    entrance: m?.entrance ?? { x: -379, y: 29, z: 55 },
    dir: Number.isInteger(m?.dir) ? m.dir : 3,
    tunnels: (m?.tunnels && typeof m.tunnels === 'object') ? m.tunnels : {},
  };
  return mine;
}
function saveMine() { saveJson('mine.json', mine); }
export function getMine() { return mine ?? loadMine(); }
export function setEntrance(pos, dir) {
  mine = { entrance: { x: pos.x, y: pos.y, z: pos.z }, dir, tunnels: {} };
  saveMine();
}

/** Tidy up what the player asked for: 'coal', 'coal_ore', 'diamonds', 'deepslate_iron_ore' -> kind. */
export function oreKind(name) {
  let k = String(name).toLowerCase().trim().replace(/\s+/g, '_');
  k = k.replace(/^deepslate_/, '').replace(/^raw_/, '').replace(/_ore$/, '').replace(/_ingot$/, '');
  if (k === 'lapis_lazuli') k = 'lapis';
  if (['cobblestone', 'cobble', 'cobbled_deepslate', 'deepslate', 'rock'].includes(k)) k = 'stone';
  if (!LEVELS[k] && k.endsWith('s') && LEVELS[k.slice(0, -1)]) k = k.slice(0, -1);
  return LEVELS[k] ? k : null;
}
export const oreKinds = () => Object.keys(LEVELS);

function oreIds(bot, kind) {
  if (kind === 'stone') return new Set();
  const ids = new Set();
  for (const n of [`${kind}_ore`, `deepslate_${kind}_ore`]) {
    const id = bot.registry.blocksByName[n]?.id;
    if (id !== undefined) ids.add(id);
  }
  return ids;
}

function countOf(bot, names) {
  return bot.inventory.items().filter(i => names.includes(i.name)).reduce((s, i) => s + i.count, 0);
}

/** The staircase cells from the entrance down to level toY. */
export function stairCells(m, toY) {
  const [dx, dz] = DIRS[m.dir];
  const out = [];
  let p = new Vec3(m.entrance.x, m.entrance.y, m.entrance.z);
  while (p.y > toY) {
    p = p.offset(dx, -1, dz);
    out.push({ pos: p, landing: false });
    if (LANDINGS.includes(p.y)) {
      p = p.offset(dx, 0, dz); out.push({ pos: p, landing: true });
      if (p.y === toY) break;
      p = p.offset(dx, 0, dz); out.push({ pos: p, landing: false });
    }
  }
  return out;
}

async function tossJunk(bot) {
  let keptFill = 0;
  for (const item of bot.inventory.items()) {
    if (!JUNK.includes(item.name)) continue;
    if ((item.name === 'cobblestone' || item.name === 'cobbled_deepslate') && keptFill < 64) { keptFill += item.count; continue; }
    try { await bot.tossStack(item); await sleep(80); } catch { /* ignore */ }
  }
}
const bagFull = bot => bot.inventory.emptySlotCount() === 0;

async function placeTorch(bot, cell, side) {
  const torch = bot.inventory.items().find(i => i.name === 'torch');
  if (!torch) return false;
  if (bot.blockAt(cell.offset(0, 1, 0))?.name?.includes('torch')) return true; // one's already here
  for (const [px, pz] of [side, [-side[0], -side[1]]]) {
    const ref = bot.blockAt(cell.offset(px, 1, pz));
    if (!isSolid(ref)) continue;
    try {
      await bot.equip(torch, 'hand');
      await limit(bot.placeBlock(ref, new Vec3(-px, 0, -pz)), 2500);
      return true;
    } catch { /* try the other wall */ }
  }
  return false;
}

/** Stand where the things he just dug out can be picked up. */
async function collectDrops(bot, around, tok) {
  await sleep(350);
  for (let round = 0; round < 4; round++) {
    tok?.check();
    const me = bot.entity.position;
    const drops = Object.values(bot.entities).filter(e => e && e.name === 'item' && e.position && e.isValid !== false &&
      e.position.distanceTo(around.offset(0.5, 0.5, 0.5)) <= 4.5);
    const far = drops.filter(d => Math.max(Math.abs(d.position.x - me.x), Math.abs(d.position.z - me.z)) > 1.2 ||
      d.position.y - me.y > 2.2 || d.position.y - me.y < -0.6);
    if (far.length === 0) { if (drops.length) await sleep(250); return; }
    const d = far[0];
    const cell = d.position.floored();
    let done = false;
    const spots = [cell, cell.offset(0, -1, 0)];
    for (const [dx, dz] of DIRS) { spots.push(cell.offset(dx, 0, dz), cell.offset(dx, -1, dz)); }
    for (const s of spots) {
      if (!standable(bot, s)) continue;
      if (await walkTo(bot, s, 4000, tok)) { done = true; break; }
    }
    if (!done) {
      const t = await tunnelToward(bot, cell, { maxSteps: 4, reach: 0, tok });
      if (t.status !== 'arrived' && t.steps === 0) return; // can't get at it
    }
    await sleep(300);
  }
}

/** Every ore block joined on to the one at `seed` (touching, including corners). */
function veinOf(bot, ids, seed) {
  const seen = new Set([key(seed)]);
  const out = [seed];
  for (let i = 0; i < out.length && out.length < 60; i++) {
    const p = out[i];
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
      if (!dx && !dy && !dz) continue;
      const q = p.offset(dx, dy, dz);
      if (seen.has(key(q))) continue;
      seen.add(key(q));
      const b = bot.blockAt(q);
      if (b && ids.has(b.type)) out.push(q);
    }
  }
  return out;
}

/** Mine the ore at `seed` and the rest of its vein (and nothing else). */
async function mineVein(bot, ids, ctx, seed) {
  const vein = veinOf(bot, ids, seed);
  const skip = new Set();
  let moves = 0;
  for (let round = 0; round < 40; round++) {
    ctx.tok.check();
    await calm(bot, ctx.tok);
    if (ctx.done()) return;
    const me = feet(bot);
    const eye = bot.entity.position.offset(0, 1.62, 0);
    const near = vein
      .filter(p => !skip.has(key(p)) && ids.has(bot.blockAt(p)?.type))
      .sort((a, b) => eye.distanceTo(a.offset(0.5, 0.5, 0.5)) - eye.distanceTo(b.offset(0.5, 0.5, 0.5)));
    if (near.length === 0) return;
    const inReach = near.find(p => eye.distanceTo(p.offset(0.5, 0.5, 0.5)) <= 4.4 && !(p.x === me.x && p.z === me.z && p.y < me.y));
    if (inReach) {
      const ok = canBreak(bot, inReach);
      if (ok !== 'ok') { skip.add(key(inReach)); continue; }
      const gone = await breakBlock(bot, inReach);
      if (!gone) { skip.add(key(inReach)); continue; }
      ctx.mined++;
      await collectDrops(bot, inReach, ctx.tok);
      // a hole left in the floor he walks on gets filled in again
      for (const c of ctx.route.slice(-6)) {
        if (inReach.x === c.x && inReach.z === c.z && inReach.y === c.y - 1 && !atCell(bot, c)) await placeAt(bot, inReach);
      }
      continue;
    }
    // more of the vein just out of reach: a step or two towards it
    if (moves >= 10) return;
    const next = near[0];
    const before = feet(bot);
    const t = await tunnelToward(bot, next, { maxSteps: 3, reach: 1, tok: ctx.tok, route: ctx.route });
    moves++;
    const after = feet(bot);
    if (after.equals(before)) skip.add(key(next)); // couldn't get any nearer (or it's under his feet): leave it
  }
}

/** Take any wanted ore he can reach from where he stands in the tunnel. */
async function takeOreInReach(bot, ids, ctx) {
  if (ids.size === 0) return;
  const me = feet(bot);
  const eye = bot.entity.position.offset(0, 1.62, 0);
  for (let dx = -3; dx <= 3; dx++) for (let dy = -2; dy <= 3; dy++) for (let dz = -3; dz <= 3; dz++) {
    const p = me.offset(dx, dy, dz);
    const b = bot.blockAt(p);
    if (!b || !ids.has(b.type)) continue;
    if (eye.distanceTo(p.offset(0.5, 0.5, 0.5)) > 4.4) continue;
    // only ore that touches the tunnel (he can see it), unless it's right next to him
    const touching = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]
      .some(([ox, oy, oz]) => isOpen(bot.blockAt(p.offset(ox, oy, oz))));
    if (!touching) continue;
    const stance = feet(bot);
    const sub = { ...ctx, route: [stance] };
    await mineVein(bot, ids, sub, p);
    ctx.mined = sub.mined;
    if (!atCell(bot, stance)) {
      await followRoute(bot, [...sub.route].reverse(), ctx.tok);
      if (!atCell(bot, stance)) await travel(bot, stance, { range: 0, ms: 30000, tok: ctx.tok });
      if (!atCell(bot, stance)) await walkTo(bot, stance, 5000, ctx.tok);
    }
    return;
  }
}

/** One straight side tunnel from the branch to some ore, mine the vein, walk back. */
async function sideTrip(bot, from, ore, ids, ctx) {
  const route = [from];
  const targetY = ore.y > from.y ? ore.y - 1 : ore.y;
  // stop one short of the ore, on the branch's side of it
  const sx = Math.sign(ore.x - from.x), sz = Math.sign(ore.z - from.z);
  const target = new Vec3(ore.x - sx, targetY, ore.z - sz);
  note(`side tunnel from ${fmt(from)} to ore at ${fmt(ore)}`);
  const t = await tunnelToward(bot, target, { maxSteps: SIDE_REACH + 4, reach: 0, tok: ctx.tok, route });
  if (t.status === 'arrived' || t.steps > 0) {
    const sub = { ...ctx, route };
    await mineVein(bot, ids, sub, ore);
    // while he's here: any other bits of the same ore close by (saves a whole extra tunnel)
    for (let extra = 0; extra < 5 && !ctx.done(); extra++) {
      const more = bot.findBlocks({ matching: [...ids], maxDistance: 7, count: 30 })
        .filter(p => !ctx.visited.has(key(p)) && canBreak(bot, p) === 'ok' &&
          // not ore the main tunnel will pass anyway
          (sx !== 0 ? Math.abs(p.x - from.x) : Math.abs(p.z - from.z)) >= 4);
      if (more.length === 0) break;
      const o = more[0];
      ctx.visited.add(key(o));
      await tunnelToward(bot, new Vec3(o.x, o.y > feet(bot).y ? o.y - 1 : o.y, o.z), { maxSteps: 7, reach: 1, tok: ctx.tok, route });
      await mineVein(bot, ids, sub, o);
    }
    ctx.mined = sub.mined;
  }
  if (t.status !== 'arrived') note(`side tunnel stopped: ${t.status}${t.last ? ` at ${fmt(t.last.at)} (${t.last.detail})` : ''}`);
  // back to the branch the way he came
  if (!atCell(bot, from)) {
    const ok = await followRoute(bot, [...route].reverse(), ctx.tok);
    if (!ok || !atCell(bot, from)) {
      // near enough is fine (someone may be standing in the way): the next step sorts it out
      try { await travel(bot, from, { range: 0, ms: 60000, tok: ctx.tok }); }
      catch (e) { if (e instanceof StopError) throw e; note(`side tunnel return: ${e.message}`); }
    }
    if (!atCell(bot, from)) await walkTo(bot, from, 5000, ctx.tok);
  }
  return t.status === 'danger' ? 'danger' : 'ok';
}

const pickCount = bot => bot.inventory.items().filter(i => i.name.endsWith('_pickaxe')).reduce((s, i) => s + i.count, 0);
async function tool(name, args) {
  const t = registry?.get?.(name);
  if (!t) return { ok: false, text: `no ${name} tool` };
  try {
    const res = await t.run(args);
    const text = res?.content?.[0]?.text ?? '';
    return { ok: !res?.isError && !/^(Can't|Failed|Unknown|No )/.test(text) && !/needs a crafting table/.test(text), text };
  } catch (e) { return { ok: false, text: String(e?.message ?? e) }; }
}

/**
 * Get ready for a trip with what he's carrying: sticks from planks or logs, stone pickaxes from
 * cobblestone (up to 3 pickaxes in the bag), torches from coal. Spare pickaxes are also taken
 * from the drop-off chest if he has none. Returns notes about anything he couldn't sort out.
 */
export async function kitUp(bot, tok) {
  const notes = [];
  const count = names => countOf(bot, names);
  const wantPicks = Math.max(0, 3 - pickCount(bot));
  const wantTorch = count(['torch']) < 16 && count(['coal', 'charcoal']) > 0;
  if (wantPicks === 0 && !wantTorch) return notes;
  // sticks
  const sticksNeeded = wantPicks * 2 + (wantTorch ? 4 : 0);
  if (count(['stick']) < sticksNeeded) {
    const log = bot.inventory.items().find(i => i.name.endsWith('_log') || i.name.endsWith('_stem'));
    const planks = () => bot.inventory.items().filter(i => i.name.endsWith('_planks')).reduce((s, i) => s + i.count, 0);
    if (planks() < 2 && log) await tool('craft', { item: log.name.replace(/^stripped_/, '').replace(/_(log|stem)$/, '_planks'), times: Math.min(log.count, 2) });
    if (planks() >= 2) await tool('craft', { item: 'stick', times: Math.min(Math.floor(planks() / 2), Math.ceil((sticksNeeded - count(['stick'])) / 4)) });
  }
  tok?.check();
  // pickaxes
  const makePicks = Math.min(wantPicks, Math.floor(count(['stick']) / 2), Math.floor(count(['cobblestone']) / 3));
  if (makePicks > 0) {
    const r = await tool('craft', { item: 'stone_pickaxe', times: makePicks });
    note(`kit: ${r.text}`);
    if (!r.ok) notes.push(`couldn't make pickaxes (${r.text})`);
  }
  tok?.check();
  if (pickCount(bot) === 0 && state.dropoff) {
    const c = state.dropoff;
    for (const name of ['diamond_pickaxe', 'iron_pickaxe', 'stone_pickaxe']) {
      await tool('withdraw-from-chest', { itemName: name, count: 2, x: c.x, y: c.y, z: c.z });
      if (pickCount(bot) > 0) { note(`kit: took ${name} from the chest`); break; }
    }
  }
  if (pickCount(bot) === 0) notes.push('no pickaxe, and nothing to make one with (needs 2 sticks and 3 cobblestone)');
  tok?.check();
  // torches
  if (count(['torch']) < 16 && count(['coal', 'charcoal']) > 0 && count(['stick']) > 0) {
    const times = Math.min(8, count(['stick']), count(['coal', 'charcoal']));
    const r = await tool('craft', { item: 'torch', times });
    note(`kit: ${r.text}`);
  }
  if (count(['torch']) === 0) notes.push('no torches (needs sticks and coal), so the tunnels stay dark');
  return notes;
}

function pickBranch(kind) {
  for (const level of LEVELS[kind]) {
    if (level >= mine.entrance.y) continue;
    const t = (mine.tunnels[level] ??= {});
    for (const side of ['R', 'L']) {
      const b = (t[side] ??= { len: 0, blocked: false });
      if (!b.blocked && !b.closed && b.len < BRANCH_MAX) return { level, side, b };
    }
  }
  return null;
}

/**
 * A whole mining trip. Returns the message to report.
 */
export async function mineTrip(bot, job, kind, wanted, extras = []) {
  const tok = job.tok;
  const m = getMine();
  const ids = oreIds(bot, kind);
  if (kind !== 'stone') for (const k of extras) for (const id of oreIds(bot, k)) ids.add(id); // also taken when seen
  const drops = DROPS[kind] ?? [];
  const visited = new Set();
  let before = new Map();

  job.message = 'Getting kit together';
  const kitNotes = await kitUp(bot, tok);
  if (!hasPickaxe(bot)) return `Can't go mining: ${kitNotes.join('; ') || 'no pickaxe'}.`;
  const baseCount = countOf(bot, drops); // (making torches may have used some coal)
  const got = () => countOf(bot, drops) - baseCount;
  job.live = () => `Got ${got()} of ${wanted} ${kind} so far.`;
  const ctx = { tok, mined: 0, route: [], visited, done: () => got() >= wanted };
  for (const i of bot.inventory.items()) before.set(i.name, (before.get(i.name) ?? 0) + i.count);
  const pick = pickBranch(kind);
  if (!pick) return `Every ${kind} tunnel I'm allowed is used up or blocked. Set a new mine entrance, or tell me to clear the blocked ones.`;
  saveMine();
  const { level, side, b: branch } = pick;
  const entrance = new Vec3(m.entrance.x, m.entrance.y, m.entrance.z);
  const stairs = stairCells(m, level);
  const allow = new Set();
  for (const s of stairs) for (let h = -1; h < 3; h++) allow.add(key(s.pos.offset(0, h, 0)));
  const landing = stairs[stairs.length - 1]?.pos;
  if (!landing || landing.y !== level) return `Can't work out the stairs to Y ${level}.`;
  const [ddx, ddz] = DIRS[m.dir];
  const sideDir = DIRS[(m.dir + (side === 'R' ? 1 : 3)) % 4];
  const [bx, bz] = sideDir;
  const homeRoute = [entrance, ...stairs.map(s => s.pos)];
  const branchRoute = [landing];
  let reason = '';
  let stopped = false;

  const check = () => {
    if (got() >= wanted) return 'done';
    if (bot.health <= 8) return 'low health';
    if (!hasPickaxe(bot)) return 'no pickaxe left';
    return '';
  };

  try {
    // ---- 1. To the entrance ----
    job.message = 'Going to the mine entrance';
    await travel(bot, entrance, { range: 0, ms: 240000, tok });
    if (!atCell(bot, entrance)) await walkTo(bot, entrance, 8000, tok);

    // ---- 2. Down the stairs (digging whatever isn't dug yet) ----
    let prev = entrance;
    for (let i = 0; i < stairs.length && !reason; i++) {
      const { pos } = stairs[i];
      job.message = `Stairs, Y ${pos.y} (going to Y ${level})`;
      const r = await digStep(bot, prev, pos, { allow, tok });
      if (!r.ok) {
        reason = r.why === 'danger' ? `lava or water in the stairwell at ${fmt(r.at)}` : `stairwell stopped at ${fmt(r.at)}: ${r.why} (${r.detail})`;
        break;
      }
      prev = pos;
      if (i % 10 === 9) await placeTorch(bot, pos, sideDir);
      if (bot.health <= 8) reason = 'low health';
    }

    // ---- 3. The branch ----
    if (!reason) {
      // walk the part dug on earlier trips
      for (let n = 1; n <= branch.len; n++) branchRoute.push(landing.offset(bx * n, 0, bz * n));
      if (branch.len > 0) {
        job.message = `Walking along the ${side === 'R' ? 'right' : 'left'} branch at Y ${level} (${branch.len} blocks)`;
        const ok = await followRoute(bot, branchRoute, tok);
        if (!ok) reason = `couldn't walk along the old branch (at ${fmt(bot.entity.position)})`;
      }
      const startLen = branch.len;
      let candidates = [];
      const alongOf = p => (bx !== 0 ? p.x : p.z);
      const acrossOf = p => (bx !== 0 ? p.z : p.x);
      while (!reason && branch.len < startLen + BRANCH_PER_TRIP && branch.len < BRANCH_MAX) {
        reason = check(); if (reason) break;
        await maybeEat(bot);
        if (bagFull(bot)) { await tossJunk(bot); if (bagFull(bot)) { reason = 'bag full'; break; } }
        const n = branch.len + 1;
        const cur = branchRoute[branchRoute.length - 1];
        const next = landing.offset(bx * n, 0, bz * n);
        job.message = `${side === 'R' ? 'Right' : 'Left'} branch at Y ${level}: ${n} blocks out, got ${got()}/${wanted}`;
        const r = await digStep(bot, cur, next, { tok });
        if (!r.ok) {
          reason = r.why === 'danger' ? `lava or water ahead at ${fmt(r.at)}` : `main tunnel stopped at ${fmt(r.at)}: ${r.why} (${r.detail})`;
          if (r.why !== 'move') { branch.blocked = true; branch.why = reason; } // couldn't walk in = try again next trip
          saveMine();
          break;
        }
        branchRoute.push(next);
        branch.len = n;
        if (n % 5 === 0) saveMine();
        if (n % 12 === 6) await placeTorch(bot, next, [ddx, ddz]);
        ctx.route = branchRoute;
        if (ids.size === 0) continue; // just after stone: the tunnel itself is the haul
        await takeOreInReach(bot, ids, ctx);
        if (ctx.done()) break;
        // look for ore either side
        if (n % 3 === 1 || candidates.length === 0) {
          candidates = bot.findBlocks({ matching: [...ids], maxDistance: SIDE_REACH + 2, count: 300 })
            .filter(p => !visited.has(key(p)));
        }
        const level_with = candidates.filter(p => {
          if (visited.has(key(p)) || alongOf(p) !== alongOf(next)) return false;
          const across = Math.abs(acrossOf(p) - acrossOf(next));
          const up = Math.abs((p.y > next.y ? p.y - 1 : p.y) - next.y);
          if (!(across >= 2 && across <= SIDE_REACH && up <= SIDE_HEIGHT && up <= across - 1)) return false;
          return canBreak(bot, p) === 'ok'; // not if lava or water is touching it, or it's in the base
        }).sort((a, c) => Math.abs(acrossOf(a) - acrossOf(next)) - Math.abs(acrossOf(c) - acrossOf(next)));
        for (const ore of level_with) {
          if (ctx.done()) break;
          visited.add(key(ore));
          const blk = bot.blockAt(ore);
          if (!blk || !ids.has(blk.type)) continue; // already taken as part of another vein
          job.message = `Side tunnel to ${kind} at ${fmt(ore)}, got ${got()}/${wanted}`;
          await sideTrip(bot, next, ore, ids, ctx);
          reason = check(); if (reason) break;
        }
      }
      saveMine();
      if (!reason && ctx.done()) reason = 'done';
      if (!reason) reason = branch.len >= BRANCH_MAX ? 'end of this branch' : `dug ${BRANCH_PER_TRIP} blocks of branch this trip`;
    }
  } catch (e) {
    if (e instanceof StopError) { stopped = true; reason = e.message; }
    else { reason = `problem: ${e?.message ?? e}`; note(`mine trip error: ${e?.stack ?? e}`); }
  }
  saveMine();

  // ---- 4. Home the same way ----
  let homeNote = '';
  if (!stopped && bot.health > 0) {
    try {
      job.message = `Coming back (${reason})`;
      const here = feet(bot);
      const onBranch = branchRoute.findIndex(c => c.x === here.x && c.z === here.z && Math.abs(c.y - here.y) <= 1);
      const onStairs = homeRoute.some(c => c.x === here.x && c.z === here.z && Math.abs(c.y - here.y) <= 1);
      if (onBranch > 0) await followRoute(bot, branchRoute.slice(0, onBranch + 1).reverse(), tok);
      else if (onBranch < 0 && !onStairs) {
        // somewhere off the branch (a side tunnel): get back onto it first
        try { await travel(bot, landing, { range: 0, ms: 120000, tok }); } catch (e) { if (e instanceof StopError) throw e; }
      }
      const ok = await followRoute(bot, [...homeRoute].reverse(), tok, { allow });
      if (!ok || !atCell(bot, entrance)) await travel(bot, entrance, { range: 1, ms: 240000, tok });
    } catch (e) {
      if (e instanceof StopError) stopped = true;
      homeNote = ` I didn't make it back to the entrance: I'm at ${fmt(bot.entity.position)}.`;
      note(`mine trip return: ${e?.message ?? e}`);
    }
  }

  const finalGot = got();
  if (!stopped && bot.health > 0 && !homeNote) { try { await kitUp(bot, tok); } catch { /* fine */ } }
  const gained = [];
  const gainedItems = [];
  const after = new Map();
  for (const i of bot.inventory.items()) after.set(i.name, (after.get(i.name) ?? 0) + i.count);
  for (const [name, n] of after) {
    const diff = n - (before.get(name) ?? 0);
    if (diff > 0 && (!JUNK.includes(name) || (kind === 'stone' && drops.includes(name)))) { gained.push(`${diff} ${name}`); gainedItems.push([name, diff]); }
  }
  const haul = gained.join(', ') || 'nothing';

  // ---- 5. Unload into the drop-off chest, if one is set ----
  const chest = state.dropoff;
  if (chest && !stopped && bot.health > 0 && !homeNote && gainedItems.length > 0) {
    job.message = 'Taking it to the chest';
    const put = registry?.get?.('deposit-to-chest');
    let stored = 0;
    let problem = '';
    for (const [name, diff] of gainedItems) {
      if (tok.stopped) break;
      try {
        const res = await put.run({ itemName: name, count: diff, x: chest.x, y: chest.y, z: chest.z });
        const text = res?.content?.[0]?.text ?? '';
        if (res?.isError) { problem = text; break; }
        stored++;
      } catch (e) { problem = String(e?.message ?? e); break; }
    }
    homeNote = problem
      ? ` Couldn't put it in the chest at ${chest.x}, ${chest.y}, ${chest.z}: ${problem}`
      : ` Put it all in the chest at ${chest.x}, ${chest.y}, ${chest.z}.`;
    if (stored > 0 && problem) homeNote += ' (Some of it went in.)';
  }
  const head = reason === 'done' ? `Got ${finalGot} ${kind}.` : `Stopped early: ${reason}. Got ${finalGot} of ${wanted} ${kind}.`;
  const kit = kitNotes.length ? ` Note: ${kitNotes.join('; ')}.` : '';
  return `${head}${kit} Brought back: ${haul}. ${side === 'R' ? 'Right' : 'Left'} branch at Y ${level} is now ${branch.len} blocks long.${homeNote} Now at ${fmt(bot.entity.position)}.`;
}

/**
 * If he's down the mine and wants to be somewhere up top, go up his own stairs to the entrance
 * (never dig a new way up). Returns true if he ended at the entrance.
 */
export async function leaveMine(bot, target, tok) {
  const m = getMine();
  const e = m.entrance;
  const here = feet(bot);
  if (here.y >= e.y - 2) return false;                 // not below the entrance
  if (target.y < e.y - 2) return false;                // going somewhere inside the mine
  if (Math.hypot(here.x - e.x, here.z - e.z) > 250) return false;
  const stairs = [new Vec3(e.x, e.y, e.z), ...stairCells(m, LANDINGS[LANDINGS.length - 1]).map(c => c.pos)];
  // only the part that's actually been dug
  let last = 0;
  for (let i = 1; i < stairs.length; i++) { if (standable(bot, stairs[i])) last = i; else break; }
  if (last < 2) return false;
  // nearest dug stair cell that's level with him or a little above (so the way to it is flat or up)
  let best = -1, bestD = Infinity;
  for (let i = 0; i <= last; i++) {
    const c = stairs[i];
    const d = Math.hypot(c.x - here.x, c.z - here.z) + Math.abs(c.y - here.y) * 2;
    if (d < bestD) { bestD = d; best = i; }
  }
  note(`leaving the mine by the stairs (joining them at ${fmt(stairs[best])})`);
  if (!atCell(bot, stairs[best])) {
    if (!(await walkTo(bot, stairs[best], 60000, tok))) {
      const t = await tunnelToward(bot, stairs[best], { maxSteps: 40, reach: 0, tok });
      if (!atCell(bot, stairs[best]) && t.status !== 'arrived') { note(`couldn't reach the stairs: ${t.status}`); return false; }
    }
  }
  const ok = await followRoute(bot, stairs.slice(0, best + 1).reverse(), tok);
  return ok;
}

export function mineInfo() {
  const m = getMine();
  const lines = [`Entrance (${m.entrance.x}, ${m.entrance.y}, ${m.entrance.z}), stairs go ${DIR_NAMES[m.dir]}.`];
  for (const [level, t] of Object.entries(m.tunnels)) {
    for (const side of ['R', 'L']) {
      const b = t[side];
      if (!b || (!b.len && !b.blocked && !b.closed)) continue;
      const compass = DIR_NAMES[(m.dir + (side === 'R' ? 1 : 3)) % 4];
      lines.push(`Y ${level} main tunnel going ${compass}: ${b.len} blocks${b.closed ? ', closed by the player (not used)' : ''}${b.blocked ? `, blocked (${b.why ?? ''})` : ''}`);
    }
  }
  return lines.join('\n');
}

/** Close (or reopen) the main tunnel going a compass direction, on one level or all of them. */
export function closeBranch(compass, level, closed = true) {
  const m = getMine();
  const side = ['R', 'L'].find(sd => DIR_NAMES[(m.dir + (sd === 'R' ? 1 : 3)) % 4] === compass);
  if (!side) return `The main tunnels here go ${DIR_NAMES[(m.dir + 1) % 4]} and ${DIR_NAMES[(m.dir + 3) % 4]}, not ${compass}.`;
  const levels = level === undefined || level === null ? LANDINGS : [Number(level)];
  for (const lv of levels) {
    const t = (m.tunnels[lv] ??= {});
    const b = (t[side] ??= { len: 0, blocked: false });
    b.closed = closed;
  }
  saveMine();
  return `Main tunnel going ${compass} ${closed ? 'closed' : 'reopened'} on ${levels.length > 1 ? 'every level' : `Y ${levels[0]}`}.`;
}

export function unblockBranches() {
  const m = getMine();
  for (const t of Object.values(m.tunnels)) for (const side of ['R', 'L']) if (t[side]) { t[side].blocked = false; delete t[side].why; }
  saveMine();
}
export { state as _state };
