import { z } from "zod";
import mineflayer from 'mineflayer';
import pathfinderPkg from 'mineflayer-pathfinder';
const { goals } = pathfinderPkg;
import { Vec3 } from 'vec3';
import minecraftData from 'minecraft-data';
import { ToolFactory } from '../tool-factory.js';
import { log } from '../logger.js';
import { stopFollowing } from './extra-tools.js';
import { isFighting } from './defense-tools.js';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { getLive } from '../live.js';

/*
 * Long-running "jobs" (dig-area, mine-ore) run in the background so the bot keeps
 * working between messages. Use work-status to check progress and stop-work to halt.
 */

type JobState = {
  name: string;
  running: boolean;
  stopRequested: boolean;
  dug: number;
  skipped: number;
  message: string;
  startedAt: number;
};

let currentJob: JobState | null = null;

// Where the bot goes when its bag is full (set with set-home).
let home: Vec3 | null = new Vec3(-386, 54, 71);

async function goHome(bot: mineflayer.Bot): Promise<void> {
  if (!home) return;
  try {
    await smartGoto(bot, home, 2, 120000);
    bot.chat('Back at base with a full bag!');
  } catch {
    bot.chat("My bag's full but I couldn't find my way back to base.");
  }
}

// Blocks the bot must never break (while digging jobs or while path-finding).
const DEFAULT_PROTECTED = ['stone_bricks', 'chest', 'trapped_chest', 'barrel', 'furnace', 'blast_furnace', 'smoker',
  'crafting_table', 'ladder', 'torch', 'wall_torch', 'glass', 'glass_pane', 'hopper', 'oak_door', 'spruce_door', 'birch_door',
  'polished_deepslate', 'polished_deepslate_stairs', 'polished_deepslate_slab', 'polished_deepslate_wall'];
const protectedNames: Set<string> = new Set(DEFAULT_PROTECTED);

function isProtected(name: string): boolean {
  return protectedNames.has(name) || name.endsWith('_bed') || name.endsWith('_door') || name.includes('glass');
}


// ---------- Stone-brick rings ----------
// A block with stone bricks along all 4 directions on its own level (or on the level just above,
// so the floor under a walled room counts too) is inside the player's base: never break or build
// there. Levels further down are free to dig.
const RING_REACH = 24;
const isBrick = (n?: string) => !!n && n.endsWith('stone_bricks');
function enclosedOnLevel(bot: mineflayer.Bot, pos: Vec3): boolean {
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    let hit = false;
    for (let i = 1; i <= RING_REACH; i++) {
      const b = bot.blockAt(pos.offset(dx * i, 0, dz * i));
      if (!b) break;
      if (isBrick(b.name)) { hit = true; break; }
    }
    if (!hit) return false;
  }
  return true;
}
// Buffer: nothing within 3 blocks of stone bricks or glass is broken or built on (keeps the
// floor and walls next to the base safe). Cached briefly because the pathfinder asks a lot.
const BUFFER = 3;
const nearCache = new Map<string, { v: boolean; t: number }>();
function nearBaseBlocks(bot: mineflayer.Bot, pos: Vec3): boolean {
  const key = `${pos.x},${pos.y},${pos.z}`;
  const c = nearCache.get(key);
  if (c && Date.now() - c.t < 10000) return c.v;
  let v = false;
  outer: for (let dx = -BUFFER; dx <= BUFFER; dx++) for (let dy = -BUFFER; dy <= BUFFER; dy++) for (let dz = -BUFFER; dz <= BUFFER; dz++) {
    const n = bot.blockAt(pos.offset(dx, dy, dz))?.name;
    if (n && (isBrick(n) || n.includes('glass'))) { v = true; break outer; }
  }
  if (nearCache.size > 20000) nearCache.clear();
  nearCache.set(key, { v, t: Date.now() });
  return v;
}

let lastBaseNotice = 0;
/**
 * Near base: stay quiet (it would happen all the time). Far from base: tell the player, because
 * stone bricks or glass out in the wild could be a stronghold or ruin worth marking.
 */
export function noticeBase(bot: mineflayer.Bot, pos: Vec3): void {
  if (home && pos.distanceTo(home) <= 64) return;
  if (Date.now() - lastBaseNotice < 30000) return;
  lastBaseNotice = Date.now();
  let hint = '';
  outer: for (let dx = -5; dx <= 5; dx++) for (let dy = -5; dy <= 5; dy++) for (let dz = -5; dz <= 5; dz++) {
    const n = bot.blockAt(pos.offset(dx, dy, dz))?.name ?? '';
    if (n === 'end_portal_frame') { hint = ' There is an end portal frame here: this is a stronghold!'; break outer; }
    if (!hint && (n === 'cracked_stone_bricks' || n === 'mossy_stone_bricks')) hint = ' Cracked or mossy stone bricks: probably a stronghold.';
  }
  try {
    bot.chat(`Found stone bricks or glass at (${pos.x}, ${pos.y}, ${pos.z}), far from base, so I'm leaving it alone.${hint}`);
  } catch { /* ignore */ }
}

/** Part of the base: inside a stone-brick ring, or within 3 blocks of stone bricks or glass. */
export function insideBrickRing(bot: mineflayer.Bot, pos: Vec3): boolean {
  return nearBaseBlocks(bot, pos) || enclosedOnLevel(bot, pos) || enclosedOnLevel(bot, pos.offset(0, 1, 0));
}

