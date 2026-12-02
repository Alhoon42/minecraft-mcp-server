import { Vec3 } from './deps.mjs';
import { loadJson, saveJson, note } from './util.mjs';

/*
 * A trail of breadcrumbs: every couple of blocks he walks, he remembers the spot and which
 * spot he came from. Anywhere he has been, he can get back to by following the trail, even
 * when the route planner can't work out the way (long routes, stairs, his own tunnels).
 */

const SPACING = 2.2;   // drop a crumb about this often
const MERGE = 1.3;     // closer than this to an old crumb: reuse it (joins paths where they cross)
const MAX = 6000;

let crumbs = [];       // { x, y, z, to: [index, ...] }  (x,y,z are block coords of his feet)
let grid = new Map();  // "cx,cy,cz" (3-block cells) -> [index]
let lastIdx = -1;
let dirty = false;
let dimension = '';

const cellKey = (x, y, z) => `${Math.floor(x / 3)},${Math.floor(y / 3)},${Math.floor(z / 3)}`;

function index(i) {
  const c = crumbs[i];
  const k = cellKey(c.x, c.y, c.z);
  if (!grid.has(k)) grid.set(k, []);
  grid.get(k).push(i);
}

export function loadTrail() {
  const data = loadJson('trail.json', null);
  crumbs = Array.isArray(data?.crumbs) ? data.crumbs.filter(c => c && Number.isFinite(c.x) && Array.isArray(c.to)) : [];
  dimension = data?.dimension ?? '';
  grid = new Map();
  crumbs.forEach((_, i) => index(i));
  lastIdx = -1;
}
export function saveTrail() {
  if (!dirty) return;
  dirty = false;
  saveJson('trail.json', { dimension, crumbs });
}
export function trailSize() { return crumbs.length; }
export function clearTrail() { crumbs = []; grid = new Map(); lastIdx = -1; dirty = true; }
/** He died, teleported or changed world: the next crumb doesn't join on to the last one. */
export function breakTrail() { lastIdx = -1; }

function nearest(x, y, z, maxDist) {
  let best = -1;
  let bestD = maxDist;
  const r = Math.ceil(maxDist / 3);
  const cx = Math.floor(x / 3), cy = Math.floor(y / 3), cz = Math.floor(z / 3);
  for (let dx = -r; dx <= r; dx++) for (let dy = -r; dy <= r; dy++) for (let dz = -r; dz <= r; dz++) {
    const list = grid.get(`${cx + dx},${cy + dy},${cz + dz}`);
    if (!list) continue;
    for (const i of list) {
      const c = crumbs[i];
      const d = Math.hypot(c.x - x, (c.y - y) * 1.5, c.z - z); // height differences count for more
      if (d < bestD) { bestD = d; best = i; }
    }
  }
  return best;
}

function link(a, b) {
  if (a === b || a < 0 || b < 0) return;
  const A = crumbs[a], B = crumbs[b];
  if (!A.to.includes(b)) { A.to.push(b); dirty = true; }
  // The way back works too unless it was a drop (can't jump back up a ledge)
  const across = Math.hypot(A.x - B.x, A.z - B.z);
  if (A.y - B.y <= across + 0.5 && !B.to.includes(a)) { B.to.push(a); dirty = true; }
}

/** Call often with his position while he's standing on the ground. */
export function record(bot) {
  const e = bot.entity;
  if (!e || !e.onGround || bot.health <= 0) return;
  const dim = bot.game?.dimension ?? '';
  if (dim !== dimension) { dimension = dim; clearTrail(); }
  const p = e.position;
  const x = Math.floor(p.x), y = Math.floor(p.y + 0.01), z = Math.floor(p.z);
  if (lastIdx >= 0) {
    const L = crumbs[lastIdx];
    const d = Math.hypot(L.x - x, L.y - y, L.z - z);
    if (d < SPACING) return;
    if (d > 7) lastIdx = -1; // too far to have walked in one go (teleported or respawned)
  }
  let i = nearest(x, y, z, MERGE);
  if (i < 0) {
    if (crumbs.length >= MAX) { clearTrail(); note('trail got too long, starting it afresh'); }
    crumbs.push({ x, y, z, to: [] });
    i = crumbs.length - 1;
    index(i);
    dirty = true;
  }
  link(lastIdx, i);
  lastIdx = i;
}

/**
 * A route along the trail from near `from` to near `to`, as a list of Vec3 (or null).
 * `from` must be within 4 blocks of the trail, `to` within `slack`.
 */
export function trailRoute(from, to, slack = 4) {
  const a = nearest(from.x, from.y, from.z, 4);
  const b = nearest(to.x, to.y, to.z, slack);
  if (a < 0 || b < 0) return null;
  if (a === b) return [new Vec3(crumbs[b].x, crumbs[b].y, crumbs[b].z)];
  // shortest path by number of crumbs
  const prev = new Map([[a, -1]]);
  let frontier = [a];
  while (frontier.length && !prev.has(b)) {
    const next = [];
    for (const i of frontier) {
      for (const j of crumbs[i].to) {
        if (prev.has(j) || !crumbs[j]) continue;
        prev.set(j, i);
        next.push(j);
      }
    }
    frontier = next;
  }
  if (!prev.has(b)) return null;
  const out = [];
  for (let i = b; i !== -1; i = prev.get(i)) out.push(new Vec3(crumbs[i].x, crumbs[i].y, crumbs[i].z));
  return out.reverse();
}

/** A step on the trail turned out not to be walkable any more: forget that link. */
export function unlink(p, q) {
  const a = nearest(p.x, p.y, p.z, 0.9), b = nearest(q.x, q.y, q.z, 0.9);
  if (a < 0 || b < 0) return;
  crumbs[a].to = crumbs[a].to.filter(i => i !== b);
  crumbs[b].to = crumbs[b].to.filter(i => i !== a);
  dirty = true;
}
