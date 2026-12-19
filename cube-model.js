// CubeSharp cube model: a 54-sticker 3x3 cube with every move a camera or smart cube can report
// (face turns, slices, wide turns and whole-cube rotations), a canvas 3D renderer with animated
// turns, and CFOP step detection for reconstructions. Shared by the camera timer and solve replay.

export const FACES = 'URFDLB';
// Western colour scheme in WCA scramble orientation: white top, green front.
export const COLOR_NAMES = ['white', 'red', 'green', 'yellow', 'orange', 'blue'];
export const COLOR_HEX = ['#f4f4ee', '#e0403a', '#3fb35a', '#f2dc3a', '#f2892f', '#3a72d8'];

const FACE_AXES = { // normal, right, up (as seen looking at the face)
  U: [[0, 1, 0], [1, 0, 0], [0, 0, -1]],
  R: [[1, 0, 0], [0, 0, -1], [0, 1, 0]],
  F: [[0, 0, 1], [1, 0, 0], [0, 1, 0]],
  D: [[0, -1, 0], [1, 0, 0], [0, 0, 1]],
  L: [[-1, 0, 0], [0, 0, 1], [0, 1, 0]],
  B: [[0, 0, -1], [-1, 0, 0], [0, 1, 0]],
};

export const SLOTS = []; // {face, r, c, pos, n}
const slotKey = (p, n) => p.join(',') + '|' + n.join(',');
const SLOT_INDEX = new Map();
for (const f of FACES) {
  const [n, u, v] = FACE_AXES[f];
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) {
    const pos = n.map((x, i) => x + u[i] * (c - 1) + v[i] * (1 - r));
    SLOT_INDEX.set(slotKey(pos, n), SLOTS.length);
    SLOTS.push({ face: f, r, c, pos, n });
  }
}
export function slotAt(pos, n) { return SLOT_INDEX.get(slotKey(pos, n)); }

export function solvedState() { const s = new Uint8Array(54); for (let i = 0; i < 54; i++) s[i] = (i / 9) | 0; return s; }

// Quarter rotation (+90 degrees, right-hand rule) of a vector about axis 0/1/2.
function rot90(v, axis, k) {
  let [x, y, z] = v;
  k = ((k % 4) + 4) % 4;
  for (let i = 0; i < k; i++) {
    if (axis === 0) [x, y, z] = [x, -z, y];
    else if (axis === 1) [x, y, z] = [z, y, -x];
    else [x, y, z] = [-y, x, z];
  }
  return [x, y, z];
}

// Base move definitions: axis, quarter direction for the plain move, and which layers turn.
const BASE = {
  R: [0, -1, [1]], L: [0, 1, [-1]], U: [1, -1, [1]], D: [1, 1, [-1]], F: [2, -1, [1]], B: [2, 1, [-1]],
  M: [0, 1, [0]], E: [1, 1, [0]], S: [2, -1, [0]],
  x: [0, -1, [-1, 0, 1]], y: [1, -1, [-1, 0, 1]], z: [2, -1, [-1, 0, 1]],
  r: [0, -1, [0, 1]], l: [0, 1, [-1, 0]], u: [1, -1, [0, 1]], d: [1, 1, [-1, 0]], f: [2, -1, [0, 1]], b: [2, 1, [-1, 0]],
};