export function applyProtection(bot: mineflayer.Bot): void {
  if (getLive()?.ownsMovements) return; // live code manages the route planner's settings
  try {
    const mcData = minecraftData(bot.version);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const movements: any = (bot.pathfinder as any).movements;
    if (!movements) return;
    if (!(movements.blocksCantBreak instanceof Set)) movements.blocksCantBreak = new Set();
    for (const [name, block] of Object.entries(mcData.blocksByName)) {
      if (isProtected(name)) movements.blocksCantBreak.add((block as { id: number }).id);
    }
    // Only dig when asked: walking about never breaks blocks. Dig jobs allow it themselves.
    movements.canDig = false;
    // Give the route planner longer, so long routes (e.g. via stairs) aren't cut short
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (bot.pathfinder as any).thinkTimeout = 15000;
    // No straight-down shafts (the player falls down them): going down through solid ground
    // happens diagonally, which leaves stairs. Dropping into an open hole is still fine.
    if (!movements.__noDigDown && typeof movements.getMoveDown === 'function') {
      const orig = movements.getMoveDown.bind(movements);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      movements.getMoveDown = (node: any, neighbors: any[]) => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const tmp: any[] = [];
        orig(node, tmp);
        for (const m of tmp) if (!m.toBreak || m.toBreak.length === 0) neighbors.push(m);
      };
      movements.__noDigDown = true;
    }

    // Pathfinder must never break or place blocks inside a stone-brick ring either
    if (!movements.__ringHook) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const inRing = (block: any) => (block?.position && insideBrickRing(bot, block.position)) ? Infinity : 0;
      if (Array.isArray(movements.exclusionAreasBreak)) movements.exclusionAreasBreak.push(inRing);
      if (Array.isArray(movements.exclusionAreasPlace)) movements.exclusionAreasPlace.push(inRing);
      movements.__ringHook = true;
    }
  } catch (e) {
    log('warn', `applyProtection failed: ${e}`);
  }
}

const TOOL_SUFFIXES = ['_pickaxe', '_shovel', '_axe', '_hoe', 'shears'];
const UNBREAKABLE = new Set(['bedrock', 'barrier', 'end_portal_frame', 'command_block']);
const DANGER = new Set(['lava', 'water']);
const DEFAULT_KEEP = ['_pickaxe', '_shovel', '_axe', '_sword', '_hoe', 'shears', 'torch', 'bread', 'cooked_', 'apple'];

export function isJobRunning(): boolean { return !!currentJob?.running || !!getLive()?.isBusy?.(); }

/** Stop everything at once: job, walking, digging, following. */
export function stopEverything(bot: mineflayer.Bot): void {
  try { getLive()?.stopAll?.(bot); } catch { /* ignore */ }
  if (currentJob?.running) currentJob.stopRequested = true;
  stopFollowing();
  try { bot.pathfinder.stop(); } catch { /* ignore */ }
  try { bot.pathfinder.setGoal(null); } catch { /* ignore */ }
  try { bot.stopDigging(); } catch { /* ignore */ }
  try { bot.clearControlStates(); } catch { /* ignore */ }
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function isTool(item: any): boolean {
  return TOOL_SUFFIXES.some(s => item.name.endsWith(s));
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function equipBestTool(bot: mineflayer.Bot, block: any): Promise<void> {
  const tools = bot.inventory.items().filter(isTool);
  if (tools.length === 0) return;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let best: any = null;
  let bestTime = Infinity;
  for (const tool of tools) {
    let t = Infinity;
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      t = (block as any).digTime(tool.type, false, false, false, [], []);
    } catch {
      t = Infinity;
    }
    // Only count tools that can actually harvest the block (so ore drops)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const harvest = (block as any).harvestTools;
    if (harvest && !harvest[tool.type]) {
      t = t * 10;
    }
    if (t < bestTime) {
      bestTime = t;
      best = tool;
    }
  }
  if (best && (!bot.heldItem || bot.heldItem.type !== best.type)) {
    await bot.equip(best, 'hand');
  }
}

function inventoryFull(bot: mineflayer.Bot): boolean {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const inv: any = bot.inventory;
  const empty = typeof inv.emptySlotCount === 'function' ? inv.emptySlotCount() : 1;
  return empty === 0;
}

function shouldKeep(name: string, keep: string[]): boolean {
  return keep.some(k => name.includes(k));
}

async function tossJunk(bot: mineflayer.Bot, keep: string[]): Promise<number> {
  let tossed = 0;
  for (const item of bot.inventory.items()) {
    if (shouldKeep(item.name, keep)) continue;
    if (['cobblestone', 'cobbled_deepslate', 'dirt', 'gravel', 'netherrack', 'tuff', 'andesite', 'diorite', 'granite'].includes(item.name)) {
      await bot.tossStack(item);
      tossed += item.count;
    }
  }
  return tossed;
}

async function collectNearbyDrops(bot: mineflayer.Bot, radius: number, center?: Vec3): Promise<void> {
  await sleep(350); // let the drop appear
  const c = center ?? bot.entity.position;
  const drops = Object.values(bot.entities).filter(e =>
    e && e.name === 'item' && e.position && e.position.distanceTo(c) <= radius
  );
  // The drop usually sits in the little hole where the ore was. Only used during dig jobs,
  // so allow digging a block to reach it (base rules still apply).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const movements: any = (bot.pathfinder as any).movements;
  const prev = movements?.canDig;
  if (movements) movements.canDig = true;
  try {
    for (const drop of drops.slice(0, 8)) {
      if (!drop.isValid) continue;
      try {
        await withTimeout(bot.pathfinder.goto(new goals.GoalNear(drop.position.x, drop.position.y, drop.position.z, 1)), 8000, bot);
        await sleep(200);
      } catch {
        // ignore unreachable drops
      }
    }
  } finally {
    if (movements) movements.canDig = prev;
  }
}


/**
 * Walk to a spot. If the direct route fails and the spot is on another level, look for the
 * player's stone-brick stairs within 20 blocks and use them (bottom/top nearest his level,
 * then the end nearest the target level) before giving up. Never digs.
 */
/**
 * Last resort when there's no open route (e.g. back up out of his own mine): let him dig his way,
 * in stages of up to 24 blocks so the route planner doesn't give up on a long trip. Base rules
 * still apply (nothing broken near stone bricks/glass) and he never digs straight down.
 */
async function digWayThere(bot: mineflayer.Bot, target: Vec3, range: number, ms: number): Promise<void> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const movements: any = (bot.pathfinder as any).movements;
  if (movements) movements.canDig = true;
  // (no chat: digging a path is normal now)
  const until = Date.now() + Math.max(ms, 120000);
  try {
    for (let leg = 0; leg < 12 && Date.now() < until; leg++) {
      const here = bot.entity.position;
      const d = here.distanceTo(target);
      if (d <= range + 1) return;
      const step = d > 24 ? here.plus(target.minus(here).scaled(24 / d)).floored() : target;
      const last = step === target;
      await withTimeout(bot.pathfinder.goto(new goals.GoalNear(step.x, step.y, step.z, last ? range : 4)), 60000, bot);
      if (bot.entity.position.distanceTo(here) < 1) throw new Error(`Stuck at ${Math.floor(here.x)}, ${Math.floor(here.y)}, ${Math.floor(here.z)}, can't dig a way through`);
    }
    if (bot.entity.position.distanceTo(target) > range + 2) throw new Error("Couldn't dig my way there");
  } finally {
    if (movements) movements.canDig = false;
  }
}

