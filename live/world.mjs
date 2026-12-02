import { key, loadJson, saveJson } from './util.mjs';

/*
 * What the blocks around him mean: what he can walk through, what he may break, what is part
 * of the player's base and must be left alone, and what is dangerous.
 */

// ---------- saved settings ----------
export const state = Object.assign(
  { home: { x: -386, y: 54, z: 71 }, protectAdd: [], protectRemove: [], death: null },
  loadJson('state.json', {})
);
export function saveState() { saveJson('state.json', state); }

// ---------- block kinds ----------
const AIR = new Set(['air', 'cave_air', 'void_air']);
const LIQUID = new Set(['water', 'lava', 'bubble_column', 'seagrass', 'tall_seagrass', 'kelp', 'kelp_plant']);
const HOT = new Set(['lava', 'fire', 'soul_fire', 'magma_block', 'campfire', 'soul_campfire']);
const UNBREAKABLE = new Set(['bedrock', 'barrier', 'end_portal_frame', 'end_portal', 'nether_portal', 'command_block',
  'chain_command_block', 'repeating_command_block', 'structure_block', 'jigsaw', 'reinforced_deepslate', 'spawner', 'trial_spawner', 'vault']);
const FALLING = new Set(['sand', 'red_sand', 'gravel', 'suspicious_sand', 'suspicious_gravel', 'anvil', 'chipped_anvil', 'damaged_anvil',
  'pointed_dripstone', 'dragon_egg', 'scaffolding']);
const DEFAULT_PROTECTED = ['stone_bricks', 'chest', 'trapped_chest', 'barrel', 'furnace', 'blast_furnace', 'smoker', 'crafting_table',
  'ladder', 'torch', 'wall_torch', 'lantern', 'hopper', 'anvil', 'enchanting_table', 'bookshelf', 'brewing_stand', 'ender_chest',
  'polished_deepslate', 'polished_deepslate_stairs', 'polished_deepslate_slab', 'polished_deepslate_wall', 'farmland', 'composter',
  'stonecutter', 'smithing_table', 'grindstone', 'loom', 'cartography_table', 'fletching_table', 'lectern', 'jukebox', 'bell'];

export const isAir = b => !!b && AIR.has(b.name);
export function isLiquid(b) {
  if (!b) return false;
  if (LIQUID.has(b.name)) return true;
  try { return b.getProperties?.().waterlogged === true; } catch { return false; }
}
export const isLava = b => !!b && b.name === 'lava';
export const isHot = b => !!b && HOT.has(b.name);
/** Open space he can stand in / walk through. */
export const isOpen = b => !!b && b.boundingBox === 'empty' && !isLiquid(b) && !HOT.has(b.name) && b.name !== 'cobweb' && b.name !== 'powder_snow';
/** Something solid to stand on. */
export const isSolid = b => !!b && b.boundingBox === 'block' && !isLiquid(b) && !HOT.has(b.name);
export const isFalling = b => !!b && (FALLING.has(b.name) || b.name.endsWith('_concrete_powder'));
export const isBrickName = n => !!n && n.includes('stone_brick'); // bricks, and brick stairs/slabs/walls
export const isGlassName = n => !!n && n.includes('glass');

export function protectedNames() {
  const s = new Set(DEFAULT_PROTECTED);
  for (const n of state.protectAdd ?? []) s.add(n);
  for (const n of state.protectRemove ?? []) s.delete(n);
  return s;
}
let protCache = null;
export function resetProtected() { protCache = null; }
/** Block types he must never break, wherever they are. */
export function isProtectedName(name) {
  if (!name) return false;
  if (!protCache) protCache = protectedNames();
  return protCache.has(name) || isBrickName(name) || isGlassName(name) || name.endsWith('_bed') || name.endsWith('_door') ||
    name.endsWith('_trapdoor') || name.endsWith('_sign') || name.endsWith('_hanging_sign') || name.endsWith('shulker_box') ||
    name.endsWith('_fence_gate');
}

// ---------- the player's base ----------
// Part of the base = within 3 blocks of stone bricks or glass, or inside a ring of stone bricks
// on that level (or the level above, so the floor under a walled room counts). Nothing is broken
// or placed there. Further down is free to dig.
const BUFFER = 3;
const RING_REACH = 24;
const zoneCache = new Map();
export function clearZoneCache() { zoneCache.clear(); }

