// CubeSharp move tracker: turns a stream of camera sticker readings into cube moves.
// The camera sees two faces (18 stickers). Hands and mid-turn blur make some stickers unreadable,
// so each reading may have unknowns (-1). Whenever the reading settles on something new, the tracker
// searches for the shortest sequence of up to 3 moves (turns, slices, rotations) that explains it,
// keeping a few competing guesses so one bad reading can be corrected by the next ones.
import { applyMove, permFor, solvedState, ROTATIONS, rotate, SLOTS, slotAt, isTurn } from './cube-model.js';

const AXIS_LAYERS = [ // per axis: moves ordered by layer, used for canonical ordering of commuting moves
  ['L', 'M', 'R', 'x'],
  ['D', 'E', 'U', 'y'],
  ['B', 'S', 'F', 'z'],
];
const MOVES = [];
AXIS_LAYERS.forEach((list, axis) => list.forEach((f, layer) => {
  for (const suf of ['', '2', "'"]) {
    const m = f + suf;
    const rotation = f === 'x' || f === 'y' || f === 'z';
    const slice = 'MES'.includes(f);
    MOVES.push({ m, axis, layer, cost: rotation ? 0.6 : slice ? 1.25 : 1, perm: permFor(m) });
  }
}));
const canFollow = (a, b) => !a || a.axis !== b.axis || b.layer > a.layer;

// Which cube stickers the camera sees. view 'facing': camera in front of the solver, looking back
// at them (it sees the top and the solver's back face). 'behind': over the solver's shoulder
// (top and front). Image order: top face rows far->near, then front face rows top->bottom; columns
// left->right as the camera sees them.
export function visibleSlots(view) {
  const camFaces = [
    { n: [0, 1, 0], u: [1, 0, 0], v: [0, 0, -1] }, // top
    { n: [0, 0, 1], u: [1, 0, 0], v: [0, 1, 0] }, // facing the camera
  ];
  const toSolver = view === 'facing' ? p => [-p[0], p[1], -p[2]] : p => p;
  const out = [];
  for (const { n, u, v } of camFaces) for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) {
    const pos = n.map((x, i) => x + u[i] * (c - 1) + v[i] * (1 - r));
    out.push(slotAt(toSolver(pos), toSolver(n)));
  }
  return out;
}

export class MoveTracker {
  constructor(view = 'facing', opts = {}) {
    this.vis = visibleSlots(view);
    this.maxDepth = opts.maxDepth ?? 3;
    this.beam = opts.beam ?? 4;
    this.hyps = [];
    this.lost = 0;
  }
  get synced() { return this.hyps.length > 0; }
  get best() { return this.hyps[0] || null; }
  predicted(state) { return this.vis.map(i => state[i]); }

  // Start from a solved cube held in whatever orientation the reading shows. Returns true on success.
  syncSolved(obs, minKnown = 14) {
    const known = obs.filter(x => x >= 0).length;
    if (known < minKnown) return false;
    const s0 = solvedState();
    for (const { perm } of ROTATIONS) {
      const s = rotate(s0, perm);
      if (this.vis.every((slot, k) => obs[k] < 0 || obs[k] === s[slot])) {
        this.hyps = [{ state: s, moves: [], cost: 0 }];
        this.lost = 0;
        return true;
      }
    }
    return false;
  }
  // Add a competing guess (e.g. a scramble move the camera couldn't see) behind the best one.
  addGuess(state, moves, cost = 1) {
    const key = state.join('');
    if (this.hyps.some(h => h.state.join('') === key)) return;
    this.hyps.splice(1, 0, { state, moves, cost });
    this.hyps.length = Math.min(this.hyps.length, this.beam);
  }
  promote(i) { if (i > 0) { const [h] = this.hyps.splice(i, 1); this.hyps.unshift({ ...h, cost: 0 }); } }
  syncState(state) { this.hyps = [{ state: Uint8Array.from(state), moves: [], cost: 0 }]; this.lost = 0; }
  reset() { this.hyps = []; this.lost = 0; }

