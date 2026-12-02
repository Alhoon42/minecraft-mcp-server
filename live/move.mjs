import { goals, Movements } from './deps.mjs';
import { sleep, note, StopError } from './util.mjs';
import { isProtectedName, inBaseZone } from './world.mjs';
import { calm, isFighting } from './guard.mjs';

/*
 * The route planner (mineflayer-pathfinder), set up two ways:
 *   walk: never breaks or places anything. Used for all ordinary walking.
 *   dig:  may break blocks to get through, but never in the base, never protected blocks,
 *         never straight down, and never builds towers.
 * Every walk is checked afterwards: the planner sometimes says "done" without having moved.
 */

let forBot = null;
let walkM = null;
let digM = null;

function harden(bot, m) {
  if (!(m.blocksCantBreak instanceof Set)) m.blocksCantBreak = new Set();
  for (const b of bot.registry.blocksArray) if (isProtectedName(b.name)) m.blocksCantBreak.add(b.id);
  const zone = block => (block?.position && inBaseZone(bot, block.position)) ? 1000 : 0;
  m.exclusionAreasBreak = [zone];
  m.exclusionAreasPlace = [zone];
  m.allow1by1towers = false;   // no pillaring up
  m.allowParkour = false;      // no risky jumps across gaps
  m.liquidCost = 2000;         // water is a last resort: go round a lake if there is any way round
  m.maxDropDown = 3;           // never a drop that hurts
  m.infiniteLiquidDropdownDistance = false;
  m.dontCreateFlow = true;
  m.dontMineUnderFallingBlock = true;
  // Never dig straight down: only step down into a hole that's already open
  if (typeof m.getMoveDown === 'function') {
    const orig = m.getMoveDown.bind(m);
    m.getMoveDown = (node, neighbors) => {
      const tmp = [];
      orig(node, tmp);
      for (const mv of tmp) if (!mv.toBreak || mv.toBreak.length === 0) neighbors.push(mv);
    };
  }
}

export function setupMoves(bot) {
  const reg = bot.registry;
  walkM = new Movements(bot, reg);
  walkM.canDig = false;
  walkM.scafoldingBlocks = [];
  harden(bot, walkM);
  digM = new Movements(bot, reg);
  digM.canDig = true;
  digM.scafoldingBlocks = ['cobblestone', 'cobbled_deepslate', 'dirt', 'netherrack']
    .map(n => reg.itemsByName[n]?.id).filter(id => id !== undefined);
  harden(bot, digM);
  forBot = bot;
  bot.pathfinder.setMovements(walkM);
  bot.pathfinder.thinkTimeout = 5000;
}

export function useWalk(bot) {
  if (forBot !== bot || !walkM) setupMoves(bot);
  if (bot.pathfinder.movements !== walkM) bot.pathfinder.setMovements(walkM);
  bot.pathfinder.thinkTimeout = 5000;
}
export function useDig(bot) {
  if (forBot !== bot || !digM) setupMoves(bot);
  if (bot.pathfinder.movements !== digM) bot.pathfinder.setMovements(digM);
  bot.pathfinder.thinkTimeout = 8000;
}
/** After protect-blocks changes: rebuild the planner settings. */
export function resetMoves() { forBot = null; }

export const feet = bot => bot.entity.position.floored();

/** Is he standing in this block (give or take a step in height)? */
export function atCell(bot, cell) {
  const p = bot.entity.position;
  return Math.floor(p.x) === cell.x && Math.floor(p.z) === cell.z && Math.abs(p.y - cell.y) < 1.01;
}

/** Is he within `range` of the target block? */
export function arrived(bot, target, range = 1) {
  const p = bot.entity.position;
  return Math.hypot(p.x - (target.x + 0.5), p.y - target.y, p.z - (target.z + 0.5)) <= range + 1.2;
}

/** Wait until he's standing on something (after a step down or a jump). */
export async function settle(bot, ms = 1200) {
  const until = Date.now() + ms;
  while (Date.now() < until && bot.entity && !bot.entity.onGround) await sleep(50);
}