function enclosedOnLevel(bot, pos) {
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    let hit = false;
    for (let i = 1; i <= RING_REACH; i++) {
      const b = bot.blockAt(pos.offset(dx * i, 0, dz * i));
      if (!b) break;
      if (isBrickName(b.name)) { hit = true; break; }
    }
    if (!hit) return false;
  }
  return true;
}

export function inBaseZone(bot, pos) {
  const k = key(pos);
  const c = zoneCache.get(k);
  const now = Date.now();
  if (c && now - c.t < 15000) return c.v;
  let v = false;
  outer: for (let dx = -BUFFER; dx <= BUFFER; dx++) for (let dy = -BUFFER; dy <= BUFFER; dy++) for (let dz = -BUFFER; dz <= BUFFER; dz++) {
    const n = bot.blockAt(pos.offset(dx, dy, dz))?.name;
    if (n && (isBrickName(n) || isGlassName(n))) { v = true; break outer; }
  }
  if (!v) v = enclosedOnLevel(bot, pos) || enclosedOnLevel(bot, pos.offset(0, 1, 0));
  if (zoneCache.size > 30000) zoneCache.clear();
  zoneCache.set(k, { v, t: now });
  return v;
}

let lastNotice = 0;
/** Stone bricks or glass far from home could be a stronghold or ruin: tell the player (never near base). */
export function noticeBase(bot, pos) {
  const h = state.home;
  if (h && Math.hypot(pos.x - h.x, pos.y - h.y, pos.z - h.z) <= 64) return;
  if (Date.now() - lastNotice < 30000) return;
  lastNotice = Date.now();
  let hint = '';
  outer: for (let dx = -5; dx <= 5; dx++) for (let dy = -5; dy <= 5; dy++) for (let dz = -5; dz <= 5; dz++) {
    const n = bot.blockAt(pos.offset(dx, dy, dz))?.name ?? '';
    if (n === 'end_portal_frame') { hint = ' There is an end portal frame here: this is a stronghold!'; break outer; }
    if (!hint && (n === 'cracked_stone_bricks' || n === 'mossy_stone_bricks')) hint = ' Cracked or mossy stone bricks: probably a stronghold.';
  }
  try { bot.chat(`Found stone bricks or glass at (${pos.x}, ${pos.y}, ${pos.z}), far from base, so I'm leaving it alone.${hint}`); } catch { /* ignore */ }
}

const SIDES = [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0], [0, -1, 0]];

/**
 * May he break the block at pos?
 *  'open'    nothing there to break (air, grass, a torch...)
 *  'ok'      yes
 *  'blocked' no: protected, part of the base, unbreakable or not loaded
 *  'danger'  no: lava or water is touching it (breaking it would let it in)
 * `allow` is a set of position keys that may be dug even inside the base buffer (the mine's own
 * stairwell); protected block types are still never broken.
 * `planned` is a set of position keys about to be dug too (their liquids are checked themselves).
 */
export function canBreak(bot, pos, { allow = null, planned = null } = {}) {
  const b = bot.blockAt(pos);
  if (!b) return 'blocked';
  if (isLiquid(b) || isHot(b)) return 'danger';
  if (isOpen(b)) return 'open';
  if (UNBREAKABLE.has(b.name) || isProtectedName(b.name) || b.diggable === false) return 'blocked';
  if (!(allow && allow.has(key(pos))) && inBaseZone(bot, pos)) { noticeBase(bot, pos); return 'blocked'; }
  for (const [dx, dy, dz] of SIDES) {
    if (dy === -1) continue; // what's underneath can't flow up
    const q = pos.offset(dx, dy, dz);
    if (planned && planned.has(key(q))) continue;
    const n = bot.blockAt(q);
    if (isLiquid(n) || isLava(n)) return 'danger';
  }
  return 'ok';
}

/** How far he'd fall stepping into the column at pos (0 = solid floor right under it). */
export function dropBelow(bot, pos, max = 8) {
  for (let i = 1; i <= max; i++) {
    const b = bot.blockAt(pos.offset(0, -i, 0));
    if (!b) return max;
    if (isSolid(b)) return i - 1;
    if (isLiquid(b) || isHot(b)) return max; // don't count on landing in it
  }
  return max;
}

/** Can he stand here: two open blocks with solid ground under them. */
export function standable(bot, pos) {
  return isOpen(bot.blockAt(pos)) && isOpen(bot.blockAt(pos.offset(0, 1, 0))) && isSolid(bot.blockAt(pos.offset(0, -1, 0)));
}
