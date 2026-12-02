import { setDeps, Vec3, getBot, goals } from './deps.mjs';
import { sleep, note, recentNotes, fmt, StopError } from './util.mjs';
import { state, saveState, resetProtected, protectedNames, clearZoneCache, isOpen, isSolid, isLiquid, isProtectedName, inBaseZone } from './world.mjs';
import { newToken, endToken, startJob, stopAll as stopJobs, isBusy as jobBusy, statusText, currentJob } from './jobs.mjs';
import { setupMoves, useWalk, resetMoves, feet } from './move.mjs';
import { travel as travelTo, setExitHelper } from './nav.mjs';
import { attachGuard, isFighting, hostileCount, nearestHostile, wearArmour } from './guard.mjs';
import { loadTrail, saveTrail, record, breakTrail, trailSize, clearTrail } from './trail.mjs';
import { loadMine, getMine, setEntrance, mineTrip, oreKind, oreKinds, mineInfo, unblockBranches, closeBranch, leaveMine } from './mine.mjs';
import { digArea, collect, blockIdsFor } from './work.mjs';
import { hasPickaxe, DIR_NAMES } from './tunnel.mjs';

export const version = '3.4.0';
export const ownsMovements = true; // tells the shell not to fiddle with the route planner's settings

let detach = null;     // undoes everything attached to the current bot
let attachedTo = null;
let commandTokens = 0;

const need = () => {
  const bot = getBot();
  if (!bot?.entity) throw new Error("He isn't in the world right now.");
  return bot;
};
const where = bot => `Now at ${fmt(bot.entity.position)}.`;
const vitals = bot => `Health ${Math.round(bot.health)}/20, food ${Math.round(bot.food)}/20.`;

/** Run a short direct command with its own stop token. */
async function direct(label, fn) {
  const tok = newToken(label);
  commandTokens++;
  try { return await fn(tok); } finally { commandTokens--; endToken(tok); }
}

// ---------------------------------------------------------------------------------------
// Used by the shell
// ---------------------------------------------------------------------------------------

export async function start(ctx) {
  setDeps(ctx);
  loadTrail();
  loadMine();
  setExitHelper(leaveMine);
  note(`live code ${version} started (${ctx.label ?? ''})`);
}

export async function stop() {
  stopJobs(getBot(), 'the code was reloaded');
  try { detach?.(); } catch { /* ignore */ }
  detach = null;
  attachedTo = null;
  saveTrail();
  await sleep(300);
}

/** Walk used by the built-in tools (chests, crafting, bed...). */
export async function travel(bot, target, range = 1, ms = 120000) {
  await direct('walk', tok => travelTo(bot, target, { range, ms, dig: true, tok }));
}
export function stopAll(bot) { stopJobs(bot ?? getBot()); }
export function isBusy() { return jobBusy() || commandTokens > 0; }

export function onBot(bot) {
  if (attachedTo === bot) return;
  try { detach?.(); } catch { /* ignore */ }
  attachedTo = bot;
  setupMoves(bot);
  breakTrail();
  const stopGuard = attachGuard(bot, { walkOnly: useWalk, idle: () => !isBusy() });

  const trailTimer = setInterval(() => { try { record(bot); } catch { /* ignore */ } }, 400);
  const saveTimer = setInterval(() => saveTrail(), 30000);

  // Bed at night when he has nothing to do
  let sleepTry = 0;
  const nightTimer = setInterval(async () => {
    try {
      if (!bot.entity || bot.isSleeping || bot.time.isDay || isBusy() || isFighting()) return;
      if (Date.now() - sleepTry < 60000) return;
      sleepTry = Date.now();
      const bed = bot.findBlock({ matching: b => !!b && b.name.endsWith('_bed'), maxDistance: 48 });
      if (!bed) return;
      await direct('bed', tok => travelTo(bot, bed.position, { range: 2, ms: 60000, dig: false, tok }));
      await bot.sleep(bed);
      note('asleep');
    } catch (e) { note(`bedtime: ${e?.message ?? e}`); }
  }, 10000);

  const onDeath = () => {
    const p = bot.entity?.position?.floored();
    stopJobs(bot, 'I died');
    breakTrail();
    if (p) {
      state.death = { x: p.x, y: p.y, z: p.z, at: new Date().toISOString() };
      saveState();
      note(`DIED at ${fmt(p)}`);
      setTimeout(() => { try { bot.chat(`I died at ${p.x}, ${p.y}, ${p.z}. My stuff is there for 5 minutes.`); } catch { /* ignore */ } }, 1500);
    }
  };
  const onSpawn = () => { breakTrail(); try { useWalk(bot); } catch { /* ignore */ } };
  bot.on('death', onDeath);
  bot.on('spawn', onSpawn);
  wearArmour(bot).catch(() => {});

  detach = () => {
    stopGuard();
    clearInterval(trailTimer); clearInterval(saveTimer); clearInterval(nightTimer);
    try { bot.removeListener('death', onDeath); bot.removeListener('spawn', onSpawn); } catch { /* ignore */ }
  };
  note(`watching over ${bot.username} at ${fmt(bot.entity.position)}`);
}