export async function smartGoto(bot: mineflayer.Bot, target: Vec3, range: number, ms = 60000): Promise<void> {
  // The live behaviour code does the walking when it's loaded
  const liveTravel = getLive()?.travel;
  if (typeof liveTravel === 'function') { await liveTravel(bot, target, range, ms); return; }
  const goal = () => new goals.GoalNear(target.x, target.y, target.z, range);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const movements: any = (bot.pathfinder as any).movements;
  const prevDig = movements?.canDig;
  if (movements) movements.canDig = false;
  try {
    const sameLevel = Math.abs(target.y - bot.entity.position.y) < 3;
    try {
      // Full time allowed: long walks up and down take a while. Stairs are only the fallback.
      await withTimeout(bot.pathfinder.goto(goal()), ms, bot);
      if (arrived(bot, target, range)) return;
      throw new Error(`Walk stopped short at ${fmt(bot.entity.position)}`);
    } catch {
      // Same level and no open route: dig straight through (base rules still apply).
      if (sameLevel) { await digWayThere(bot, target, range, ms); if (arrived(bot, target, range)) return; throw new Error(`Couldn't get there, I'm stuck at ${fmt(bot.entity.position)}`); }
    }
    const mcData = minecraftData(bot.version);
    const ids = Object.values(mcData.blocksByName).filter(b => b.name.endsWith('stone_brick_stairs')).map(b => b.id);
    const stairs = bot.findBlocks({ matching: ids, maxDistance: 20, count: 200 });
    if (stairs.length === 0) {
      await digWayThere(bot, target, range, ms);
      return;
    }
    const me = bot.entity.position;
    const byLevel = (y: number) => (a: Vec3, b: Vec3) =>
      (Math.abs(a.y - y) - Math.abs(b.y - y)) || (a.distanceTo(me) - b.distanceTo(me));
    const entry = [...stairs].sort(byLevel(me.y))[0];
    const exit = stairs.filter(p => p.distanceTo(entry) <= 30).sort(byLevel(target.y))[0] ?? entry;
    try {
      bot.chat('Taking the stairs.');
      await withTimeout(bot.pathfinder.goto(new goals.GoalNear(entry.x, entry.y + 1, entry.z, 1)), 30000, bot);
      await withTimeout(bot.pathfinder.goto(new goals.GoalNear(exit.x, exit.y + 1, exit.z, 1)), 45000, bot);
      await withTimeout(bot.pathfinder.goto(goal()), ms, bot);
      if (!arrived(bot, target, range)) throw new Error('short');
    } catch {
      await digWayThere(bot, target, range, ms);
    }
    if (!arrived(bot, target, range)) throw new Error(`Couldn't get there, I'm stuck at ${fmt(bot.entity.position)}`);
  } finally {
    if (movements) movements.canDig = prevDig;
  }
}

/** True only if he's really within reach of the target (the route planner can "finish" without moving). */
export function arrived(bot: mineflayer.Bot, target: Vec3, range: number): boolean {
  const c = target.offset(0.5, 0, 0.5);
  return bot.entity.position.distanceTo(c) <= range + 1.5;
}
const fmt = (p: Vec3) => `${Math.floor(p.x)}, ${Math.floor(p.y)}, ${Math.floor(p.z)}`;

async function withTimeout<T>(p: Promise<T>, ms: number, bot: mineflayer.Bot): Promise<T> {
  let id: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<never>((_, reject) => {
    id = setTimeout(() => {
      bot.pathfinder.stop();
      reject(new Error('timeout'));
    }, ms);
  });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    if (id) clearTimeout(id);
    p.catch(() => {});
  }
}

function touchesDanger(bot: mineflayer.Bot, pos: Vec3): boolean {
  const offsets = [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0]];
  for (const [dx, dy, dz] of offsets) {
    const b = bot.blockAt(pos.offset(dx, dy, dz));
    if (b && DANGER.has(b.name)) return true;
  }
  return false;
}

// Air gap under a block deeper than this means a cave: digging it would drop the bot.
function dropBelow(bot: mineflayer.Bot, pos: Vec3): number {
  let depth = 0;
  for (let i = 1; i <= 6; i++) {
    const b = bot.blockAt(pos.offset(0, -i, 0));
    if (b && b.name !== 'air' && b.name !== 'cave_air') break;
    depth++;
  }
  return depth;
}

async function digOne(bot: mineflayer.Bot, pos: Vec3, job: JobState, allowDigPath: boolean): Promise<void> {
  while (isFighting() && !job.stopRequested) await sleep(300); // pause while fighting off a mob
  const block = bot.blockAt(pos);
  if (!block || block.name === 'air' || block.name === 'cave_air' || block.name === 'void_air') return;
  if (UNBREAKABLE.has(block.name) || DANGER.has(block.name) || isProtected(block.name)) {
    job.skipped++;
    return;
  }
  if (insideBrickRing(bot, pos)) {
    job.skipped++;
    noticeBase(bot, pos);
    return;
  }
  if (touchesDanger(bot, pos)) {
    job.skipped++;
    return;
  }

  const eye = bot.entity.position.offset(0, bot.entity.height ?? 1.62, 0);
  if (eye.distanceTo(pos.offset(0.5, 0.5, 0.5)) > 4.3) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const movements: any = (bot.pathfinder as any).movements;
    const prevCanDig = movements ? movements.canDig : undefined;
    if (movements && !allowDigPath) movements.canDig = false;
    try {
      await smartGoto(bot, pos, 3, 15000);
    } catch {
      // try again letting the pathfinder dig its own way
      if (movements) movements.canDig = true;
      try {
        await withTimeout(bot.pathfinder.goto(new goals.GoalNear(pos.x, pos.y, pos.z, 3)), 15000, bot);
      } catch {
        job.skipped++;
        if (movements) movements.canDig = prevCanDig;
        return;
      }
    }
    if (movements) movements.canDig = prevCanDig;
  }

  const fresh = bot.blockAt(pos);
  if (!fresh || fresh.name === 'air') return;
  await equipBestTool(bot, fresh);
  try {
    await bot.dig(fresh, true);
    job.dug++;
  } catch (e) {
    log('warn', `dig failed at ${pos}: ${e}`);
    job.skipped++;
  }
}

