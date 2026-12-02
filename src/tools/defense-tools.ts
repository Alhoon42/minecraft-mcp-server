import mineflayer from 'mineflayer';
import pathfinderPkg from 'mineflayer-pathfinder';
const { goals } = pathfinderPkg;
import { log } from '../logger.js';
import { liveActive } from '../live.js';

/*
 * Simple self-defence: when he gets hurt and a hostile mob is right next to him (within 3.5
 * blocks), he hits back with his best sword or axe until it's dead or gone. He never runs away
 * and never chases far. Creepers are left alone. Jobs pause while he fights.
 */

const WEAPONS = ['netherite_sword', 'diamond_sword', 'iron_sword', 'stone_sword', 'golden_sword', 'wooden_sword',
  'netherite_axe', 'diamond_axe', 'iron_axe', 'stone_axe', 'golden_axe', 'wooden_axe'];
const NEVER_HIT = new Set(['creeper', 'player', 'villager', 'iron_golem', 'wolf', 'cat', 'horse', 'item']);

let fighting = false;
export function isFighting(): boolean { return fighting; }

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function attackerNearby(bot: mineflayer.Bot): any {
  const me = bot.entity.position;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const mobs = (Object.values(bot.entities) as any[]).filter(e =>
    e && e !== bot.entity && e.type === 'hostile' && e.name && !NEVER_HIT.has(e.name) &&
    e.position && e.position.distanceTo(me) <= 3.5);
  mobs.sort((a, b) => a.position.distanceTo(me) - b.position.distanceTo(me));
  return mobs[0] ?? null;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function fight(bot: mineflayer.Bot, mob: any): Promise<void> {
  for (const w of WEAPONS) {
    const item = bot.inventory.items().find(i => i.name === w);
    if (item) { try { await bot.equip(item, 'hand'); } catch { /* ignore */ } break; }
  }
  const until = Date.now() + 15000;
  while (Date.now() < until && mob.isValid) {
    const d = mob.position.distanceTo(bot.entity.position);
    if (d > 6) break; // don't chase
    if (d > 3) {
      bot.pathfinder.setGoal(new goals.GoalFollow(mob, 2), true);
    } else {
      bot.pathfinder.setGoal(null);
      try {
        await bot.lookAt(mob.position.offset(0, (mob.height ?? 1.8) * 0.8, 0), true);
        bot.attack(mob);
      } catch { /* mob gone */ }
    }
    await sleep(600);
  }
  bot.pathfinder.setGoal(null);
}

const attached = new WeakSet<object>();
export function attachDefence(bot: mineflayer.Bot | null | undefined): void {
  if (!bot || attached.has(bot)) return;
  attached.add(bot);
  let last = bot.health ?? 20;
  bot.on('health', () => {
    const hurt = bot.health < last;
    last = bot.health;
    if (liveActive()) return;
    if (!hurt || bot.health <= 0 || fighting) return;
    const mob = attackerNearby(bot);
    if (!mob) return; // hurt by a fall, lava etc.: nothing to fight
    fighting = true;
    log('info', `defence: fighting ${mob.name}`);
    fight(bot, mob).catch(() => {}).finally(() => { fighting = false; });
  });
  bot.on('death', () => { fighting = false; });
}