export function normalizeMove(tok) {
  let m = String(tok || '').trim().replace(/’/g, "'");
  const mm = /^([URFDLBMESxyzurfdlb])(w?)(2|3)?('?)(2)?$/.exec(m);
  if (!mm) return null;
  let [, f, w, n1, prime, n2] = mm;
  if (w) { if (!'URFDLB'.includes(f)) return null; f = f.toLowerCase(); }
  if ('XYZ'.includes(f)) f = f.toLowerCase();
  let amt = (n1 === '2' || n2 === '2') ? 2 : n1 === '3' ? 3 : 1;
  if (prime) amt = 4 - amt;
  amt %= 4;
  if (!amt) return '';
  return f + (amt === 2 ? '2' : amt === 3 ? "'" : '');
}
export function parseMoves(alg) {
  return String(alg || '').replace(/\/\/.*$/gm, '').replace(/[()\[\],]/g, ' ').split(/\s+/).map(normalizeMove).filter(Boolean);
}
export function moveInfo(m) {
  const f = m[0], amt = m.endsWith('2') ? 2 : m.endsWith("'") ? 3 : 1;
  const [axis, dir, layers] = BASE[f];
  return { face: f, amt, axis, layers, quarters: dir * (amt === 3 ? -1 : amt), rotation: 'xyz'.includes(f), slice: 'MES'.includes(f) };
}
export function invertMove(m) { return m.endsWith('2') ? m : m.endsWith("'") ? m.slice(0, -1) : m + "'"; }
export function isTurn(m) { return !'xyz'.includes(m[0]); }

const PERMS = new Map(); // move -> src array: new[i] = old[src[i]]
export function permFor(m) {
  let p = PERMS.get(m);
  if (p) return p;
  const info = moveInfo(m);
  p = new Uint8Array(54);
  for (let i = 0; i < 54; i++) {
    const s = SLOTS[i];
    if (!info.layers.includes(s.pos[info.axis])) { p[i] = i; continue; }
    const j = slotAt(rot90(s.pos, info.axis, info.quarters), rot90(s.n, info.axis, info.quarters));
    p[j] = i;
  }
  PERMS.set(m, p);
  return p;
}
export function applyMove(state, m, out) {
  const p = permFor(m), o = out || new Uint8Array(54);
  for (let i = 0; i < 54; i++) o[i] = state[p[i]];
  return o;
}
export function applyMoves(state, moves) {
  let s = Uint8Array.from(state);
  for (const m of moves) s = applyMove(s, m);
  return s;
}
export function stateFromAlg(alg) { return applyMoves(solvedState(), parseMoves(alg)); }

// The 24 whole-cube orientations, as move sequences and permutations.
export const ROTATIONS = (() => {
  const seqs = [];
  const tops = [[], ['x'], ['x2'], ["x'"], ['z'], ["z'"]];
  for (const t of tops) for (const y of [[], ['y'], ['y2'], ["y'"]]) seqs.push([...t, ...y]);
  return seqs.map(seq => {
    let p = Uint8Array.from({ length: 54 }, (_, i) => i);
    for (const m of seq) p = applyMove(p, m);
    return { seq, perm: p };
  });
})();
export function rotate(state, perm) { const o = new Uint8Array(54); for (let i = 0; i < 54; i++) o[i] = state[perm[i]]; return o; }

export function isSolved(s) {
  for (let f = 0; f < 6; f++) { const c = s[f * 9 + 4]; for (let k = 0; k < 9; k++) if (s[f * 9 + k] !== c) return false; }
  return true;
}
// Same arrangement of pieces relative to the centres, whatever way the cube is held.
export function sameUpToRotation(a, b) {
  outer: for (const { perm } of ROTATIONS) {
    for (let i = 0; i < 54; i++) if (a[perm[i]] !== b[i]) continue outer;
    return true;
  }
  return false;
}
// Recolour a state so each face is named by its centre (removes rotations and slice offsets).
export function centreRelative(s) {
  const map = new Uint8Array(6);
  for (let f = 0; f < 6; f++) map[s[f * 9 + 4]] = f;
  return s.map(c => map[c]);
}

// ===== CFOP step detection =====
const FACE_SLOTS = f => Array.from({ length: 9 }, (_, k) => f * 9 + k);
function neighbourOf(slot) { // the other sticker(s) on the same piece
  const { pos } = SLOTS[slot];
  const out = [];
  for (let i = 0; i < 54; i++) if (i !== slot && SLOTS[i].pos.join() === pos.join()) out.push(i);
  return out;
}
const NEIGHBOURS = Array.from({ length: 54 }, (_, i) => neighbourOf(i));
const pieceSolved = (s, slot) => [slot, ...NEIGHBOURS[slot]].every(i => s[i] === s[Math.floor(i / 9) * 9 + 4]);
function crossSolved(s, f) { return [1, 3, 5, 7].every(k => pieceSolved(s, f * 9 + k)); }
function layerSlots(f, depth) { // all stickers whose piece lies within `depth` layers of face f
  const n = FACE_AXES[FACES[f]][0];
  const ax = n.findIndex(x => x !== 0), sign = n[ax];
  return SLOTS.map((s, i) => i).filter(i => SLOTS[i].pos[ax] * sign >= 2 - depth);
}
const F2L_SLOTS = [0, 1, 2, 3, 4, 5].map(f => layerSlots(f, 2));
function f2lSolved(s, f) { return F2L_SLOTS[f].every(i => s[i] === s[Math.floor(i / 9) * 9 + 4]); }
const OPP = [3, 4, 5, 0, 1, 2];
function llOriented(s, f) { const o = OPP[f], c = s[o * 9 + 4]; return FACE_SLOTS(o).every(i => s[i] === c); }

/**
 * Split a solve into Cross / F2L / OLL / PLL.
 * moves: [{m, t}] (t in ms from the start). Returns null when the solve isn't recognisably CFOP.
 */
export function cfopSplits(scramble, moves) {
  const states = [stateFromAlg(scramble)];
  for (const { m } of moves) states.push(applyMove(states.at(-1), m));
  const end = states.length - 1;
  if (!isSolved(states[end])) return null;
  // Work by colour, not by position: rotations (y, x2…) move the centres around.
  const faceOf = (st, col) => { for (let f = 0; f < 6; f++) if (st[f * 9 + 4] === col) return f; return 0; };
  const cross = (st, col) => crossSolved(st, faceOf(st, col));
  const f2l = (st, col) => f2lSolved(st, faceOf(st, col));
  const oriented = (st, col) => llOriented(st, faceOf(st, col));
  let best = null;
  for (let col = 0; col < 6; col++) {
    // F2L done: last time F2L on face f became solved and stayed solved to the end.
    // First moment each step is done (algorithms break F2L briefly, so look forwards, not back).
    let crossAt = 0;
    while (crossAt < end && !cross(states[crossAt], col)) crossAt++;
    let f2lAt = crossAt;
    while (f2lAt < end && !f2l(states[f2lAt], col)) f2lAt++;
    let ollAt = f2lAt;
    while (ollAt < end && !(oriented(states[ollAt], col) && f2l(states[ollAt], col))) ollAt++;
    const cand = { col, cross: crossAt, f2l: f2lAt, oll: ollAt, pll: end };
    if (!best || cand.f2l < best.f2l || (cand.f2l === best.f2l && cand.cross < best.cross)) best = cand;
  }
  if (!best) return null;
  const tAt = i => i <= 0 ? 0 : moves[i - 1].t;
  const marks = [best.cross, best.f2l, best.oll, best.pll];
  const steps = [];
  let prev = 0;
  ['Cross', 'F2L', 'OLL', 'PLL'].forEach((name, k) => {
    const idx = Math.max(prev, marks[k]);
    const slice = moves.slice(prev, idx);
    const turns = slice.filter(x => isTurn(x.m)).length;
    const start = prev === 0 ? 0 : tAt(prev), stop = tAt(idx);
    steps.push({ name, from: prev, to: idx, moves: turns, time: Math.max(0, stop - start), alg: slice.map(x => x.m).join(' ') });
    prev = idx;
  });
  return { crossColor: COLOR_NAMES[best.col], steps };
}

// ===== reconstruction storage: "R@0 U@182 R'@340" =====
export function encodeRecon(moves) { return moves.map(x => `${x.m}@${Math.max(0, Math.round(x.t))}`).join(' '); }
export function decodeRecon(str) {
  return String(str || '').split(/\s+/).map(tok => {
    const [m0, t] = tok.split('@');
    const m = normalizeMove(m0);
    return m ? { m, t: Number(t) || 0 } : null;
  }).filter(Boolean);
}

// ===== canvas 3D renderer =====
const CUBIES = [];
for (let x = -1; x <= 1; x++) for (let y = -1; y <= 1; y++) for (let z = -1; z <= 1; z++) if (x || y || z) CUBIES.push([x, y, z]);
const DIRS = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];