// Walk backwards for a moment so the bot doesn't pick its own drops back up
async function stepBack(bot: mineflayer.Bot): Promise<void> {
  try {
    bot.setControlState('back', true);
    await sleep(900);
  } finally {
    bot.setControlState('back', false);
  }
}

function startJob(name: string): JobState {
  currentJob = {
    name,
    running: true,
    stopRequested: false,
    dug: 0,
    skipped: 0,
    message: 'starting',
    startedAt: Date.now()
  };
  return currentJob;
}


// =====================================================================================
// Mining trips: an orderly mine instead of burrowing towards the nearest ore.
//  1. Start where he is. Pick a compass direction away from base.
//  2. Dig a straight 2-high staircase at 45 degrees down to the right level for the ore.
//  3. Strip-mine at that level: straight 24-block tunnels, 90-degree turns, parallel strips
//     3 apart. Only mine ore that shows in the tunnel walls/floor/ceiling (and the rest of
//     that vein once it's exposed).
//  4. Every step is remembered. To come back he walks the same route in reverse.
// Base rules, no straight-down, lava/water checks all apply.
// =====================================================================================

const ORE_LEVEL: Record<string, number> = {
  diamond: -58, redstone: -58, gold: -16, lapis: 0, iron: 16, copper: 48, emerald: 100, coal: 40,
};
const AIRISH = new Set(['air', 'cave_air', 'void_air', 'torch', 'wall_torch', 'short_grass', 'tall_grass']);
const DIRS: [number, number][] = [[1, 0], [0, 1], [-1, 0], [0, -1]]; // E, S, W, N
const TUNNEL_LENGTH = 100;

type StepResult = 'ok' | 'blocked' | 'danger';

/** Can this block be dug as part of the mine? (not base, not protected, not next to lava/water) */
// Blocks of the planned mine stairwell: allowed even within 3 blocks of the base (the entrance
// sits at the bottom of the player's stairs), but bricks, glass and protected blocks never.
const minePathKeys = new Set<string>();
function mineable(bot: mineflayer.Bot, pos: Vec3): StepResult {
  const b = bot.blockAt(pos);
  if (!b) return 'blocked';
  if (AIRISH.has(b.name)) return 'ok';
  if (b.name === 'lava' || b.name === 'water') return 'danger';
  if (UNBREAKABLE.has(b.name) || isProtected(b.name) || b.name.endsWith('stone_bricks') || b.name.includes('glass')) return 'blocked';
  if (!minePathKeys.has(`${pos.x},${pos.y},${pos.z}`) && insideBrickRing(bot, pos)) return 'blocked';
  if (touchesDanger(bot, pos)) return 'danger';
  return 'ok';
}

async function clearBlock(bot: mineflayer.Bot, pos: Vec3): Promise<boolean> {
  const b = bot.blockAt(pos);
  if (!b || AIRISH.has(b.name)) return true;
  try {
    await equipBestTool(bot, b);
    await bot.dig(b, true);
    return true;
  } catch {
    return false;
  }
}

/** Dig the given blocks (if safe) and step to `next`. */
async function tunnelStep(bot: mineflayer.Bot, next: Vec3, clear: Vec3[]): Promise<StepResult> {
  for (const p of clear) {
    const m = mineable(bot, p);
    if (m !== 'ok') return m;
  }
  // Floor under the next step: fill a small gap with cobblestone, refuse a big drop
  const floorPos = next.offset(0, -1, 0);
  const floor = bot.blockAt(floorPos);
  if (floor && (floor.name === 'lava' || floor.name === 'water')) return 'danger';
  for (const p of clear) if (!(await clearBlock(bot, p))) return 'blocked';
  if (floor && AIRISH.has(floor.name)) {
    if (dropBelow(bot, floorPos) > 2) return 'blocked';
    const filler = bot.inventory.items().find(i => ['cobblestone', 'cobbled_deepslate', 'dirt', 'stone'].includes(i.name));
    const support = bot.blockAt(floorPos.offset(0, -1, 0));
    if (filler && support && !AIRISH.has(support.name)) {
      try { await bot.equip(filler, 'hand'); await bot.placeBlock(support, new Vec3(0, 1, 0)); } catch { /* walk anyway */ }
    }
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const movements: any = (bot.pathfinder as any).movements;
  if (movements) movements.canDig = false;
  try {
    await withTimeout(bot.pathfinder.goto(new goals.GoalBlock(next.x, next.y, next.z)), 8000, bot);
    return 'ok';
  } catch {
    return 'blocked';
  }
}

/** Mine target ore touching the tunnel around `at` (and follow the vein a few blocks). */
async function mineVisibleOre(bot: mineflayer.Bot, at: Vec3, ids: Set<number>, job: JobState, target: number): Promise<void> {
  for (let round = 0; round < 12 && job.dug < target && !job.stopRequested; round++) {
    // ore blocks within reach that touch an open (air) block = visible from the tunnel
    const eye = bot.entity.position.offset(0, 1.6, 0);
    let found: Vec3 | null = null;
    for (let dx = -3; dx <= 3 && !found; dx++) for (let dy = -2; dy <= 3 && !found; dy++) for (let dz = -3; dz <= 3 && !found; dz++) {
      const p = at.offset(dx, dy, dz);
      const b = bot.blockAt(p);
      if (!b || !ids.has(b.type)) continue;
      if (eye.distanceTo(p.offset(0.5, 0.5, 0.5)) > 4.4) continue;
      const exposed = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]
        .some(([ox, oy, oz]) => AIRISH.has(bot.blockAt(p.offset(ox, oy, oz))?.name ?? ''));
      if (exposed && mineable(bot, p) === 'ok') found = p;
    }
    if (!found) return;
    const b = bot.blockAt(found)!;
    try {
      await equipBestTool(bot, b);
      await bot.dig(b, true);
      job.dug++;
    } catch { return; }
    // pick up the drop (it's right by the tunnel)
    await sleep(350);
    const drops = Object.values(bot.entities).filter(e => e && e.name === 'item' && e.position && e.position.distanceTo(found!) <= 3);
    for (const d of drops.slice(0, 3)) {
      try { await withTimeout(bot.pathfinder.goto(new goals.GoalNear(d.position.x, d.position.y, d.position.z, 1)), 5000, bot); } catch { /* fine */ }
    }
  }
}