  // Collect move sequences (up to `depth`) from guess h whose result matches the reading.
  search(h, obs, depth, tol, cands) {
    const vis = this.vis, V = vis.length, MIS = 2.5;
    const m0 = this.mismatch(h.state, obs);
    if (m0 <= tol) cands.push({ h, seq: [], cost: h.cost + m0 * MIS, mis: m0 });
    const rec = (state, seq, cost, prev, left) => {
      for (const a of MOVES) {
        if (!canFollow(prev, a)) continue;
        const c = cost + a.cost;
        if (left === 1) { // last move: score the visible stickers only
          const pa = a.perm;
          let bad = 0;
          for (let k = 0; k < V && bad <= tol; k++) if (obs[k] >= 0 && state[pa[vis[k]]] !== obs[k]) bad++;
          if (bad <= tol) cands.push({ h, seq: [...seq, a], cost: h.cost + c + bad * MIS, mis: bad });
        } else {
          const next = applyMove(state, a.m);
          const bad = this.mismatch(next, obs);
          if (bad <= tol) cands.push({ h, seq: [...seq, a], cost: h.cost + c + bad * MIS, mis: bad });
          rec(next, [...seq, a], c, a, left - 1);
        }
      }
    };
    if (depth >= 1) rec(h.state, [], 0, null, depth);
  }

  mismatch(state, obs) {
    let bad = 0;
    for (let k = 0; k < obs.length; k++) if (obs[k] >= 0 && state[this.vis[k]] !== obs[k]) bad++;
    return bad;
  }

  /**
   * Feed a settled reading. Returns {moves: [...new moves for the best guess], changed, lost}.
   * `t0`/`t1`: when the cube left the previous settled reading and when this one settled; new moves
   * get times spread across that window.
   */
  observe(obs, t0 = 0, t1 = t0) {
    if (!this.synced) return { moves: [], changed: false, lost: true };
    const known = obs.filter(x => x >= 0).length;
    if (known < 8) return { moves: [], changed: false, lost: false };
    const tol = known >= 15 ? 2 : known >= 10 ? 1 : 0;
    const prevBest = this.hyps[0];
    if (this.mismatch(prevBest.state, obs) === 0) return { moves: [], changed: false, lost: false };
    let cands = [];
    for (const h of this.hyps) this.search(h, obs, this.maxDepth, tol, cands);
    if (!cands.length && this.lost === 1) {
      // Still unexplained: maybe a fast burst of turns. Look one move deeper from the best guesses.
      for (const h of this.hyps.slice(0, 2)) this.search(h, obs, this.maxDepth + 1, tol, cands);
    }
    if (!cands.length) {
      this.lost++;
      return { moves: [], changed: false, lost: this.lost >= 3 };
    }
    this.lost = 0;
    cands.sort((x, y) => x.cost - y.cost);
    const seen = new Set(), next = [];
    const bestCost = cands[0].cost;
    for (const c of cands) {
      if (c.cost > bestCost + 5) break;
      let s = c.h.state;
      for (const mv of c.seq) s = applyMove(s, mv.m);
      const key = s.join('');
      if (seen.has(key)) continue;
      seen.add(key);
      const n = c.seq.length;
      const moves = c.h.moves.concat(c.seq.map((mv, i) => ({ m: mv.m, t: n === 1 ? t0 + (t1 - t0) * 0.5 : t0 + (t1 - t0) * (i + 0.5) / n })));
      next.push({ state: s, moves: mergeMoves(moves, c.h.moves.length), cost: c.cost - bestCost, mis: c.mis });
      if (next.length >= this.beam) break;
    }
    this.hyps = next;
    const best = next[0];
    // New moves relative to the previous best guess (the history may have been revised).
    let common = 0;
    const a = prevBest.moves, b = best.moves;
    while (common < a.length && common < b.length && a[common].m === b[common].m) common++;
    return { moves: b.slice(common), revised: common < a.length, changed: true, lost: false, mis: best.mis };
  }
}

// Merge a newly added move into the previous one when they turn the same layer (R then R -> R2).
function mergeMoves(list, from) {
  const out = list.slice(0, Math.max(0, from - 1));
  for (let i = Math.max(0, from - 1); i < list.length; i++) {
    const mv = list[i], last = out.at(-1);
    if (last && last.m[0] === mv.m[0] && i >= from) {
      const amt = (q(last.m) + q(mv.m)) % 4;
      if (!amt) { out.pop(); continue; }
      out[out.length - 1] = { m: last.m[0] + (amt === 2 ? '2' : amt === 3 ? "'" : ''), t: last.t };
      continue;
    }
    out.push(mv);
  }
  return out;
}
const q = m => m.endsWith('2') ? 2 : m.endsWith("'") ? 3 : 1;

export { isTurn, SLOTS };
