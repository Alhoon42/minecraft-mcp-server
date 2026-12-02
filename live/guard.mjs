import { goals } from './deps.mjs';
import { sleep, note, limit } from './util.mjs';

/*
 * Staying alive: hit back at mobs that come at him, back away from creepers, eat when hungry,
 * wear any armour he's given. Jobs pause while he fights and carry on afterwards.
 */

const HOSTILE = new Set(['zombie', 'husk', 'drowned', 'zombie_villager', 'skeleton', 'stray', 'bogged', 'spider', 'cave_spider',
  'witch', 'slime', 'magma_cube', 'phantom', 'pillager', 'vindicator', 'ravager', 'vex', 'evoker', 'silverfish', 'endermite',
  'wither_skeleton', 'blaze', 'piglin_brute', 'hoglin', 'zoglin', 'guardian', 'breeze', 'creaking']);
const RANGED = new Set(['skeleton', 'stray', 'bogged', 'pillager', 'witch', 'blaze', 'breeze']);
const WEAPONS = ['netherite_sword', 'diamond_sword', 'iron_sword', 'netherite_axe', 'diamond_axe', 'stone_sword', 'iron_axe',
  'golden_sword', 'wooden_sword', 'stone_axe', 'golden_axe', 'wooden_axe'];
const FOODS = ['golden_carrot', 'cooked_beef', 'cooked_porkchop', 'cooked_mutton', 'cooked_salmon', 'cooked_chicken', 'cooked_rabbit',
  'cooked_cod', 'bread', 'baked_potato', 'pumpkin_pie', 'apple', 'carrot', 'melon_slice', 'cookie', 'sweet_berries', 'beetroot',
  'dried_kelp', 'potato', 'beef', 'porkchop', 'mutton', 'rabbit', 'cod', 'salmon'];
const ARMOUR_TIERS = ['netherite', 'diamond', 'iron', 'chainmail', 'golden', 'leather', 'turtle'];
const ARMOUR_SLOTS = [['helmet', 'head', 5], ['chestplate', 'torso', 6], ['leggings', 'legs', 7], ['boots', 'feet', 8]];

const ignore = new Map(); // mob id -> time until which it's left alone (couldn't be reached)
const ignored = e => (ignore.get(e.id) ?? 0) > Date.now() && Date.now() - lastHurt > 1500;
let fighting = false;
let eating = false;
let lastHurt = 0;
export function isFighting() { return fighting; }
export function isEating() { return eating; }

function mobsNear(bot, radius, pick = () => true) {
  const me = bot.entity?.position;
  if (!me) return [];
  const out = [];
  for (const e of Object.values(bot.entities)) {
    if (!e || e === bot.entity || !e.position || !e.name || e.isValid === false) continue;
    if (!pick(e)) continue;
    const d = e.position.distanceTo(me);
    if (d <= radius) out.push([d, e]);
  }
  out.sort((a, b) => a[0] - b[0]);
  return out.map(x => x[1]);
}

async function equipWeapon(bot) {
  for (const w of WEAPONS) {
    const item = bot.inventory.items().find(i => i.name === w);
    if (item) { try { await bot.equip(item, 'hand'); } catch { /* ignore */ } return; }
  }
}

async function fight(bot, mob, chase) {
  await equipWeapon(bot);
  const until = Date.now() + 25000;
  let swings = 0;
  let lastContact = Date.now();
  while (Date.now() < until && mob.isValid !== false && bot.entity && bot.health > 0) {
    const d = mob.position.distanceTo(bot.entity.position);
    if (d > chase) break;
    if (Date.now() - lastContact > 5000 && Date.now() - lastHurt > 2500) {
      // can't get at it (behind a wall?) and it isn't hurting him: leave it be for a while
      ignore.set(mob.id, Date.now() + 30000);
      break;
    }
    if (d > 3.3) {
      try { bot.pathfinder.setGoal(new goals.GoalFollow(mob, 2), true); } catch { /* ignore */ }
      await sleep(250);
      continue;
    }
    try { bot.pathfinder.setGoal(null); } catch { /* ignore */ }
    try {
      await bot.lookAt(mob.position.offset(0, (mob.height ?? 1.8) * 0.8, 0), true);
      bot.attack(mob);
      swings++;
      lastContact = Date.now();
    } catch { /* it's gone */ }
    await sleep(620); // a sword's full-strength swing time
  }
  try { bot.pathfinder.setGoal(null); } catch { /* ignore */ }
  note(`fight with ${mob.name} over after ${swings} swings, health ${Math.round(bot.health)}`);
}

async function backAwayFrom(bot, creeper) {
  note('creeper close, backing away');
  const until = Date.now() + 6000;
  try {
    bot.pathfinder.setGoal(new goals.GoalInvert(new goals.GoalFollow(creeper, 9)), true);
    while (Date.now() < until && creeper.isValid !== false && bot.entity &&
      creeper.position.distanceTo(bot.entity.position) < 8) await sleep(200);
  } catch { /* ignore */ }
  try { bot.pathfinder.setGoal(null); } catch { /* ignore */ }
}