/** Walk the remembered route back to where the trip started. */
async function walkRouteBack(bot: mineflayer.Bot, route: Vec3[]): Promise<boolean> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const movements: any = (bot.pathfinder as any).movements;
  let fails = 0;
  for (let i = route.length - 1; i >= 0; i -= 2) {
    const p = route[i];
    if (movements) movements.canDig = false;
    try {
      await withTimeout(bot.pathfinder.goto(new goals.GoalNear(p.x, p.y, p.z, 1)), 10000, bot);
      fails = 0;
    } catch {
      // something blocks the way back (gravel fell?): dig through just this step
      if (movements) movements.canDig = true;
      try { await withTimeout(bot.pathfinder.goto(new goals.GoalNear(p.x, p.y, p.z, 1)), 15000, bot); fails = 0; }
      catch { if (++fails >= 4) return false; }
      finally { if (movements) movements.canDig = false; }
    }
  }
  return true;
}

function countItems(bot: mineflayer.Bot): Map<string, number> {
  const m = new Map<string, number>();
  for (const i of bot.inventory.items()) m.set(i.name, (m.get(i.name) ?? 0) + i.count);
  return m;
}

// ---------- The mine: one stairwell with landings, branches off the landings ----------
// Stairwell from the entrance down (1 down, 1 forward), with a 2-block flat landing at each
// level below. Branches go at 90 degrees from a landing for up to 100 blocks, then he turns
// round and comes back. Ore seen within 32 blocks of a branch (and within 3 blocks up/down)
// gets its own short side tunnel, then he returns to the branch. Everything is retraced home.
const LANDINGS = [16, -4, -24, -44, -58];
const LANDING_FOR: Record<string, number> = {
  coal: 16, iron: 16, copper: 16, lapis: -4, gold: -24, redstone: -58, diamond: -58, emerald: 16,
};
interface MineState { entrance: { x: number; y: number; z: number }; dir: number; branches: Record<string, number> }
const mineFile = path.join(os.homedir(), '.claudebot', 'mine.json');
let mine: MineState | null = null;
try { mine = JSON.parse(fs.readFileSync(mineFile, 'utf8')) as MineState; } catch { mine = null; }
if (!mine) mine = { entrance: { x: -379, y: 29, z: 55 }, dir: 3, branches: {} }; // player's chosen entrance
function saveMine(): void {
  try { fs.mkdirSync(path.dirname(mineFile), { recursive: true }); fs.writeFileSync(mineFile, JSON.stringify(mine, null, 2)); }
  catch (e) { log('warn', `could not save mine: ${e}`); }
}

/** Every block of the stairwell path, from the entrance down to `toY` (landing positions marked). */
function stairPath(toY: number): { pos: Vec3; landing: boolean }[] {
  const m = mine!;
  const [dx, dz] = DIRS[m.dir];
  const out: { pos: Vec3; landing: boolean }[] = [];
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

/** Dig a straight tunnel to the ore (same level), mine it and its vein, then come back. */
async function sideTrip(bot: mineflayer.Bot, ore: Vec3, ids: Set<number>, job: JobState, target: number): Promise<void> {
  const back: Vec3[] = [bot.entity.position.floored()];
  for (let i = 0; i < 40 && !job.stopRequested; i++) {
    const cur = bot.entity.position.floored();
    const hx = ore.x - cur.x, hz = ore.z - cur.z;
    if (Math.abs(hx) + Math.abs(hz) <= 2) break;
    const step = Math.abs(hx) >= Math.abs(hz) ? new Vec3(Math.sign(hx), 0, 0) : new Vec3(0, 0, Math.sign(hz));
    const next = cur.plus(step);
    const r = await tunnelStep(bot, next, [next, next.offset(0, 1, 0)]);
    if (r !== 'ok') break; // lava, water or something protected: give up on this one
    back.push(next);
  }
  // Mine the ore and its vein from here (within reach)
  for (let round = 0; round < 8 && job.dug < target; round++) {
    const eye = bot.entity.position.offset(0, 1.6, 0);
    const near = bot.findBlocks({ matching: [...ids], maxDistance: 5, count: 16 })
      .filter(p => eye.distanceTo(p.offset(0.5, 0.5, 0.5)) <= 4.4 && mineable(bot, p) === 'ok');
    if (near.length === 0) break;
    const b = bot.blockAt(near[0]);
    if (!b) break;
    try { await equipBestTool(bot, b); await bot.dig(b, true); job.dug++; } catch { break; }
    await sleep(350);
    for (const d of Object.values(bot.entities).filter(e => e && e.name === 'item' && e.position && e.position.distanceTo(near[0]) <= 3).slice(0, 3)) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const mv: any = (bot.pathfinder as any).movements;
      if (mv) mv.canDig = true;
      try { await withTimeout(bot.pathfinder.goto(new goals.GoalNear(d.position.x, d.position.y, d.position.z, 1)), 6000, bot); } catch { /* fine */ }
      finally { if (mv) mv.canDig = false; }
    }
  }
  await walkRouteBack(bot, back);
}

