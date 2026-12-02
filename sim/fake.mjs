// A small pretend Minecraft world + bot, enough to run the live code's digging and route logic
// without the game. Walking is simplified: "goto" jumps him to the goal if a walkable route exists.
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const VEC = process.env.VEC3_PATH || '/tmp/claude-0/-home-claude/7b8a00e7-7929-54df-a34f-0e78622fc4aa/scratchpad/deps/node-vec3/index.js';
export const { Vec3 } = require(VEC);

const NAMES = ['air', 'stone', 'deepslate', 'cobblestone', 'cobbled_deepslate', 'dirt', 'gravel', 'sand', 'coal_ore', 'deepslate_coal_ore',
  'iron_ore', 'deepslate_iron_ore', 'diamond_ore', 'deepslate_diamond_ore', 'lava', 'water', 'stone_bricks', 'stone_brick_stairs', 'glass',
  'chest', 'torch', 'wall_torch', 'bedrock', 'oak_log', 'oak_leaves', 'white_bed', 'oak_door', 'netherrack', 'tuff', 'andesite', 'diorite', 'granite'];
const EMPTY = new Set(['air', 'lava', 'water', 'torch', 'wall_torch']);
const DROP = { stone: 'cobblestone', deepslate: 'cobbled_deepslate', coal_ore: 'coal', deepslate_coal_ore: 'coal', iron_ore: 'raw_iron',
  deepslate_iron_ore: 'raw_iron', diamond_ore: 'diamond', deepslate_diamond_ore: 'diamond' };
const ITEMS = [...new Set([...NAMES, ...Object.values(DROP), 'iron_pickaxe', 'iron_sword', 'bread'])];

export const goals = {
  GoalBlock: class { constructor(x, y, z) { Object.assign(this, { x, y, z, kind: 'block' }); } },
  GoalNear: class { constructor(x, y, z, range) { Object.assign(this, { x, y, z, range, kind: 'near' }); } },
  GoalFollow: class { constructor(e, range) { Object.assign(this, { e, range, kind: 'follow' }); } },
  GoalInvert: class { constructor(g) { this.g = g; this.kind = 'invert'; } },
};
export class Movements {
  constructor(bot) { this.bot = bot; this.canDig = true; this.blocksCantBreak = new Set(); this.scafoldingBlocks = []; }
  getMoveDown() {}
}

const k = (x, y, z) => `${x},${y},${z}`;

export function makeWorld(defaultBlock = (x, y, z) => (y <= -64 ? 'bedrock' : y < 0 ? 'deepslate' : 'stone')) {
  const cells = new Map();
  return {
    cells,
    get(x, y, z) { return cells.get(k(x, y, z)) ?? defaultBlock(x, y, z); },
    set(x, y, z, name) { cells.set(k(x, y, z), name); },
    fill(x1, y1, z1, x2, y2, z2, name) {
      for (let x = Math.min(x1, x2); x <= Math.max(x1, x2); x++) for (let y = Math.min(y1, y2); y <= Math.max(y1, y2); y++)
        for (let z = Math.min(z1, z2); z <= Math.max(z1, z2); z++) cells.set(k(x, y, z), name);
    },
  };
}