function startFight(bot, mob, chase) {
  if (fighting) return;
  fighting = true;
  note(`defending against ${mob.name}`);
  fight(bot, mob, chase).catch(() => {}).finally(() => { fighting = false; });
}

/** Called a few times a second. */
let surfacing = false;
function tick(bot, walkOnly) {
  if (!bot.entity || bot.health <= 0 || bot.isSleeping) return;
  // Running out of air under water: swim up (jump keeps him at the surface) until he can breathe
  const air = bot.oxygenLevel;
  if (typeof air === 'number' && bot.entity.isInWater && air < 17) {
    if (!surfacing) { surfacing = true; note(`short of air at ${bot.entity.position.floored()}, swimming up`); try { bot.pathfinder.setGoal(null); } catch { /* ignore */ } }
    bot.setControlState('jump', true);
    bot.setControlState('forward', false);
    return;
  }
  if (surfacing && (!bot.entity.isInWater || air >= 20)) { surfacing = false; try { bot.setControlState('jump', false); } catch { /* ignore */ } }
  if (fighting) return;
  const creeper = mobsNear(bot, 4.5, e => e.name === 'creeper')[0];
  if (creeper) {
    fighting = true;
    walkOnly(bot);
    backAwayFrom(bot, creeper).catch(() => {}).finally(() => { fighting = false; });
    return;
  }
  // Anything hostile within arm's reach gets hit, whether or not it has hurt him yet
  const close = mobsNear(bot, 4, e => HOSTILE.has(e.name) && !ignored(e) && Math.abs(e.position.y - bot.entity.position.y) <= 2.5)[0];
  if (close) { walkOnly(bot); startFight(bot, close, 6); return; }
  // Recently hurt from further off (an archer): go and deal with it
  if (Date.now() - lastHurt < 4000) {
    const shooter = mobsNear(bot, 16, e => RANGED.has(e.name) && !ignored(e))[0] ?? mobsNear(bot, 6, e => HOSTILE.has(e.name) && !ignored(e))[0];
    if (shooter) { walkOnly(bot); startFight(bot, shooter, 18); }
  }
}

/** Eat if he's hungry (or hurt and not full). Returns true if he ate. */
export async function maybeEat(bot) {
  if (eating || fighting || !bot.entity || bot.health <= 0) return false;
  const hungry = bot.food <= 14 || (bot.health <= 12 && bot.food < 20);
  if (!hungry) return false;
  const items = bot.inventory.items();
  const food = FOODS.map(n => items.find(i => i.name === n)).find(Boolean);
  if (!food) return false;
  eating = true;
  try {
    await bot.equip(food, 'hand');
    await limit(bot.consume(), 4000);
    note(`ate ${food.name}, food now ${bot.food}`);
    return true;
  } catch { return false; } finally { eating = false; }
}

/** Put on any armour in his bag that's better than nothing. */
export async function wearArmour(bot) {
  if (!bot.entity || fighting) return;
  for (const [piece, dest, slot] of ARMOUR_SLOTS) {
    try {
      if (bot.inventory.slots[slot]) continue; // already wearing something there
      const items = bot.inventory.items().filter(i => i.name.endsWith(`_${piece}`));
      if (items.length === 0) continue;
      items.sort((a, b) => ARMOUR_TIERS.findIndex(t => a.name.startsWith(t)) - ARMOUR_TIERS.findIndex(t => b.name.startsWith(t)));
      await bot.equip(items[0], dest);
      note(`put on ${items[0].name}`);
    } catch { /* ignore */ }
  }
}

/** Wait here while he's fighting or eating (so jobs don't fight him for the controls). */
export async function calm(bot, tok) {
  let waited = 0;
  while ((fighting || eating) && waited < 40000) {
    tok?.check();
    await sleep(200);
    waited += 200;
  }
  tok?.check();
}

export function hostileCount(bot, radius = 12) {
  return mobsNear(bot, radius, e => HOSTILE.has(e.name) || e.name === 'creeper').length;
}
export function nearestHostile(bot, radius = 24) {
  return mobsNear(bot, radius, e => HOSTILE.has(e.name) || e.name === 'creeper')[0] ?? null;
}

/** Start watching. Returns a function that stops it. */
export function attachGuard(bot, { walkOnly, idle }) {
  let last = bot.health ?? 20;
  const onHealth = () => {
    if (bot.health < last) lastHurt = Date.now();
    last = bot.health;
  };
  bot.on('health', onHealth);
  const t1 = setInterval(() => { try { tick(bot, walkOnly); } catch (e) { note(`guard tick: ${e}`); } }, 350);
  const t2 = setInterval(() => {
    wearArmour(bot).catch(() => {});
    if (idle()) maybeEat(bot).catch(() => {});
  }, 5000);
  return () => {
    clearInterval(t1); clearInterval(t2);
    try { bot.removeListener('health', onHealth); } catch { /* ignore */ }
    fighting = false; eating = false;
  };
}