async function mineTrip(bot: mineflayer.Bot, job: JobState, oreKind: string, ids: Set<number>, target: number): Promise<void> {
  const m = mine!;
  const before = countItems(bot);
  const levelY = LANDING_FOR[oreKind] ?? 16;
  const homeRoute: Vec3[] = [];
  let reason = '';
  const stopCheck = (): string => {
    if (job.stopRequested) return 'you stopped me';
    if (job.dug >= target) return 'done';
    if (bot.health <= 8) return 'low health';
    if (inventoryFull(bot)) { return 'bag full'; }
    if (!bot.inventory.items().some(i => i.name.endsWith('_pickaxe'))) return 'no pickaxe left';
    return '';
  };

  try {
    // ---- 0. Walk to the mine entrance ----
    const entrance = new Vec3(m.entrance.x, m.entrance.y, m.entrance.z);
    job.message = 'Walking to the mine entrance';
    {
      // Walk there without breaking anything (the entrance is at the bottom of the player's stairs)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const mv: any = (bot.pathfinder as any).movements;
      if (mv) mv.canDig = false;
      // Walks if there's an open way, otherwise digs through (never near stone bricks/glass).
      try { await smartGoto(bot, entrance, 1, 120000); }
      catch (e) { reason = `couldn't get to the mine entrance (${e instanceof Error ? e.message : e})`; throw new Error(reason); }
    }
    homeRoute.push(entrance);

    // ---- 1. Down the stairwell (digging any part not dug yet) ----
    bot.chat(`Going down the mine to Y ${levelY} for ${oreKind}.`);
    const stairs = stairPath(levelY);
    for (const st of stairs) for (let h = 0; h < 3; h++) minePathKeys.add(`${st.pos.x},${st.pos.y + h},${st.pos.z}`);
    let landing: Vec3 | null = null;
    for (let i = 0; i < stairs.length; i++) {
      while (isFighting() && !job.stopRequested) await sleep(300);
      reason = stopCheck(); if (reason && reason !== 'done') break; reason = '';
      const { pos, landing: isLanding } = stairs[i];
      const prev = i === 0 ? entrance : stairs[i - 1].pos;
      const goingDown = pos.y < prev.y;
      job.message = `Stairwell, Y ${pos.y}`;
      const clear = goingDown ? [pos, pos.offset(0, 1, 0), pos.offset(0, 2, 0)] : [pos, pos.offset(0, 1, 0)];
      const r = await tunnelStep(bot, pos, clear);
      if (r === 'danger') { reason = `lava or water in the stairwell at Y ${pos.y}`; break; }
      if (r !== 'ok') { reason = `something in the way of the stairwell at Y ${pos.y}`; break; }
      homeRoute.push(pos);
      if (isLanding && pos.y === levelY) landing = pos;
    }
    if (!reason && !landing) reason = "couldn't reach the landing";

    // ---- 2. A branch at 90 degrees from the landing, up to 100 blocks, then back ----
    if (!reason && landing) {
      const key = String(levelY);
      const k = m.branches[key] ?? 0;
      m.branches[key] = k + 1; saveMine();
      const side = k % 2 === 0 ? (m.dir + 1) % 4 : (m.dir + 3) % 4;
      const offset = 3 * Math.floor(k / 2); // later branches run parallel, 3 blocks further back
      const [bdx, bdz] = DIRS[side];
      const [ddx, ddz] = DIRS[m.dir];
      const branchRoute: Vec3[] = [landing];
      // short connector back along the stairwell direction, so each branch is fresh rock
      for (let i = 0; i < offset && !reason; i++) {
        const cur = bot.entity.position.floored();
        const next = cur.offset(-ddx, 0, -ddz);
        const r = await tunnelStep(bot, next, [next, next.offset(0, 1, 0)]);
        if (r !== 'ok') { reason = r === 'danger' ? 'lava or water' : 'blocked'; break; }
        branchRoute.push(next);
      }
      bot.chat(`Starting branch ${k + 1} at Y ${levelY}.`);
      const visited = new Set<string>();
      for (let n = 0; n < TUNNEL_LENGTH && !reason; n++) {
        while (isFighting() && !job.stopRequested) await sleep(300);
        reason = stopCheck(); if (reason) break;
        const cur = bot.entity.position.floored();
        const next = cur.offset(bdx, 0, bdz);
        job.message = `Branch at Y ${levelY}: ${n}/${TUNNEL_LENGTH} blocks, ${job.dug}/${target} ore`;
        const r = await tunnelStep(bot, next, [next, next.offset(0, 1, 0)]);
        if (r === 'danger') { reason = 'lava or water ahead'; break; }
        if (r !== 'ok') { reason = "something in the way I mustn't break"; break; }
        branchRoute.push(next);
        await mineVisibleOre(bot, next, ids, job, target);
        // every 4 blocks: any ore within 32 blocks (3 up/down)? short side tunnel to it
        if (n % 4 === 0 && job.dug < target) {
          const ore = bot.findBlocks({ matching: [...ids], maxDistance: 32, count: 64 })
            .filter(p => Math.abs(p.y - next.y) <= 3 && !visited.has(`${p.x},${p.y},${p.z}`) && mineable(bot, p) === 'ok')
            .sort((a, b) => a.distanceTo(next) - b.distanceTo(next))[0];
          if (ore) {
            visited.add(`${ore.x},${ore.y},${ore.z}`);
            job.message = `Side tunnel to ore at ${ore.x}, ${ore.y}, ${ore.z}`;
            await sideTrip(bot, ore, ids, job, target);
            // make sure he's back on the branch
            try { await withTimeout(bot.pathfinder.goto(new goals.GoalBlock(next.x, next.y, next.z)), 15000, bot); } catch { /* carry on */ }
          }
        }
      }
      if (!reason) reason = `end of the ${TUNNEL_LENGTH}-block branch`;
      job.message = 'Walking back along the branch';
      await walkRouteBack(bot, branchRoute);
    }
  } catch (e) {
    reason = reason || `error: ${String(e).slice(0, 80)}`;
  }

  // ---- 3. Back up the stairwell to the entrance ----
  if (reason !== 'you stopped me') {
    bot.chat(`Coming back up (${reason === 'done' ? 'got them all' : reason}).`);
    job.message = `Walking back up the stairs (${reason})`;
    const ok = await walkRouteBack(bot, homeRoute);
    if (!ok) bot.chat("I couldn't get all the way back up. Come and find me?");
  }
  const after = countItems(bot);
  const got: string[] = [];
  for (const [name, n] of after) {
    const diff = n - (before.get(name) ?? 0);
    if (diff > 0 && !['cobblestone', 'cobbled_deepslate', 'dirt', 'gravel', 'tuff', 'andesite', 'diorite', 'granite', 'stone', 'deepslate'].includes(name)) got.push(`${diff} ${name}`);
  }
  job.message = `${reason === 'done' ? 'Finished' : 'Stopped: ' + reason}. Mined ${job.dug}, picked up ${got.join(', ') || 'nothing useful'}.`;
  bot.chat(job.message);
}