export async function selfTest() {
  const bot = getBot();
  const lines = [`Version ${version}.`];
  if (!bot?.entity) { lines.push('Bot not in the world.'); return lines.join(' '); }
  const m = getMine();
  lines.push(where(bot), vitals(bot),
    `Pickaxe: ${hasPickaxe(bot) ? 'yes' : 'NO'}.`,
    `Route planner ready: ${typeof goals?.GoalNear === 'function' && !!bot.pathfinder?.movements ? 'yes' : 'NO'}.`,
    `Mine entrance ${m.entrance.x}, ${m.entrance.y}, ${m.entrance.z} going ${DIR_NAMES[m.dir]}.`,
    `Trail: ${trailSize()} crumbs.`);
  return lines.join(' ');
}

// ---------------------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------------------

function scan(bot, radius = 4) {
  const me = feet(bot);
  const out = [`Around ${fmt(me)} (north is up; @ him, . open, # solid, B base/protected, ~ water, ! lava, ? not loaded)`];
  for (const dy of [2, 1, 0, -1]) {
    out.push(`Level Y ${me.y + dy}${dy === 0 ? ' (feet)' : dy === 1 ? ' (head)' : dy === -1 ? ' (floor)' : ''}:`);
    for (let dz = -radius; dz <= radius; dz++) {
      let row = '';
      for (let dx = -radius; dx <= radius; dx++) {
        const p = me.offset(dx, dy, dz);
        const b = bot.blockAt(p);
        if (dx === 0 && dz === 0 && (dy === 0 || dy === 1)) row += '@';
        else if (!b) row += '?';
        else if (b.name === 'lava') row += '!';
        else if (isLiquid(b)) row += '~';
        else if (isOpen(b)) row += '.';
        else if (isProtectedName(b.name)) row += 'B';
        else if (isSolid(b)) row += '#';
        else row += '+';
      }
      out.push(row);
    }
  }
  return out.join('\n');
}