function rotAxisAngle(v, axis, a) {
  const c = Math.cos(a), s = Math.sin(a);
  const [x, y, z] = v;
  if (axis === 0) return [x, y * c - z * s, y * s + z * c];
  if (axis === 1) return [x * c + z * s, y, -x * s + z * c];
  return [x * c - y * s, x * s + y * c, z];
}

export class CubeRenderer {
  constructor(canvas, opts = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.yaw = opts.yaw ?? -0.62;
    this.pitch = opts.pitch ?? 0.5;
    this.colors = opts.colors || COLOR_HEX;
    this.body = opts.body || '#141614';
    this.persp = opts.perspective ?? 0.12;
  }
  project(v) { // world point -> canvas pixels (CSS px)
    const w = this.canvas.clientWidth || this.canvas.width, h = this.canvas.clientHeight || this.canvas.height;
    const scale = Math.min(w, h) / 5.6, p = this.view(v), k = 1 / (1 - this.persp * p[2] / 3);
    return [w / 2 + p[0] * scale * k, h / 2 - p[1] * scale * k];
  }
  view(v) { // world -> camera, then project
    let p = rotAxisAngle(v, 1, this.yaw);
    p = rotAxisAngle(p, 0, this.pitch);
    return p;
  }
  render(state, anim) {
    const { canvas, ctx } = this;
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth || canvas.width, h = canvas.clientHeight || canvas.height;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) { canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr); }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const scale = Math.min(w, h) / 5.6, cx = w / 2, cy = h / 2;
    let ai = null, angle = 0;
    if (anim && anim.move) { ai = moveInfo(anim.move); angle = ai.quarters * (Math.PI / 2) * anim.progress; }
    const quads = [];
    for (const cb of CUBIES) {
      const turning = ai && ai.layers.includes(cb[ai.axis]);
      for (const d of DIRS) {
        const sIdx = SLOT_INDEX.get(slotKey(cb, d));
        const isOuter = sIdx !== undefined;
        if (!isOuter && !ai) continue; // inner faces only show mid-turn
        let n = d;
        const t1 = d[0] ? [0, 1, 0] : [1, 0, 0];
        const t2 = [d[1] * t1[2] - d[2] * t1[1], d[2] * t1[0] - d[0] * t1[2], d[0] * t1[1] - d[1] * t1[0]];
        const centre = cb.map((x, i) => x + d[i] * 0.5);
        const corners = (k) => [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([a, b]) => centre.map((x, i) => x + (t1[i] * a + t2[i] * b) * k));
        let pts = corners(0.5), inner = isOuter ? corners(0.43) : null, c3 = centre;
        if (turning) {
          const rt = v => rotAxisAngle(v, ai.axis, angle);
          pts = pts.map(rt); if (inner) inner = inner.map(rt); n = rt(n); c3 = rt(c3);
        }
        const vn = this.view(n);
        if (vn[2] <= 0.001) continue;
        const vc = this.view(c3);
        quads.push({ depth: vc[2], pts: pts.map(p => this.view(p)), inner: inner && inner.map(p => this.view(p)), color: isOuter ? this.colors[state[sIdx]] : null, shade: 0.72 + 0.28 * vn[2] });
      }
    }
    quads.sort((a, b) => a.depth - b.depth);
    const proj = p => { const k = 1 / (1 - this.persp * p[2] / 3); return [cx + p[0] * scale * k, cy - p[1] * scale * k]; };
    for (const q of quads) {
      ctx.beginPath();
      q.pts.map(proj).forEach(([x, y], i) => i ? ctx.lineTo(x, y) : ctx.moveTo(x, y));
      ctx.closePath();
      ctx.fillStyle = this.body; ctx.fill();
      ctx.strokeStyle = this.body; ctx.lineWidth = 1; ctx.stroke();
      if (q.inner) {
        ctx.beginPath();
        q.inner.map(proj).forEach(([x, y], i) => i ? ctx.lineTo(x, y) : ctx.moveTo(x, y));
        ctx.closePath();
        ctx.fillStyle = shadeHex(q.color, q.shade); ctx.fill();
      }
    }
  }
}
function shadeHex(hex, k) {
  const n = parseInt(hex.slice(1), 16);
  const r = Math.min(255, ((n >> 16) & 255) * k), g = Math.min(255, ((n >> 8) & 255) * k), b = Math.min(255, (n & 255) * k);
  return `rgb(${r | 0},${g | 0},${b | 0})`;
}