export function registerWorkTools(factory: ToolFactory, getBot: () => mineflayer.Bot): void {
  factory.registerTool(
    "toss-item",
    "Drop items from the bot's inventory on the ground in front of it (e.g. to hand them to a player). Use itemName 'all' to drop everything except tools and food.",
    {
      itemName: z.string().describe("Item name (e.g. 'coal', 'raw_iron') or 'all'"),
      count: z.coerce.number().int().positive().optional().describe("How many to drop (default: all of that item)"),
      lookAtX: z.coerce.number().optional().describe("Optional X to face before dropping (e.g. a player's position)"),
      lookAtY: z.coerce.number().optional(),
      lookAtZ: z.coerce.number().optional(),
    },
    async ({ itemName, count, lookAtX, lookAtY, lookAtZ }: { itemName: string; count?: number; lookAtX?: number; lookAtY?: number; lookAtZ?: number }) => {
      const bot = getBot();
      if (lookAtX !== undefined && lookAtY !== undefined && lookAtZ !== undefined) {
        await bot.lookAt(new Vec3(lookAtX, lookAtY + 1, lookAtZ), true);
      }
      if (itemName === 'all') {
        let total = 0;
        for (const item of bot.inventory.items()) {
          if (shouldKeep(item.name, DEFAULT_KEEP)) continue;
          await bot.tossStack(item);
          total += item.count;
          await sleep(100);
        }
        await stepBack(bot);
        return factory.createResponse(`Dropped ${total} items (kept tools and food)`);
      }
      const matching = bot.inventory.items().filter(i => i.name === itemName);
      if (matching.length === 0) {
        return factory.createResponse(`No ${itemName} in inventory`);
      }
      const have = matching.reduce((s, i) => s + i.count, 0);
      const amount = Math.min(count ?? have, have);
      await bot.toss(matching[0].type, null, amount);
      await stepBack(bot);
      return factory.createResponse(`Dropped ${amount} ${itemName}`);
    }
  );

  factory.registerTool(
    "dig-area",
    "Start a background job that clears a box of blocks layer by layer from the top down, row by row (snake pattern). Returns straight away; the bot keeps working until done or stop-work is called. Skips blocks next to lava/water and blocks over deep caves. Check progress with work-status.",
    {
      x1: z.coerce.number().describe("Corner 1 X"),
      z1: z.coerce.number().describe("Corner 1 Z"),
      x2: z.coerce.number().describe("Corner 2 X"),
      z2: z.coerce.number().describe("Corner 2 Z"),
      topY: z.coerce.number().describe("Highest layer to dig (Y)"),
      bottomY: z.coerce.number().describe("Lowest layer to dig (Y)"),
      skip: z.array(z.object({ x: z.coerce.number(), y: z.coerce.number().optional(), z: z.coerce.number() })).optional()
        .describe("Columns (x,z) or blocks (x,y,z) to leave alone, e.g. a ladder shaft"),
      tossJunk: z.boolean().optional().describe("When inventory is full, drop stone/dirt/gravel instead of stopping (default: false)"),
    },
    async (args: { x1: number; z1: number; x2: number; z2: number; topY: number; bottomY: number; skip?: { x: number; y?: number; z: number }[]; tossJunk?: boolean }) => {
      const bot = getBot();
      if (currentJob?.running) {
        return factory.createResponse(`Already running job '${currentJob.name}'. Call stop-work first.`);
      }
      const minX = Math.min(args.x1, args.x2), maxX = Math.max(args.x1, args.x2);
      const minZ = Math.min(args.z1, args.z2), maxZ = Math.max(args.z1, args.z2);
      const top = Math.max(args.topY, args.bottomY), bottom = Math.min(args.topY, args.bottomY);
      const skip = args.skip ?? [];
      const isSkipped = (x: number, y: number, zz: number) =>
        skip.some(s => s.x === x && s.z === zz && (s.y === undefined || s.y === y));

      applyProtection(bot);
      const job = startJob(`dig-area (${minX},${minZ})-(${maxX},${maxZ}) Y${top}..${bottom}`);

      (async () => {
        try {
          for (let y = top; y >= bottom && !job.stopRequested; y--) {
            let forward = true;
            for (let zz = maxZ; zz >= minZ && !job.stopRequested; zz--) {
              const xs: number[] = [];
              for (let x = minX; x <= maxX; x++) xs.push(x);
              if (!forward) xs.reverse();
              forward = !forward;
              for (const x of xs) {
                if (job.stopRequested) break;
                if (isSkipped(x, y, zz)) continue;
                const pos = new Vec3(x, y, zz);
                const b = bot.blockAt(pos);
                if (!b || b.name === 'air' || b.name === 'cave_air') continue;
                if (dropBelow(bot, pos) > 3) {
                  job.skipped++;
                  continue;
                }
                if (inventoryFull(bot)) {
                  if (args.tossJunk) {
                    await tossJunk(bot, DEFAULT_KEEP);
                  }
                  if (inventoryFull(bot)) {
                    job.message = `Paused: inventory full at Y${y} row Z${zz} – went back to base`;
                    bot.chat('My inventory is full! Heading back to base.');
                    job.stopRequested = true;
                    await goHome(bot);
                    break;
                  }
                }
                job.message = `Digging Y${y}, row Z${zz}`;
                await digOne(bot, pos, job, false);
              }
              await collectNearbyDrops(bot, 6);
            }
          }
          if (!job.stopRequested) {
            job.message = `Finished: dug ${job.dug} blocks, skipped ${job.skipped}`;
            bot.chat(`Big hole done! Dug ${job.dug} blocks.`);
          } else if (!job.message.startsWith('Paused')) {
            job.message = `Stopped: dug ${job.dug}, skipped ${job.skipped}`;
          }
        } catch (e) {
          job.message = `Error: ${e}`;
          log('error', `dig-area failed: ${e}`);
        } finally {
          job.running = false;
        }
      })();

      return factory.createResponse(`Started ${job.name}. It runs in the background; use work-status to check and stop-work to stop.`);
    }
  );

  factory.registerTool(
    "set-mine-entrance",
    "Set the top of the mine stairwell. With no coordinates, uses where the nearest player is standing. Direction is the way the stairs go down (default: away from base).",
    {
      x: z.coerce.number().optional(), y: z.coerce.number().optional(), z: z.coerce.number().optional(),
      direction: z.enum(['east', 'south', 'west', 'north']).optional(),
    },
    async ({ x, y, z: zz, direction }: { x?: number; y?: number; z?: number; direction?: 'east' | 'south' | 'west' | 'north' }) => {
      const bot = getBot();
      let pos: Vec3;
      if (x !== undefined && y !== undefined && zz !== undefined) pos = new Vec3(Math.floor(x), Math.floor(y), Math.floor(zz));
      else {
        const pl = Object.values(bot.players).find(p => p.entity && p.username !== bot.username);
        if (!pl?.entity) return factory.createResponse("I can't see you. Give me coordinates.");
        pos = pl.entity.position.floored();
      }
      let dir = direction ? ['east', 'south', 'west', 'north'].indexOf(direction) : 0;
      if (!direction && home) {
        const away = pos.minus(home);
        dir = Math.abs(away.x) >= Math.abs(away.z) ? (away.x >= 0 ? 0 : 2) : (away.z >= 0 ? 1 : 3);
      }
      mine = { entrance: { x: pos.x, y: pos.y, z: pos.z }, dir, branches: {} };
      saveMine();
      return factory.createResponse(`Mine entrance set at (${pos.x}, ${pos.y}, ${pos.z}), stairs heading ${['east', 'south', 'west', 'north'][dir]}.`);
    }
  );

  factory.registerTool(
    "mine-ore",
    "Go on a mining trip for an ore (e.g. 'coal', 'iron', 'diamond'): digs a straight staircase down to the right level, strip-mines in straight tunnels taking ore it finds in the walls, then walks back the same way. Background job; check with work-status.",
    {
      blockType: z.string().describe("Block to mine, e.g. 'coal_ore'. Use 'deepslate_' versions for deep ores."),
      alsoMine: z.array(z.string()).optional().describe("Other block types to count too, e.g. ['deepslate_coal_ore']"),
      target: z.coerce.number().int().positive().describe("How many blocks to mine"),
      maxDistance: z.coerce.number().optional().describe("Search radius (default 32)"),
    },
    async ({ blockType, alsoMine, target, maxDistance = 32 }: { blockType: string; alsoMine?: string[]; target: number; maxDistance?: number }) => {
      const bot = getBot();
      if (currentJob?.running) {
        return factory.createResponse(`Already running job '${currentJob.name}'. Call stop-work first.`);
      }
      const mcData = minecraftData(bot.version);
      const names = [blockType, ...(alsoMine ?? [])];
      const ids = names.map(n => mcData.blocksByName[n]?.id).filter((id): id is number => id !== undefined);
      if (ids.length === 0) {
        return factory.createResponse(`Unknown block type: ${blockType}`);
      }
      // Loose names: 'coal' / 'diamonds' -> the ore and its deepslate version
      const kind = blockType.toLowerCase().replace(/^deepslate_/, '').replace(/_ore$/, '').replace(/s$/, '');
      for (const n of [`${kind}_ore`, `deepslate_${kind}_ore`]) {
        const id = mcData.blocksByName[n]?.id;
        if (id !== undefined && !ids.includes(id)) ids.push(id);
      }
      if (!bot.inventory.items().some(i => i.name.endsWith('_pickaxe'))) {
        return factory.createResponse("He hasn't got a pickaxe.");
      }
      if (inventoryFull(bot)) await tossJunk(bot, DEFAULT_KEEP);
      applyProtection(bot);
      const job = startJob(`mining trip: ${kind} x${target}`);
      void maxDistance;
      (async () => {
        try {
          await mineTrip(bot, job, kind, new Set(ids), target);
        } catch (e) {
          job.message = `Error: ${e}`;
          log('error', `mining trip failed: ${e}`);
        } finally {
          job.running = false;
        }
      })();

      return factory.createResponse(`Started ${job.name}. It runs in the background; use work-status to check and stop-work to stop.`);
    }
  );

  factory.registerTool(
    "protect-blocks",
    "Set which block types the bot must never break (when digging or finding its way). Stone bricks, chests, furnaces, crafting tables, ladders, torches, glass, doors and beds are protected by default.",
    {
      add: z.array(z.string()).optional().describe("Block names to protect, e.g. ['oak_planks', 'polished_andesite']"),
      remove: z.array(z.string()).optional().describe("Block names to stop protecting"),
    },
    async ({ add, remove }: { add?: string[]; remove?: string[] }) => {
      const bot = getBot();
      for (const n of add ?? []) protectedNames.add(n);
      for (const n of remove ?? []) protectedNames.delete(n);
      // rebuild pathfinder set from scratch so removals take effect
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const movements: any = (bot.pathfinder as any).movements;
      if (movements) movements.blocksCantBreak = new Set();
      applyProtection(bot);
      return factory.createResponse(`Protected blocks: ${[...protectedNames].sort().join(', ')} (plus all beds and doors)`);
    }
  );

  factory.registerTool(
    "set-home",
    "Set the base the bot returns to when its bag is full (default -386, 54, 71). With no coordinates, uses the bot's current position.",
    {
      x: z.coerce.number().optional(), y: z.coerce.number().optional(), z: z.coerce.number().optional(),
    },
    async ({ x, y, z: zz }: { x?: number; y?: number; z?: number }) => {
      const bot = getBot();
      home = (x !== undefined && y !== undefined && zz !== undefined)
        ? new Vec3(x, y, zz)
        : bot.entity.position.floored();
      return factory.createResponse(`Home set to (${home.x}, ${home.y}, ${home.z})`);
    }
  );

  factory.registerTool(
    "work-status",
    "Check the progress of the current or last background job (dig-area / mine-ore)",
    {},
    async () => {
      if (!currentJob) return factory.createResponse('No job has been started.');
      const mins = Math.round((Date.now() - currentJob.startedAt) / 60000);
      return factory.createResponse(
        `${currentJob.running ? 'RUNNING' : 'NOT RUNNING'}: ${currentJob.name}\n` +
        `Dug: ${currentJob.dug}, skipped: ${currentJob.skipped}, minutes: ${mins}\n` +
        `Status: ${currentJob.message}`
      );
    }
  );

  factory.registerTool(
    "stop-work",
    "Stop everything straight away: the background job, walking, digging and following.",
    {},
    async () => {
      const bot = getBot();
      const had = currentJob?.running ? `${currentJob.name} (dug ${currentJob.dug} so far)` : null;
      stopEverything(bot);
      return factory.createResponse(had ? `Stopped ${had} and everything else` : 'Stopped everything');
    }
  );
}