export const handlers = {
  'move-to-position': async ({ x, y, z, range = 1, timeoutMs, dig }) => {
    const bot = need();
    const target = new Vec3(Math.floor(Number(x)), Math.floor(Number(y)), Math.floor(Number(z)));
    await direct('walk', tok => travelTo(bot, target, { range, ms: timeoutMs ?? 180000, dig: dig !== false, tok }));
    return `Arrived. ${where(bot)}`;
  },

  'mine-ore': async ({ blockType, target, alsoMine }) => {
    const bot = need();
    const kind = oreKind(blockType);
    if (!kind) return `I mine these from the mine: ${oreKinds().join(', ')}. For other blocks (logs, sand, dirt...) use the collect command.`;
    const wanted = Math.max(1, Math.floor(Number(target) || 1));
    const extras = [...new Set((Array.isArray(alsoMine) ? alsoMine : []).map(oreKind).filter(k => k && k !== kind && k !== 'stone'))];
    const job = startJob(`mining trip: ${wanted} ${kind}${extras.length ? ` (also taking ${extras.join(', ')})` : ''}`, j => mineTrip(bot, j, kind, wanted, extras));
    return `Started ${job.name}. Check with work-status.`;
  },

  'dig-area': async (a) => {
    const bot = need();
    for (const k of ['x1', 'z1', 'x2', 'z2', 'topY', 'bottomY']) a[k] = Math.floor(Number(a[k]));
    const job = startJob(`dig area (${a.x1},${a.z1})-(${a.x2},${a.z2}) Y ${a.topY}..${a.bottomY}`, j => digArea(bot, j, a));
    return `Started ${job.name}. Check with work-status.`;
  },

  'set-mine-entrance': async ({ x, y, z, direction }) => {
    const bot = need();
    let pos;
    if (x !== undefined && y !== undefined && z !== undefined) pos = new Vec3(Math.floor(x), Math.floor(y), Math.floor(z));
    else {
      const pl = Object.values(bot.players).find(p => p.entity && p.username !== bot.username);
      if (!pl?.entity) return "I can't see you. Give me coordinates.";
      pos = pl.entity.position.floored();
    }
    let dir = direction ? DIR_NAMES.indexOf(direction) : -1;
    if (dir < 0) {
      const h = state.home;
      const ax = pos.x - h.x, az = pos.z - h.z;
      dir = Math.abs(ax) >= Math.abs(az) ? (ax >= 0 ? 0 : 2) : (az >= 0 ? 1 : 3);
    }
    setEntrance(pos, dir);
    return `Mine entrance set at (${pos.x}, ${pos.y}, ${pos.z}), stairs heading ${DIR_NAMES[dir]}. (Tunnel records cleared.)`;
  },

  'set-home': async ({ x, y, z }) => {
    const bot = need();
    const p = (x !== undefined && y !== undefined && z !== undefined) ? new Vec3(Math.floor(x), Math.floor(y), Math.floor(z)) : feet(bot);
    state.home = { x: p.x, y: p.y, z: p.z };
    saveState();
    return `Home set to (${p.x}, ${p.y}, ${p.z}).`;
  },

  'protect-blocks': async ({ add, remove }) => {
    for (const n of add ?? []) { if (!state.protectAdd.includes(n)) state.protectAdd.push(n); state.protectRemove = state.protectRemove.filter(r => r !== n); }
    for (const n of remove ?? []) { if (!state.protectRemove.includes(n)) state.protectRemove.push(n); state.protectAdd = state.protectAdd.filter(r => r !== n); }
    saveState();
    resetProtected();
    clearZoneCache();
    resetMoves();
    const bot = getBot();
    if (bot?.entity) setupMoves(bot);
    return `Never broken: ${[...protectedNames()].sort().join(', ')}, plus anything stone-brick or glass, beds, doors, trapdoors, signs, gates and shulker boxes. Nothing within 3 blocks of stone bricks or glass is touched either.`;
  },

  'work-status': async () => {
    const bot = getBot();
    return `${statusText()}${bot?.entity ? `\n${where(bot)} ${vitals(bot)}` : '\nNot in the world.'}`;
  },

  'stop-work': async () => {
    const bot = getBot();
    const job = currentJob();
    const had = job?.running ? job.name : null;
    stopJobs(bot);
    return `${had ? `Stopped "${had}" and everything else.` : 'Stopped everything.'}${bot?.entity ? ` ${where(bot)}` : ''}`;
  },
};