async function once(bot, goal, ms, tok, stallMs) {
  let done = false;
  let timer = null;
  let watch = null;
  const res = await new Promise(resolve => {
    const finish = r => { if (!done) { done = true; resolve(r); } };
    let p;
    try { p = bot.pathfinder.goto(goal); } catch (e) { finish(`err:${e?.message ?? e}`); return; }
    p.then(() => finish('ok'), e => finish(`err:${e?.name ?? e?.message ?? e}`));
    timer = setTimeout(() => finish('timeout'), ms);
    let last = bot.entity.position.clone();
    let lastMove = Date.now();
    watch = setInterval(() => {
      if (tok?.stopped) { finish('stopped'); return; }
      const pos = bot.entity?.position;
      if (!pos) { finish('err:no bot'); return; }
      if (pos.distanceTo(last) > 0.3 || bot.targetDigBlock) { last = pos.clone(); lastMove = Date.now(); }
      else if (Date.now() - lastMove > stallMs) finish('stalled');
    }, 200);
  });
  clearTimeout(timer);
  clearInterval(watch);
  if (res !== 'ok') {
    try { bot.pathfinder.setGoal(null); } catch { /* ignore */ }
    try { bot.clearControlStates(); } catch { /* ignore */ }
  }
  return res;
}

/**
 * Ask the route planner to go to a goal. Returns 'ok', 'timeout', 'stalled', 'stopped' or
 * 'err:...'. 'ok' only means the planner thinks it finished: callers still check where he is.
 */
export async function pfGoto(bot, goal, ms, tok, { stallMs = 8000 } = {}) {
  await calm(bot, tok);
  let res = await once(bot, goal, ms, tok, stallMs);
  if (res !== 'ok' && res !== 'stopped' && isFighting()) {
    await calm(bot, tok);
    res = await once(bot, goal, ms, tok, stallMs);
  }
  if (res === 'stopped') throw new StopError(tok?.reason || 'stopped');
  return res;
}

/** Walk (no digging) to a block he should be able to stand in. True if he got there. */
export async function walkTo(bot, cell, ms, tok) {
  useWalk(bot);
  const r = await pfGoto(bot, new goals.GoalBlock(cell.x, cell.y, cell.z), ms, tok, { stallMs: Math.min(ms, 5000) });
  await settle(bot);
  if (atCell(bot, cell)) return true;
  if (r !== 'ok') note(`walkTo ${cell.x},${cell.y},${cell.z}: ${r}`);
  // The planner sometimes sits on a single open step (seen at -380,-50,-33). If the cell is
  // right next door and open, face it and walk in by hand.
  const p = bot.entity.position;
  const dx = Math.abs(Math.floor(p.x) - cell.x), dz = Math.abs(Math.floor(p.z) - cell.z), dy = cell.y - p.y;
  if (dx + dz === 1 && dy > -1.1 && dy < 1.1) {
    const here = bot.blockAt(cell), above = bot.blockAt(cell.offset(0, 1, 0));
    if (here && above && here.boundingBox !== 'block' && above.boundingBox !== 'block') {
      if (await nudgeInto(bot, cell, tok)) { note('stepped in by hand'); return true; }
    }
  }
  return false;
}

/** Last resort for a single step: face the block and walk forward by hand. */
export async function nudgeInto(bot, cell, tok) {
  tok?.check();
  try { bot.pathfinder.setGoal(null); } catch { /* ignore */ }
  try { bot.clearControlStates(); } catch { /* ignore */ }
  const start = bot.entity.position.clone();
  try {
    // face the middle of the cell at eye height, walk forward, and tap jump while it's blocked
    const until = Date.now() + 2000;
    let n = 0;
    while (Date.now() < until && !atCell(bot, cell)) {
      tok?.check();
      await bot.lookAt(cell.offset(0.5, 0.5 + 1.0, 0.5), true);
      bot.setControlState('forward', true);
      if (cell.y > bot.entity.position.y + 0.4 && n % 6 === 0) {
        bot.setControlState('jump', true);
        await sleep(150);
        bot.setControlState('jump', false);
      }
      n++;
      await sleep(100);
    }
  } finally {
    try { bot.clearControlStates(); } catch { /* ignore */ }
  }
  await settle(bot);
  const ok = atCell(bot, cell);
  if (!ok) note(`nudge to ${cell.x},${cell.y},${cell.z} failed: from ${start.x.toFixed(2)},${start.y.toFixed(2)},${start.z.toFixed(2)} to ${bot.entity.position.x.toFixed(2)},${bot.entity.position.y.toFixed(2)},${bot.entity.position.z.toFixed(2)}`);
  return ok;
}