/** Real-time playback of a reconstruction on a CubeRenderer. */
export class ReconPlayer {
  constructor(renderer, scramble, moves, onTick) {
    this.r = renderer; this.moves = moves; this.onTick = onTick || (() => {});
    this.states = [stateFromAlg(scramble)];
    for (const { m } of moves) this.states.push(applyMove(this.states.at(-1), m));
    this.duration = moves.length ? moves.at(-1).t + 250 : 0;
    this.t = 0; this.speed = 1; this.playing = false; this.raf = 0;
  }
  indexAt(t) { let k = 0; while (k < this.moves.length && this.moves[k].t <= t) k++; return k; }
  draw() {
    const t = this.t, k = this.indexAt(t);
    let anim = null, base = this.states[k];
    if (k > 0) {
      const mv = this.moves[k - 1], next = this.moves[k];
      const d = Math.min(140, Math.max(40, ((next ? next.t : mv.t + 300) - mv.t) * 0.85));
      if (t - mv.t < d) { anim = { move: mv.m, progress: (t - mv.t) / d }; base = this.states[k - 1]; }
    }
    this.r.render(base, anim);
    this.onTick(t, k);
  }
  seek(t) { this.t = Math.max(0, Math.min(this.duration, t)); this.draw(); }
  seekMove(k) { this.seek(k <= 0 ? 0 : this.moves[Math.min(k, this.moves.length) - 1].t + 200); }
  play() {
    if (this.playing) return;
    if (this.t >= this.duration) this.t = 0;
    this.playing = true;
    let last = performance.now();
    const step = now => {
      if (!this.playing) return;
      this.t = Math.min(this.duration, this.t + (now - last) * this.speed); last = now;
      this.draw();
      if (this.t >= this.duration) { this.playing = false; this.onTick(this.t, this.moves.length, true); return; }
      this.raf = requestAnimationFrame(step);
    };
    this.raf = requestAnimationFrame(step);
  }
  pause() { this.playing = false; cancelAnimationFrame(this.raf); this.draw(); }
}