export const commands = {
  status: async () => {
    const bot = need();
    const mob = nearestHostile(bot, 24);
    const items = new Map();
    for (const i of bot.inventory.items()) items.set(i.name, (items.get(i.name) ?? 0) + i.count);
    return [
      `${where(bot)} ${vitals(bot)} ${bot.time.isDay ? 'Day' : 'Night'} (clock ${bot.time.timeOfDay} of 24000; dark from about 12500).`,
      statusText(),
      `Monsters within 12 blocks: ${hostileCount(bot, 12)}${mob ? ` (nearest: ${mob.name}, ${Math.round(mob.position.distanceTo(bot.entity.position))} blocks)` : ''}.`,
      `Carrying: ${[...items].map(([n, c]) => `${c} ${n}`).join(', ') || 'nothing'}.`,
      `In the base zone here: ${inBaseZone(bot, feet(bot)) ? 'yes' : 'no'}. Trail: ${trailSize()} crumbs.`,
      `Recent:\n${recentNotes(12).join('\n')}`,
    ].join('\n');
  },

  log: async ({ lines = 40 } = {}) => recentNotes(Number(lines) || 40).join('\n') || '(nothing yet)',

  scan: async ({ radius = 4 } = {}) => scan(need(), Math.min(8, Math.max(2, Number(radius) || 4))),

  collect: async ({ block, count = 16, atNight = false, maxDistance = 48 }) => {
    const bot = need();
    if (!block) return 'Which block? e.g. { block: "log", count: 16 }';
    const ids = blockIdsFor(bot, block);
    if (ids.size === 0) return `I don't know a block called "${block}".`;
    const wanted = Math.max(1, Math.floor(Number(count) || 1));
    const job = startJob(`collect ${wanted} ${block}`, j => collect(bot, j, ids, wanted, { atNight: atNight === true, maxDistance: Number(maxDistance) || 48, label: String(block) }));
    return `Started ${job.name}. Check with work-status.`;
  },

  'go-home': async () => {
    const bot = need();
    const h = state.home;
    await direct('go home', tok => travelTo(bot, new Vec3(h.x, h.y, h.z), { range: 2, ms: 300000, dig: true, tok }));
    return `Home. ${where(bot)}`;
  },

  come: async ({ player } = {}) => {
    const bot = need();
    const pl = Object.values(bot.players).find(p => p.entity && p.username !== bot.username && (!player || p.username === player));
    if (!pl?.entity) return "I can't see you from here. Tell me your coordinates.";
    const t = pl.entity.position.floored();
    await direct('come', tok => travelTo(bot, t, { range: 2, ms: 240000, dig: true, tok }));
    return `With ${pl.username}. ${where(bot)}`;
  },

  'go-to-mine': async () => {
    const bot = need();
    const m = getMine();
    await direct('go to mine', tok => travelTo(bot, new Vec3(m.entrance.x, m.entrance.y, m.entrance.z), { range: 0, ms: 300000, dig: true, tok }));
    return `At the mine entrance. ${where(bot)}`;
  },

  // Where mining trips unload. With no coordinates: the chest the player is standing on or next to.
  'set-dropoff': async ({ x, y, z, clear } = {}) => {
    const bot = need();
    if (clear) { state.dropoff = null; saveState(); return 'No drop-off chest now: he keeps what he mines until told.'; }
    let pos = null;
    if (x !== undefined && y !== undefined && z !== undefined) pos = new Vec3(Math.floor(x), Math.floor(y), Math.floor(z));
    else {
      const pl = Object.values(bot.players).find(p => p.entity && p.username !== bot.username);
      if (!pl?.entity) return "I can't see you. Give me the chest's coordinates.";
      const at = pl.entity.position.floored();
      let best = null;
      for (let dx = -2; dx <= 2; dx++) for (let dy = -2; dy <= 1; dy++) for (let dz = -2; dz <= 2; dz++) {
        const p = at.offset(dx, dy, dz);
        const n = bot.blockAt(p)?.name;
        if (n !== 'chest' && n !== 'trapped_chest' && n !== 'barrel') continue;
        const d = p.distanceTo(pl.entity.position);
        if (!best || d < best.d) best = { p, d };
      }
      if (!best) return "There's no chest within 2 blocks of you.";
      pos = best.p;
    }
    state.dropoff = { x: pos.x, y: pos.y, z: pos.z };
    saveState();
    return `Drop-off chest set at (${pos.x}, ${pos.y}, ${pos.z}). Mining trips will unload there.`;
  },

  'mine-info': async () => `${mineInfo()}\nDrop-off chest: ${state.dropoff ? `${state.dropoff.x}, ${state.dropoff.y}, ${state.dropoff.z}` : 'none'}`,
  // Don't use the main tunnel going that way (e.g. there's a dangerous drop). { direction: 'east', level?: 16, reopen?: true }
  'close-tunnel': async ({ direction, level, reopen } = {}) => {
    if (!DIR_NAMES.includes(direction)) return `Which way? One of: ${DIR_NAMES.join(', ')}.`;
    return `${closeBranch(direction, level, reopen !== true)}\n${mineInfo()}`;
  },
  'unblock-mine': async () => { unblockBranches(); return `Blocked branches cleared.\n${mineInfo()}`; },

  'death-spot': async () => state.death ? `Last died at (${state.death.x}, ${state.death.y}, ${state.death.z}) at ${state.death.at}.` : "No death recorded.",

  'go-to-death': async () => {
    const bot = need();
    if (!state.death) return 'No death recorded.';
    const d = state.death;
    await direct('go to death spot', tok => travelTo(bot, new Vec3(d.x, d.y, d.z), { range: 1, ms: 300000, dig: true, tok }));
    return `At the spot. ${where(bot)}`;
  },

  'trail-clear': async () => { clearTrail(); saveTrail(); return 'Trail forgotten.'; },

  stop: async () => handlers['stop-work'](),
};

export { StopError };