export function makeBot(world, start, opts = {}) {
  const bot = new EventEmitter();
  bot.setMaxListeners(50);
  const blocksArray = NAMES.map((name, id) => ({ id, name, diggable: name !== 'bedrock' && name !== 'air' }));
  const blocksByName = Object.fromEntries(blocksArray.map(b => [b.name, b]));
  const itemsByName = Object.fromEntries(ITEMS.map((name, i) => [name, { id: 1000 + i, name }]));
  bot.registry = { blocksArray, blocksByName, itemsByName };
  bot.username = 'ClaudeBot';
  bot.health = 20; bot.food = 20;
  bot.time = { isDay: true };
  bot.game = { dimension: 'overworld', minY: -64 };
  bot.entities = {}; bot.players = {};
  bot.entity = { position: new Vec3(start.x + 0.5, start.y, start.z + 0.5), onGround: true, height: 1.8 };
  bot.entities[1] = bot.entity;
  bot.log = { dug: [], placed: [], violations: [], gotos: 0, falls: 0 };

  const inv = new Map(Object.entries(opts.items ?? { iron_pickaxe: 1, cobblestone: 16 }));
  bot.inventory = {
    items: () => [...inv].filter(([, c]) => c > 0).map(([name, count]) => ({ name, count, type: itemsByName[name]?.id ?? 0 })),
    emptySlotCount: () => Math.max(0, 36 - [...inv].filter(([, c]) => c > 0).reduce((s, [, c]) => s + Math.ceil(c / 64), 0)),
    slots: [],
  };
  bot.heldItem = null;
  bot.equip = async item => { bot.heldItem = item; };
  bot.tossStack = async item => { inv.set(item.name, 0); };
  bot.chat = msg => { (bot.log.chat ??= []).push(msg); };
  bot.lookAt = async () => {};
  bot.attack = () => {};
  bot.consume = async () => { bot.food = 20; };
  bot.setControlState = () => {};
  bot.clearControlStates = () => {};
  bot.stopDigging = () => {};
  bot.targetDigBlock = null;

  bot.blockAt = pos => {
    const name = world.get(pos.x, pos.y, pos.z);
    if (name === null) return null; // not loaded
    return {
      name, type: blocksByName[name]?.id ?? 1, position: new Vec3(pos.x, pos.y, pos.z),
      boundingBox: EMPTY.has(name) ? 'empty' : 'block', diggable: name !== 'bedrock',
      harvestTools: name.includes('ore') || name === 'stone' ? { [itemsByName.iron_pickaxe.id]: true } : undefined,
      digTime: () => 50, getProperties: () => ({}), skyLight: 0,
    };
  };
  bot.digTime = () => 5;

  const feetCell = () => bot.entity.position.floored();
  function settleFalling(x, y, z) {
    // loose blocks above an emptied cell drop into it
    let yy = y;
    while (['gravel', 'sand'].includes(world.get(x, yy + 1, z)) && world.get(x, yy, z) === 'air') {
      world.set(x, yy, z, world.get(x, yy + 1, z)); world.set(x, yy + 1, z, 'air'); yy++;
    }
  }
  bot.dig = async block => {
    const p = block.position;
    const f = feetCell();
    const name = world.get(p.x, p.y, p.z);
    if (p.x === f.x && p.z === f.z && p.y === f.y - 1) bot.log.violations.push(`dug the block under his own feet at ${p}`);
    if (name.includes('stone_brick') || name.includes('glass') || name === 'chest') bot.log.violations.push(`broke protected ${name} at ${p}`);
    const eye = bot.entity.position.offset(0, 1.62, 0);
    if (eye.distanceTo(p.offset(0.5, 0.5, 0.5)) > 5.2) bot.log.violations.push(`dug out of reach at ${p}`);
    // liquid next to a block he breaks flows in (simplified): flag it
    for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0]]) {
      const n = world.get(p.x + dx, p.y + dy, p.z + dz);
      if (n === 'lava' || n === 'water') bot.log.violations.push(`broke a block touching ${n} at ${p}`);
    }
    world.set(p.x, p.y, p.z, 'air');
    bot.log.dug.push(k(p.x, p.y, p.z));
    const drop = DROP[name] ?? name;
    inv.set(drop, (inv.get(drop) ?? 0) + 1);
    settleFalling(p.x, p.y, p.z);
    // did he lose his footing?
    if (world.get(f.x, f.y - 1, f.z) === 'air') bot.log.violations.push(`left himself standing on nothing at ${f}`);
  };
  bot.placeBlock = async (ref, face) => {
    const p = ref.position.plus(face);
    const item = bot.heldItem;
    if (!item || (inv.get(item.name) ?? 0) <= 0) throw new Error('nothing to place');
    if (world.get(p.x, p.y, p.z) !== 'air') throw new Error('occupied');
    inv.set(item.name, inv.get(item.name) - 1);
    world.set(p.x, p.y, p.z, item.name === 'torch' ? 'wall_torch' : item.name);
    bot.log.placed.push(`${item.name}@${k(p.x, p.y, p.z)}`);
  };
  bot.findBlocks = ({ matching, maxDistance = 16, count = 1 }) => {
    const ids = new Set(Array.isArray(matching) ? matching : [matching]);
    const me = bot.entity.position;
    const out = [];
    for (const [key, name] of world.cells) {
      if (!ids.has(blocksByName[name]?.id)) continue;
      const [x, y, z] = key.split(',').map(Number);
      const p = new Vec3(x, y, z);
      if (p.distanceTo(me) <= maxDistance) out.push(p);
    }
    out.sort((a, b) => a.distanceTo(me) - b.distanceTo(me));
    return out.slice(0, count);
  };
  bot.findBlock = () => null;

  // ---- walking: breadth-first over cells he could really walk between ----
  const open = (x, y, z) => EMPTY.has(world.get(x, y, z)) && !['lava', 'water'].includes(world.get(x, y, z));
  const solid = (x, y, z) => { const n = world.get(x, y, z); return n !== null && !EMPTY.has(n); };
  const stand = (x, y, z) => open(x, y, z) && open(x, y + 1, z) && solid(x, y - 1, z);
  function reachable(goalTest, max = 60000) {
    const s = feetCell();
    const seen = new Set([k(s.x, s.y, s.z)]);
    let frontier = [[s.x, s.y, s.z]];
    if (goalTest(s.x, s.y, s.z)) return [s.x, s.y, s.z];
    while (frontier.length && seen.size < max) {
      const next = [];
      for (const [x, y, z] of frontier) {
        for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const cand = [];
          if (stand(x + dx, y, z + dz)) cand.push([x + dx, y, z + dz]);
          else if (stand(x + dx, y + 1, z + dz) && open(x, y + 2, z)) cand.push([x + dx, y + 1, z + dz]);     // step up
          else if (open(x + dx, y, z + dz) && open(x + dx, y + 1, z + dz)) {                                // step down (up to 3)
            for (let d = 1; d <= 3; d++) if (stand(x + dx, y - d, z + dz)) { cand.push([x + dx, y - d, z + dz]); break; } else if (!open(x + dx, y - d, z + dz)) break;
          }
          for (const c of cand) {
            const key = k(...c);
            if (seen.has(key)) continue;
            seen.add(key);
            if (goalTest(...c)) return c;
            next.push(c);
          }
        }
      }
      frontier = next;
    }
    return null;
  }
  let currentGoal = null;
  bot.pathfinder = {
    movements: null, thinkTimeout: 5000,
    setMovements(m) { this.movements = m; },
    setGoal(g) { currentGoal = g; },
    stop() {},
    goto(goal) {
      bot.log.gotos++;
      return new Promise((resolve, reject) => setImmediate(() => {
        let test;
        if (goal.kind === 'block') test = (x, y, z) => x === goal.x && y === goal.y && z === goal.z;
        else if (goal.kind === 'near') test = (x, y, z) => (x - goal.x) ** 2 + (y - goal.y) ** 2 + (z - goal.z) ** 2 <= goal.range ** 2;
        else { reject(new Error('unsupported goal')); return; }
        const hit = reachable(test);
        if (!hit) {
          // like the real (old) planner: sometimes it just says "done" without moving
          if (opts.silentNoPath) resolve(); else { const e = new Error('No path'); e.name = 'NoPath'; reject(e); }
          return;
        }
        bot.entity.position = new Vec3(hit[0] + 0.5, hit[1], hit[2] + 0.5);
        resolve();
      }));
    },
  };
  bot._inv = inv;
  return bot;
}
