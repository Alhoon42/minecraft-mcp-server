import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'claudebot-sim-'));
process.env.CLAUDEBOT_DIR = tmp;
process.env.CLAUDEBOT_FAST = '1';

const { Vec3, goals, Movements, makeWorld, makeBot } = await import('./fake.mjs');
const live = await import('../live/index.mjs');
const jobs = await import('../live/jobs.mjs');
const nav = await import('../live/nav.mjs');
const trail = await import('../live/trail.mjs');

let bot = null;
await live.start({ deps: { Vec3, pathfinder: { goals, Movements } }, getBot: () => bot, log: () => {}, label: 'sim' });

let failures = 0;
const check = (name, ok, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`); if (!ok) failures++; };
const waitJob = async (ms = 120000) => {
  const until = Date.now() + ms;
  while (jobs.currentJob()?.running && Date.now() < until) await new Promise(r => setTimeout(r, 20));
  return jobs.currentJob();
};
const cell = b => { const p = b.entity.position.floored(); return `${p.x},${p.y},${p.z}`; };

function buildMineWorld() {
  const w = makeWorld();
  w.fill(-381, 29, 55, -377, 31, 58, 'air');           // little room at the bottom of the player's stairs
  w.fill(-382, 28, 54, -382, 31, 59, 'stone_bricks');  // his brick wall, right beside the entrance
  w.set(-380, 29, 57, 'chest');
  // coal: a vein off to the south of the right branch (needs a side tunnel)
  w.set(-370, 17, 45, 'coal_ore'); w.set(-370, 17, 46, 'coal_ore'); w.set(-369, 17, 46, 'coal_ore'); w.set(-369, 18, 46, 'coal_ore');
  // coal in the tunnel wall and under it
  w.set(-365, 16, 40, 'coal_ore'); w.set(-365, 15, 40, 'coal_ore');
  w.set(-360, 15, 41, 'coal_ore');
  // coal up and to the north (side tunnel with stairs)
  w.set(-350, 20, 30, 'coal_ore'); w.set(-350, 21, 30, 'coal_ore');
  // coal with lava next to it: must be left alone
  w.set(-345, 16, 44, 'coal_ore'); w.set(-345, 16, 45, 'lava'); w.set(-345, 17, 45, 'lava');
  // gravel over the branch
  w.fill(-372, 18, 41, -371, 20, 41, 'gravel');
  // a chasm across the branch
  w.fill(-340, 9, 39, -338, 18, 43, 'air');
  // lava across the branch further on
  w.fill(-330, 15, 40, -330, 18, 42, 'lava');
  return w;
}

// ---------------------------------------------------------------- 1. mining trip
{
  const w = buildMineWorld();
  bot = makeBot(w, { x: -378, y: 29, z: 57 }, { items: { iron_pickaxe: 1, cobblestone: 20, torch: 8 } });
  live.onBot(bot);
  const msg = await live.handlers['mine-ore']({ blockType: 'coal', target: 64 });
  check('trip 1 starts', /Started/.test(msg), msg);
  const job = await waitJob();
  console.log('   result:', job.result);
  check('trip 1 finished', job && !job.running);
  check('no rule broken', bot.log.violations.length === 0, bot.log.violations.slice(0, 5).join(' | '));
  check('back at the entrance', cell(bot) === '-379,29,55', cell(bot));
  const coal = bot._inv.get('coal') ?? 0;
  check('got the reachable coal (9), left the lava one', coal === 9, `coal=${coal}`);
  check('lava-side coal untouched, no tunnel wasted on it', w.get(-345, 16, 44) === 'coal_ore' && w.get(-345, 16, 42) === 'stone');
  check('stopped for the lava ahead', /lava or water/.test(job.result));
  // straightness: every block dug is on the stair line, the branch line, or a side tunnel / vein
  const offLine = bot.log.dug.filter(s => {
    const [x, y, z] = s.split(',').map(Number);
    const stair = x === -379 && z <= 54 && z >= 41;
    const branch = z === 41 && y >= 16 && y <= 21;           // (gravel that fell in counts)
    const side = [-370, -369, -365, -360, -350].includes(x);
    return !(stair || branch || side);
  });
  check('everything dug is on a straight line', offLine.length === 0, offLine.slice(0, 8).join(' | '));
  check('bridged the chasm', bot.log.placed.some(s => s.startsWith('cobblestone@-339,15,41')), bot.log.placed.filter(s => !s.startsWith('torch')).join(' '));
  const mine = JSON.parse(fs.readFileSync(path.join(tmp, 'mine.json'), 'utf8'));
  check('branch length saved, marked blocked', mine.tunnels['16']?.R?.blocked === true && mine.tunnels['16'].R.len === 47, JSON.stringify(mine.tunnels));
  console.log(`   (${bot.log.dug.length} blocks dug, ${bot.log.gotos} walks)`);

  // ---- trip 2: should use the left branch now
  w.set(-390, 16, 43, 'coal_ore'); w.set(-391, 16, 43, 'coal_ore'); w.set(-391, 16, 44, 'coal_ore');
  const before = bot._inv.get('coal');
  await live.handlers['mine-ore']({ blockType: 'coal_ore', target: 3 });
  const job2 = await waitJob();
  console.log('   result:', job2.result);
  check('trip 2 got 3 more from the left branch', (bot._inv.get('coal') - before) === 3 && /Left branch/.test(job2.result));
  check('trip 2 back at the entrance', cell(bot) === '-379,29,55', cell(bot));
  check('still no rule broken', bot.log.violations.length === 0, bot.log.violations.slice(0, 5).join(' | '));

  // ---- trip 3: cobblestone
  const cob = bot._inv.get('cobblestone') ?? 0;
  await live.handlers['mine-ore']({ blockType: 'cobblestone', target: 30 });
  const job3 = await waitJob();
  console.log('   result:', job3.result);
  check('trip 3 brought 30+ cobblestone', (bot._inv.get('cobblestone') - cob) >= 30 && cell(bot) === '-379,29,55', `${bot._inv.get('cobblestone') - cob} at ${cell(bot)}`);

  // ---- stop in the middle of a trip
  await live.handlers['mine-ore']({ blockType: 'iron', target: 5 });
  await new Promise(r => setTimeout(r, 30));
  const s = await live.handlers['stop-work']();
  const job4 = await waitJob(5000);
  check('stop works straight away', job4 && !job4.running && /Stopped/.test(job4.result), `${s} / ${job4.result}`);
}

// ---------------------------------------------------------------- 2. walking that needs digging
for (const silent of [false, true]) {
  const w = makeWorld();
  w.fill(0, 64, 0, 2, 65, 0, 'air');               // sealed pocket
  w.fill(20, 70, 10, 24, 72, 12, 'air');           // target room, up a bit
  w.fill(10, 60, -3, 10, 75, 30, 'stone_bricks');  // a brick wall in between (must go round or stop)
  w.fill(10, 60, 3, 10, 75, 6, 'stone');           // ... with a gap in it further along
  bot = makeBot(w, { x: 0, y: 64, z: 0 }, { items: { iron_pickaxe: 1, cobblestone: 10 }, silentNoPath: silent });
  live.onBot(bot);
  let err = '';
  try { await live.handlers['move-to-position']({ x: 22, y: 70, z: 11, range: 1, timeoutMs: 60000 }); } catch (e) { err = e.message; }
  // The fake planner can't dig round, so success isn't guaranteed here; what matters is: honest result, no damage.
  const p = bot.entity.position;
  const there = Math.hypot(p.x - 22.5, p.y - 70, p.z - 11.5) <= 2.3;
  check(`blocked walk (planner ${silent ? 'lies' : 'honest'}): honest outcome`, there ? err === '' : /Couldn't get to/.test(err), err || 'arrived');
  check(`blocked walk (planner ${silent ? 'lies' : 'honest'}): no brick broken`, bot.log.violations.length === 0, bot.log.violations.join(' | '));
}
{
  const w = makeWorld();
  w.fill(0, 64, 0, 2, 65, 0, 'air');
  w.fill(18, 58, 9, 22, 60, 12, 'air');
  bot = makeBot(w, { x: 0, y: 64, z: 0 }, { items: { iron_pickaxe: 1 }, silentNoPath: true });
  live.onBot(bot);
  let err = '';
  try { await live.handlers['move-to-position']({ x: 20, y: 58, z: 10, range: 1 }); } catch (e) { err = e.message; }
  const p = bot.entity.position;
  check('digs a straight tunnel to somewhere sealed off', Math.hypot(p.x - 20.5, p.y - 58, p.z - 10.5) <= 2.3 && !err, err || cell(bot));
  check('tunnel walk: no rule broken', bot.log.violations.length === 0, bot.log.violations.join(' | '));
  const xs = new Set(bot.log.dug.map(s => s.split(',')[2]));
  check('tunnel is two straight legs', xs.size <= 12, `${bot.log.dug.length} blocks`);
}

// ---------------------------------------------------------------- 3. trail
{
  trail.clearTrail();
  const w = makeWorld();
  w.fill(0, 64, 0, 40, 65, 0, 'air');
  bot = makeBot(w, { x: 0, y: 64, z: 0 });
  for (let x = 0; x <= 40; x++) { bot.entity.position = new Vec3(x + 0.5, 64, 0.5); trail.record(bot); }
  const r = trail.trailRoute(new Vec3(40, 64, 0), new Vec3(0, 64, 0));
  check('trail remembers the way back', !!r && r.length > 10 && r[r.length - 1].x <= 1, r ? `${r.length} crumbs` : 'none');
}

// ---------------------------------------------------------------- 4. dig-area
{
  const w = makeWorld((x, y, z) => (y <= 64 ? 'stone' : 'air'));
  w.set(3, 64, 3, 'chest');
  w.fill(6, 62, 0, 6, 64, 6, 'stone_bricks');
  bot = makeBot(w, { x: 0, y: 65, z: 0 }, { items: { iron_pickaxe: 1 } });
  live.onBot(bot);
  await live.handlers['dig-area']({ x1: 1, z1: 1, x2: 8, z2: 5, topY: 64, bottomY: 63 });
  const job = await waitJob();
  console.log('   result:', job.result);
  check('dig-area finishes', /Finished/.test(job.result));
  check('dig-area leaves chest, bricks and the 3-block margin', bot.log.violations.length === 0 && w.get(3, 64, 3) === 'chest' && w.get(4, 64, 3) === 'stone' && w.get(8, 64, 3) === 'stone', bot.log.violations.join('|'));
  check('dig-area dug the rest', w.get(1, 64, 1) === 'air' && w.get(1, 63, 5) === 'air' && w.get(2, 64, 3) === 'air');
}

await live.stop();
console.log(failures === 0 ? '\nALL PASSED' : `\n${failures} FAILED`);
fs.rmSync(tmp, { recursive: true, force: true });
process.exit(failures === 0 ? 0 : 1);
