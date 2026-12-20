// CubeSharp camera timer: follows a normal cube through the device camera, like a smart cube.
// Everything runs in the browser; no video leaves the device.
//
// How it works
//  1. The camera looks at the cube from the front and a little above, so it sees two faces.
//     The user drags a guide onto the cube once; CubeSharp reads the 18 stickers inside it.
//  2. A one-time colour calibration learns what each sticker colour looks like in their light.
//  3. Starting from a solved cube, cube-tracker.js turns sticker readings into moves.
//  4. The timer arms when the cube matches the scramble, starts on the first turn and stops when
//     the cube is solved. Each solve keeps its moves with timings for replay.
import { COLOR_HEX, COLOR_NAMES, CubeRenderer, ROTATIONS, encodeRecon, isSolved, isTurn, parseMoves, applyMove, solvedState, rotate, sameUpToRotation, stateFromAlg } from './cube-model.js';
import { MoveTracker } from './cube-tracker.js';

const STORE = 'cubesharp-camera';
const DEBUG = typeof localStorage !== 'undefined' && !!localStorage.getItem('cubesharp-debug');
const debugLog = [];
const DEFAULT_GUIDE = [[0.37, 0.2], [0.63, 0.2], [0.33, 0.43], [0.67, 0.43], [0.34, 0.8], [0.66, 0.8]];
const DEFAULT_LAB = [[90, 0, 3], [46, 56, 36], [60, -48, 32], [86, -6, 72], [64, 38, 62], [42, 8, -46]];
// Typical skin tones (light to dark) so fingers over the cube read as "can't see" instead of a colour.
const SKIN = [[74, 14, 20], [62, 17, 24], [48, 16, 22], [34, 12, 16]];
const CAL_ORDER = [0, 3, 2, 5, 1, 4]; // white, yellow, green, blue, red, orange
const WORK_W = 256;
const SETTLE = 1, SETTLE_MS = 60; // a reading counts once it holds for 2+ frames and 60 ms

let api = null, cfg = load(), ui = null, video = null, stream = null, running = false;
let mode = 'off'; // off | align | colors | sync | track
let work = null, wctx = null;
let tracker = null, centroids = null;
let reading = null; // last processed {obs, labs, pts}
let stable = { prev: null, count: 0, since: 0 }, lastMatchT = 0;
let ctl = { phase: 'scramble', startIdx: 0, startT: 0, lostSince: 0 };
let cal = { idx: 0, hold: 0, last: null };
let reg = { dx: 0, dy: 0, frame: 0 };
let liveRenderer = null;
let prefixCache = { scramble: null, states: [] };

function load() {
  try { const c = JSON.parse(localStorage.getItem(STORE) || 'null'); if (c && Array.isArray(c.guide) && c.guide.length === 6) return c; } catch {}
  return { view: 'facing', guide: DEFAULT_GUIDE.map(p => [...p]), centroids: null, deviceId: '', mirror: true };
}
function save() { try { localStorage.setItem(STORE, JSON.stringify(cfg)); } catch {} }

export function cameraActive() { return running; }

export async function openCamera(bridge) {
  api = bridge;
  buildUI();
  if (running) { showStep(mode === 'track' ? 'menu' : mode); return; }
  showStep('start');
}

export function stopCamera() {
  running = false; mode = 'off';
  try { stream?.getTracks().forEach(t => t.stop()); } catch {}
  stream = null;
  if (video) video.srcObject = null;
  ui?.dock.classList.remove('show');
  ui?.back.classList.remove('show');
  tracker = null;
  api?.onCameraChange?.(false);
}

// ===================== UI =====================
function el(tag, attrs = {}, kids = []) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') e.className = v; else if (k === 'text') e.textContent = v; else if (k.startsWith('on')) e.addEventListener(k.slice(2), v); else e.setAttribute(k, v);
  }
  for (const k of [].concat(kids)) if (k) e.append(k);
  return e;
}

function buildUI() {
  if (ui) return;
  const style = el('style', { text: CSS });
  document.head.append(style);
  video = el('video', { playsinline: '', muted: '', autoplay: '' });
  video.muted = true;
  work = document.createElement('canvas');
  wctx = work.getContext('2d', { willReadFrequently: true });

  const stage = el('canvas', { class: 'cam-stage', 'aria-label': 'Camera view with the sticker guide' });
  const title = el('h2', { id: 'camTitle', text: 'Camera timer' }, [el('span', { class: 'beta-tag', text: 'Beta' })]);
  const body = el('div', { class: 'cam-body' });
  const close = el('button', { class: 'modal-close', 'aria-label': 'Close', text: '×', onclick: () => closeModal() });
  const modal = el('div', { class: 'modal cam-modal' }, [close, title, body]);
  const back = el('div', { class: 'modal-back', id: 'camBack', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'camTitle' }, [modal]);
  back.addEventListener('click', e => { if (e.target === back) closeModal(); });
  document.body.append(back);

  const mini = el('canvas', { class: 'cam-mini', 'aria-hidden': 'true' });
  const cube = el('canvas', { class: 'cam-cube', 'aria-label': 'Virtual cube following your turns' });
  const status = el('div', { class: 'cam-status', role: 'status', 'aria-live': 'polite' });
  const helper = el('div', { class: 'cam-helper' });
  const dock = el('div', { class: 'cam-dock', id: 'camDock' }, [
    el('div', { class: 'cam-dock-views' }, [mini, cube]),
    status, helper,
    el('div', { class: 'cam-dock-actions' }, [
      el('button', { class: 'mini', text: 'Resync', title: 'Hold the cube solved to start following it again', onclick: () => { openModal(); showStep('sync'); } }),
      el('button', { class: 'mini', text: 'Adjust', onclick: () => { openModal(); showStep('menu'); } }),
      el('button', { class: 'mini', text: 'Hide', onclick: () => dock.classList.toggle('collapsed') }),
      el('button', { class: 'mini cam-stop', text: 'Stop', onclick: () => { stopCamera(); api.toast('Camera timer off'); } }),
    ]),
  ]);
  document.body.append(dock);
  liveRenderer = new CubeRenderer(cube, { yaw: -0.62, pitch: 0.5 });
  setupDockDrag(dock);
  // On phones the dock sits inside the timer card, between the scramble and the clock.
  const mq = window.matchMedia('(max-width:720px)');
  const home = () => {
    const anchor = document.querySelector('#page-timer .scramble-wrap');
    if (mq.matches && anchor) { anchor.after(dock); dock.classList.add('inline'); }
    else if (dock.parentElement !== document.body) { document.body.append(dock); dock.classList.remove('inline'); }
  };
  mq.addEventListener?.('change', home); home();
  ui = { back, body, stage, dock, mini, cube, status, helper };
  setupDrag(stage);
}

function openModal() { ui.back.classList.add('show'); }
function closeModal() {
  ui.back.classList.remove('show');
  if (!running) return;
  if (mode !== 'track') {
    // Leaving setup without syncing: keep the camera on and wait for a solved cube.
    if (mode === 'align') save();
    setMode(tracker?.synced ? 'track' : 'sync');
  }
  ui.dock.classList.add('show');
}

function setMode(m) {
  mode = m;
  stable = { prev: null, count: 0, since: 0 };
  if (m === 'colors') cal = { idx: 0, hold: 0, last: null, got: [] };
}

function btn(text, cls, fn) { return el('button', { class: cls, text, onclick: fn }); }

function showStep(step) {
  const b = ui.body;
  b.textContent = '';
  openModal();
  if (step === 'start') {
    const viewSel = el('select', { class: 'select-small', id: 'camView' }, [
      el('option', { value: 'facing', text: 'In front of me, facing me (phone screen or webcam)' }),
      el('option', { value: 'behind', text: 'Behind me, over my shoulder' }),
    ]);
    viewSel.value = cfg.view;
    const camSel = el('select', { class: 'select-small', id: 'camDevice' }, [el('option', { value: '', text: 'Default camera' })]);
    navigator.mediaDevices?.enumerateDevices?.().then(list => {
      list.filter(d => d.kind === 'videoinput').forEach((d, i) => camSel.append(el('option', { value: d.deviceId, text: d.label || `Camera ${i + 1}` })));
      camSel.value = cfg.deviceId || '';
    }).catch(() => {});
    b.append(
      el('p', { class: 'smart-copy', text: 'No smart cube? Point a camera at your normal cube and CubeSharp follows your turns: the timer starts on your first move, stops when the cube is solved, and every solve can be replayed move by move.' }),
      el('ol', { class: 'cam-tips' }, [
        el('li', { text: 'Stand the phone or laptop so the camera sees the top and one side of the cube while you solve.' }),
        el('li', { text: 'Use even, bright light and keep the cube in roughly the same spot.' }),
        el('li', { text: 'Video stays on your device. Nothing is uploaded.' }),
      ]),
      el('label', { for: 'camView', text: 'Where is the camera?' }), viewSel,
      el('label', { for: 'camDevice', text: 'Camera' }), camSel,
      !navigator.mediaDevices?.getUserMedia ? el('div', { class: 'smart-warning', text: 'This browser can’t use the camera here. Open CubeSharp in Chrome, Edge, Safari or Firefox over https.' }) : null,
      el('div', { class: 'modal-actions' }, [
        btn('Cancel', 'secondary', () => closeModal()),
        btn('Start camera', 'primary', async () => {
          cfg.view = viewSel.value; cfg.deviceId = camSel.value; cfg.mirror = cfg.view === 'facing'; save();
          const ok = await startStream();
          if (ok) showStep('align');
        }),
      ]),
    );
    return;
  }
  if (step === 'menu') {
    b.append(
      el('p', { class: 'smart-copy', text: 'The camera is following your cube.' }),
      el('div', { class: 'cam-menu' }, [
        btn('Move the sticker guide', 'export-option', () => showStep('align')),
        btn('Calibrate colors again', 'export-option', () => showStep('colors')),
        btn('Resync with a solved cube', 'export-option', () => showStep('sync')),
        btn('Switch camera or position', 'export-option', () => { stopCamera(); openCamera(api); }),
      ]),
      el('div', { class: 'modal-actions' }, [btn('Done', 'primary', () => closeModal())]),
    );
    return;
  }
  b.append(ui.stage);
  const prompt = el('p', { class: 'cam-prompt', id: 'camPrompt' });
  b.append(prompt);
  if (step === 'align') {
    setMode('align');
    prompt.textContent = 'Hold the cube where it will be while you solve. Drag the six white dots onto the cube’s corners so every dot sits on a sticker.';
    b.append(el('div', { class: 'modal-actions' }, [
      btn('Reset guide', 'secondary', () => { cfg.guide = DEFAULT_GUIDE.map(p => [...p]); reg.dx = reg.dy = 0; save(); }),
      btn('Next', 'primary', () => { save(); showStep(cfg.centroids ? 'sync' : 'colors'); }),
    ]));
    if (cfg.centroids) b.lastChild.prepend(btn('Calibrate colors', 'secondary', () => { save(); showStep('colors'); }));
  } else if (step === 'colors') {
    setMode('colors');
    const chips = el('div', { class: 'cam-chips', id: 'camChips' }, CAL_ORDER.map(c => el('span', { class: 'cam-chip', 'data-c': c, style: `--c:${COLOR_HEX[c]}`, text: COLOR_NAMES[c] })));
    b.append(chips, el('div', { class: 'modal-actions' }, [
      btn('Use default colors', 'secondary', () => { cfg.centroids = null; save(); showStep('sync'); }),
    ]));
    updateCalPrompt();
  } else if (step === 'sync') {
    setMode('sync');
    prompt.textContent = cfg.view === 'facing'
      ? 'Hold your solved cube in the guide with white on top and green facing you. CubeSharp starts following it as soon as it sees it.'
      : 'Hold your solved cube in the guide with white on top and green facing you (and the camera). CubeSharp starts following it as soon as it sees it.';
    b.append(el('div', { class: 'modal-actions' }, [
      btn('Back', 'secondary', () => showStep('align')),
    ]));
  }
}

function updateCalPrompt() {
  const p = document.getElementById('camPrompt');
  if (!p) return;
  if (cal.idx >= CAL_ORDER.length) { p.textContent = 'Colors saved.'; return; }
  const c = CAL_ORDER[cal.idx];
  p.textContent = `Turn the ${COLOR_NAMES[c]} side toward the camera so it fills the lower box, and hold still.`;
  document.querySelectorAll('#camChips .cam-chip').forEach(ch => {
    const k = CAL_ORDER.indexOf(Number(ch.dataset.c));
    ch.classList.toggle('done', k < cal.idx); ch.classList.toggle('now', k === cal.idx);
  });
}

async function startStream() {
  try {
    const video0 = cfg.deviceId ? { deviceId: { exact: cfg.deviceId } } : { facingMode: cfg.view === 'facing' ? 'user' : 'environment' };
    stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { ...video0, width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 30 } } });
  } catch (e) {
    console.warn('Camera failed', e);
    api.toast(e?.name === 'NotAllowedError' ? 'Camera permission was blocked. Allow it in your browser’s site settings.' : 'Couldn’t start the camera.');
    return false;
  }
  video.srcObject = stream;
  try { await video.play(); } catch {}
  running = true;
  centroids = buildCentroids();
  loop();
  api.onCameraChange?.(true);
  return true;
}

// ===================== frame loop =====================
function loop() {
  if (!running) return;
  const next = () => (video.requestVideoFrameCallback ? video.requestVideoFrameCallback(loop) : setTimeout(loop, 33));
  try { processFrame(performance.now()); } catch (e) { console.warn('Camera frame failed', e); }
  next();
}

function guidePoints(dx = reg.dx, dy = reg.dy) {
  const g = cfg.guide.map(([x, y]) => [x + dx, y + dy]);
  const [A, B, C, D, E, F] = g;
  const pts = [];
  const quad = (TL, TR, BL, BR) => {
    for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) {
      const s = (c + 0.5) / 3, t = (r + 0.5) / 3;
      const top = [TL[0] + (TR[0] - TL[0]) * s, TL[1] + (TR[1] - TL[1]) * s];
      const bot = [BL[0] + (BR[0] - BL[0]) * s, BL[1] + (BR[1] - BL[1]) * s];
      const p = [top[0] + (bot[0] - top[0]) * t, top[1] + (bot[1] - top[1]) * t];
      // local size of one sticker along the rows (u) and columns (v)
      p.u = [((TR[0] - TL[0]) * (1 - t) + (BR[0] - BL[0]) * t) / 3, ((TR[1] - TL[1]) * (1 - t) + (BR[1] - BL[1]) * t) / 3];
      p.v = [((BL[0] - TL[0]) * (1 - s) + (BR[0] - TR[0]) * s) / 3, ((BL[1] - TL[1]) * (1 - s) + (BR[1] - TR[1]) * s) / 3];
      pts.push(p);
    }
  };
  quad(A, B, C, D);
  quad(C, D, E, F);
  return pts;
}

function processFrame(now) {
  const vw = video.videoWidth, vh = video.videoHeight;
  if (!vw || !vh) return;
  const W = WORK_W, H = Math.round(WORK_W * vh / vw);
  if (work.width !== W || work.height !== H) { work.width = W; work.height = H; }
  wctx.drawImage(video, 0, 0, W, H);
  const img = wctx.getImageData(0, 0, W, H);
  reg.frame++;
  const pts = guidePoints();
  const samples = pts.map(p => samplePatch(img, W, H, p));
  const obs = samples.map((s, k) => classify(s, k < 9 ? 0 : 1));
  reading = { pts, samples, obs };

  if (mode === 'colors') calibrateStep(samples, now);
  else if (mode === 'sync' || mode === 'track') trackStep(obs, samples, now);

  drawStage(now);
}

function samplePatch(img, W, H, p) {
  const R = [], G = [], Bv = [];
  const d = img.data, cx = p[0] * W, cy = p[1] * H;
  const ux = p.u[0] * W * 0.14, uy = p.u[1] * H * 0.14, vx = p.v[0] * W * 0.14, vy = p.v[1] * H * 0.14;
  for (let i = -2; i <= 2; i++) for (let j = -2; j <= 2; j++) {
    const x = Math.round(cx + i * ux + j * vx), y = Math.round(cy + i * uy + j * vy);
    if (x < 0 || y < 0 || x >= W || y >= H) continue;
    const o = (y * W + x) * 4;
    R.push(d[o]); G.push(d[o + 1]); Bv.push(d[o + 2]);
  }
  if (R.length < 5) return { lab: [0, 0, 0], spread: 999 };
  const med = a => a.slice().sort((p, q) => p - q)[a.length >> 1];
  const r = med(R), g = med(G), b = med(Bv);
  // robust spread: median distance from the median colour (ignores a few pixels on a sticker edge)
  const dev = R.map((_, k) => Math.abs(R[k] - r) + Math.abs(G[k] - g) + Math.abs(Bv[k] - b));
  const spread = med(dev) / 3;
  return { lab: rgbToLab(r, g, b), rgb: [r, g, b], spread };
}

function rgbToLab(r, g, b) {
  const lin = v => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
  const R = lin(r), G = lin(g), B = lin(b);
  const X = (R * 0.4124 + G * 0.3576 + B * 0.1805) / 0.95047;
  const Y = R * 0.2126 + G * 0.7152 + B * 0.0722;
  const Z = (R * 0.0193 + G * 0.1192 + B * 0.9505) / 1.08883;
  const f = t => t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116;
  const fx = f(X), fy = f(Y), fz = f(Z);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}
const labDist = (p, q) => Math.sqrt(0.16 * (p[0] - q[0]) ** 2 + (p[1] - q[1]) ** 2 + (p[2] - q[2]) ** 2);

function buildCentroids() {
  const base = cfg.centroids || DEFAULT_LAB;
  return { base: base.map(x => [...x]), region: [base.map(x => [...x]), base.map(x => [...x])] };
}

function classify(s, region) {
  if (s.spread > 20) return -1;
  const cs = centroids.region[region];
  let b1 = -1, d1 = 1e9, d2 = 1e9;
  for (let k = 0; k < 6 + SKIN.length; k++) {
    const d = labDist(s.lab, k < 6 ? cs[k] : SKIN[k - 6]);
    if (d < d1) { d2 = d1; d1 = d; b1 = k; } else if (d < d2) d2 = d;
  }
  if (b1 >= 6) return -1; // looks like a finger, not a sticker
  const limit = cfg.centroids ? 28 : 40;
  if (d1 > limit || d1 > 0.72 * d2) return -1;
  return b1;
}

function adapt(samples, predicted) {
  for (let k = 0; k < samples.length; k++) {
    const c = predicted[k], s = samples[k];
    if (c < 0 || s.spread > 20) continue;
    const reg_ = k < 9 ? 0 : 1, cen = centroids.region[reg_][c], base = centroids.base[c];
    for (let i = 0; i < 3; i++) {
      cen[i] += 0.04 * (s.lab[i] - cen[i]);
      cen[i] = Math.max(base[i] - 22, Math.min(base[i] + 22, cen[i]));
    }
  }
}

// ===================== colour calibration =====================
function calibrateStep(samples, now) {
  if (cal.idx >= CAL_ORDER.length) return;
  const front = samples.slice(9);
  if (front.some(s => s.spread > 22)) { cal.hold = 0; return; }
  const mean = [0, 1, 2].map(i => front.reduce((a, s) => a + s.lab[i], 0) / 9);
  const tight = front.every(s => labDist(s.lab, mean) < 13);
  const fresh = cal.got.every(g => labDist(g, mean) > 11);
  const steady = cal.last && labDist(cal.last, mean) < 5;
  cal.last = mean;
  if (!tight || !fresh || !steady) { cal.hold = 0; return; }
  if (!cal.hold) cal.hold = now;
  if (now - cal.hold < 450) return;
  const c = CAL_ORDER[cal.idx];
  cal.got.push(mean);
  cfg.centroids ||= DEFAULT_LAB.map(x => [...x]);
  cfg.centroids[c] = mean.map(v => Math.round(v * 10) / 10);
  cal.idx++; cal.hold = 0;
  api.beep?.(1);
  updateCalPrompt();
  if (cal.idx >= CAL_ORDER.length) {
    save();
    centroids = buildCentroids();
    setTimeout(() => { if (mode === 'colors') showStep('sync'); }, 500);
  }
}

// ===================== tracking =====================
function sameReading(a, b) {
  let both = 0;
  for (let k = 0; k < a.length; k++) {
    if (a[k] < 0 || b[k] < 0) continue;
    if (a[k] !== b[k]) return false;
    both++;
  }
  return both >= 8;
}

function trackStep(obs, samples, now) {
  if (stable.prev && sameReading(stable.prev, obs)) {
    stable.count++;
    // fill in stickers that were hidden in earlier frames of this settled reading
    stable.merged = stable.merged.map((v, k) => (obs[k] >= 0 ? obs[k] : v));
  } else {
    stable = { prev: obs, count: 0, since: now, merged: obs.slice(), done: false };
  }
  stable.prev = obs;
  const settled = stable.count >= SETTLE && now - stable.since >= SETTLE_MS && !stable.done;
  if (mode === 'sync') {
    if (stable.count >= 4 && !stable.done) {
      stable.done = true;
      tracker = new MoveTracker(cfg.view);
      if (tracker.syncSolved(stable.merged, 14)) {
        ctl = { phase: 'scramble', startIdx: 0, startT: 0, lostSince: 0 };
        lastMatchT = now;
        api.beep?.(1);
        api.toast('Got it. CubeSharp is following your cube.');
        mode = 'track';
        ui.back.classList.remove('show');
        ui.dock.classList.add('show');
        renderLive();
        updateStatus();
      } else tracker = null;
    }
    return;
  }
  if (!tracker?.synced) return;
  const best = tracker.best;
  if (tracker.mismatch(best.state, obs) === 0 && obs.filter(x => x >= 0).length >= 10) {
    lastMatchT = now;
    if (settled) { stable.done = true; adapt(samples, tracker.predicted(best.state)); }
    if (ctl.lostSince) { ctl.lostSince = 0; updateStatus(); }
    return;
  }
  if (!settled) return;
  stable.done = true;
  const res = tracker.observe(stable.merged, lastMatchT, stable.since);
  if (DEBUG) debugLog.push({ t: Math.round(now), obs: stable.merged.join(','), moves: res.moves.map(x => x.m).join(' '), mis: res.mis, lost: res.lost, revised: res.revised, hyps: tracker.hyps.length });
  if (res.changed) {
    lastMatchT = now;
    ctl.lostSince = 0;
    if (res.mis === 0) adapt(samples, tracker.predicted(tracker.best.state));
    onMoves(res, now);
  } else if (res.lost) {
    if (!ctl.lostSince) ctl.lostSince = now;
    // A clearly solved cube while lost (and not mid-solve) resyncs on its own.
    if (ctl.phase !== 'solving') {
      const t = new MoveTracker(cfg.view);
      if (t.syncSolved(stable.merged, 15)) { tracker = t; ctl = { phase: 'scramble', startIdx: 0, startT: 0, lostSince: 0 }; lastMatchT = now; }
    }
    updateStatus();
  }
}

function scramblePrefixes() {
  const scr = api.scramble || '';
  if (prefixCache.scramble !== scr) {
    const moves = parseMoves(scr);
    const states = [solvedState()];
    for (const m of moves) states.push(applyMove(states.at(-1), m));
    prefixCache = { scramble: scr, moves, states };
  }
  return prefixCache;
}

function onMoves(res, now) {
  const best = tracker.best;
  const is333 = api.event === '333';
  if (ctl.phase === 'solving') {
    if (!api.timerRunning) { ctl.phase = 'scramble'; tracker.syncState(best.state); }
    else if (isSolved(best.state)) {
      const solveMoves = best.moves.slice(ctl.startIdx);
      const endT = solveMoves.length ? solveMoves.at(-1).t : now;
      api.finishSolve(endT);
      const last = api.lastSolve();
      if (last && solveMoves.length) {
        const rec = solveMoves.map(x => ({ m: x.m, t: x.t - ctl.startT }));
        const turns = rec.filter(x => isTurn(x.m)).length;
        last.moves = turns;
        last.tps = Number((turns / Math.max(0.01, last.time)).toFixed(2));
        last.recon = encodeRecon(rec);
        last.reconSource = 'camera';
        api.saveSolve();
      }
      ctl.phase = 'scramble';
      tracker.syncState(best.state);
    }
    renderLive(); updateStatus();
    return;
  }
  if (api.timerRunning) { renderLive(); updateStatus(); return; }
  const { states } = scramblePrefixes();
  const target = states.at(-1);
  if (ctl.phase === 'armed' && is333) {
    const firstTurn = res.moves.findIndex(x => isTurn(x.m));
    if (firstTurn >= 0) {
      const idx = best.moves.length - res.moves.length + firstTurn;
      ctl.phase = 'solving'; ctl.startIdx = idx; ctl.startT = best.moves[idx].t;
      if (!api.isTimerPage()) api.goTimer();
      api.startSolve(ctl.startT);
      renderLive(); updateStatus();
      return;
    }
  }
  if (is333 && ctl.phase === 'scramble') addHiddenScrambleGuess();
  const hit = is333 && target && !isSolved(target) ? tracker.hyps.findIndex(h => sameUpToRotation(h.state, target)) : -1;
  if (hit >= 0) {
    tracker.promote(hit);
    if (ctl.phase !== 'armed') {
      ctl.phase = 'armed';
      api.beep?.(1);
      if (api.inspectionEnabled && !api.inInspection && api.isTimerPage()) api.beginInspection();
    }
  } else if (ctl.phase === 'armed') ctl.phase = 'scramble';
  // keep the history short while scrambling
  if (ctl.phase === 'scramble' && best.moves.length > 80) tracker.syncState(best.state);
  renderLive(); updateStatus();
}

// Some turns don't change any sticker the camera can see (for example F2 when the camera faces you
// and those stickers happen to match). If the next scramble moves are like that, keep a second guess
// where they were done, so the timer can still arm.
function addHiddenScrambleGuess() {
  const best = tracker.best, { moves, states } = scramblePrefixes();
  // find the scramble step and how the cube is held relative to the scramble's orientation
  let k = -1, perm = null;
  for (let i = states.length - 1; i >= 0 && k < 0; i--) {
    for (const r of ROTATIONS) { const t = rotate(best.state, r.perm); if (t.every((x, q) => x === states[i][q])) { k = i; perm = r.perm; break; } }
  }
  if (k < 0 || k >= moves.length) return;
  const toPhysical = n => { const p = new Uint8Array(54); for (let q = 0; q < 54; q++) p[perm[q]] = n[q]; return p; };
  let n = states[k], s = best.state, extra = [];
  const pred = tracker.predicted(s).join('');
  for (let j = k; j < moves.length; j++) {
    n = applyMove(n, moves[j]);
    const p = toPhysical(n);
    if (tracker.predicted(p).join('') !== pred) break;
    s = p; extra.push({ m: moves[j], t: best.moves.at(-1)?.t || 0 });
  }
  if (extra.length) tracker.addGuess(s, best.moves.concat(extra), 1);
}

function updateStatus() {
  if (!ui) return;
  const s = ui.status, h = ui.helper;
  h.textContent = '';
  s.className = 'cam-status';
  if (!tracker?.synced) { s.textContent = 'Show your solved cube in the guide to start'; return; }
  if (ctl.lostSince) { s.classList.add('warn'); s.textContent = ctl.phase === 'solving' ? 'Lost track of the cube. Keep solving, or press space to stop.' : 'Lost track. Show the cube solved to resync.'; return; }
  if (api.event !== '333') { s.textContent = 'Camera timing works with 3×3'; return; }
  const best = tracker.best;
  if (ctl.phase === 'solving') { s.classList.add('running'); s.textContent = `${best.moves.slice(ctl.startIdx).filter(x => isTurn(x.m)).length} moves`; return; }
  if (ctl.phase === 'armed') { s.classList.add('armed'); s.textContent = 'Scrambled. The timer starts on your first turn.'; return; }
  if (isSolved(best.state)) s.textContent = 'Following your cube. Scramble it:';
  else s.textContent = 'Scramble:';
  // Scramble helper: how far along the scramble the cube is.
  const { moves, states } = scramblePrefixes();
  let k = -1;
  for (let i = states.length - 1; i >= 0; i--) if (sameUpToRotation(best.state, states[i])) { k = i; break; }
  if (k < 0) {
    const lastTurn = [...best.moves].reverse().find(x => isTurn(x.m));
    s.textContent = lastTurn ? `Off the scramble. Undo your last turn (${invert(lastTurn.m)}).` : 'Off the scramble.';
    s.classList.add('warn');
    return;
  }
  moves.forEach((m, i) => h.append(el('span', { class: i < k ? 'done' : i === k ? 'next' : '', text: m })));
}
const invert = m => m.endsWith('2') ? m : m.endsWith("'") ? m.slice(0, -1) : m + "'";

function renderLive() {
  if (!tracker?.synced || !liveRenderer) return;
  liveRenderer.render(tracker.best.state);
}

// ===================== drawing =====================
function drawStage(now) {
  const showModal = ui.back.classList.contains('show') && ui.stage.isConnected;
  const showDock = ui.dock.classList.contains('show') && !ui.dock.classList.contains('collapsed');
  if (showModal) drawVideo(ui.stage, true);
  if (showDock && (reg.frame % 2 === 0 || mode !== 'track')) drawVideo(ui.mini, false);
  void now;
}

function drawVideo(canvas, handles) {
  const vw = video.videoWidth, vh = video.videoHeight;
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth || 300, h = Math.round(w * vh / vw);
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) { canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr); canvas.style.height = h + 'px'; }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.save();
  if (cfg.mirror) { ctx.translate(w, 0); ctx.scale(-1, 1); }
  ctx.drawImage(video, 0, 0, w, h);
  const P = ([x, y]) => [x * w, y * h];
  const g = cfg.guide.map(([x, y]) => [x + reg.dx, y + reg.dy]).map(P);
  ctx.lineWidth = handles ? 2 : 1.4;
  ctx.strokeStyle = 'rgba(185,242,120,.9)';
  const poly = idx => { ctx.beginPath(); idx.forEach((i, k) => k ? ctx.lineTo(...g[i]) : ctx.moveTo(...g[i])); ctx.closePath(); ctx.stroke(); };
  poly([0, 1, 3, 2]); poly([2, 3, 5, 4]);
  if (reading) {
    const r = Math.max(3, w / (handles ? 70 : 60));
    reading.pts.forEach((p, k) => {
      const [x, y] = P(p), o = reading.obs[k];
      ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2);
      if (o >= 0) { ctx.fillStyle = COLOR_HEX[o]; ctx.fill(); ctx.strokeStyle = '#111'; ctx.lineWidth = 1; ctx.stroke(); }
      else { ctx.strokeStyle = 'rgba(255,255,255,.75)'; ctx.lineWidth = 1.2; ctx.stroke(); }
    });
  }
  if (handles && mode === 'align') {
    cfg.guide.map(P).forEach(([x, y], i) => {
      ctx.beginPath(); ctx.arc(x, y, i === dragIdx ? 11 : 9, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(255,255,255,.92)'; ctx.fill(); ctx.strokeStyle = '#1a2117'; ctx.lineWidth = 2; ctx.stroke();
    });
  }
  ctx.restore();
}

// The dock can be dragged out of the way; its spot is remembered.
function setupDockDrag(dock) {
  const place = () => {
    const p = cfg.dockPos;
    if (!p || window.innerWidth <= 720) { dock.style.left = dock.style.top = dock.style.bottom = dock.style.right = ''; return; }
    const r = dock.getBoundingClientRect();
    dock.style.left = Math.max(4, Math.min(window.innerWidth - r.width - 4, p.x)) + 'px';
    dock.style.top = Math.max(4, Math.min(window.innerHeight - r.height - 4, p.y)) + 'px';
    dock.style.bottom = 'auto'; dock.style.right = 'auto';
  };
  let start = null;
  dock.addEventListener('pointerdown', e => {
    if (window.innerWidth <= 720 || e.target.closest('button')) return;
    const r = dock.getBoundingClientRect();
    start = { x: e.clientX - r.left, y: e.clientY - r.top, id: e.pointerId };
    dock.setPointerCapture(e.pointerId); dock.classList.add('dragging');
  });
  dock.addEventListener('pointermove', e => {
    if (!start || e.pointerId !== start.id) return;
    cfg.dockPos = { x: e.clientX - start.x, y: e.clientY - start.y }; place();
  });
  const end = () => { if (start) { start = null; dock.classList.remove('dragging'); save(); } };
  dock.addEventListener('pointerup', end); dock.addEventListener('pointercancel', end);
  window.addEventListener('resize', place);
  new MutationObserver(place).observe(dock, { attributes: true, attributeFilter: ['class'] });
}

let dragIdx = -1;
function setupDrag(canvas) {
  const toNorm = e => {
    const r = canvas.getBoundingClientRect();
    let x = (e.clientX - r.left) / r.width;
    const y = (e.clientY - r.top) / r.height;
    if (cfg.mirror) x = 1 - x;
    return [x, y];
  };
  canvas.addEventListener('pointerdown', e => {
    if (mode !== 'align') return;
    const [x, y] = toNorm(e), r = canvas.getBoundingClientRect();
    let best = -1, bd = 1e9;
    cfg.guide.forEach(([gx, gy], i) => { const d = Math.hypot((gx - x) * r.width, (gy - y) * r.height); if (d < bd) { bd = d; best = i; } });
    if (bd < 36) { dragIdx = best; canvas.setPointerCapture(e.pointerId); e.preventDefault(); }
  });
  canvas.addEventListener('pointermove', e => {
    if (dragIdx < 0) return;
    const [x, y] = toNorm(e);
    cfg.guide[dragIdx] = [Math.max(0, Math.min(1, x)), Math.max(0, Math.min(1, y))];
    reg.dx = reg.dy = 0;
  });
  const end = () => { if (dragIdx >= 0) { dragIdx = -1; save(); } };
  canvas.addEventListener('pointerup', end);
  canvas.addEventListener('pointercancel', end);
}

// Debug/test hooks (only with localStorage 'cubesharp-debug').
if (typeof localStorage !== 'undefined' && localStorage.getItem('cubesharp-debug')) {
  window.cubesharpCamera = {
    debugLog, get mode() { return mode; }, get phase() { return ctl.phase; }, get tracker() { return tracker; }, get reading() { return reading; },
    cfg: () => cfg, setGuide(g) { cfg.guide = g; save(); }, showStep: s => showStep(s), rotate, ROTATIONS, stateFromAlg,
  };
}

const CSS = `
.cam-modal{width:min(620px,100%)}
.cam-modal label{display:block;margin:12px 0 6px;font-size:13px;color:var(--muted)}
.cam-modal select{width:100%}
.cam-tips{margin:8px 0 4px;padding-left:20px;color:#c9d0c6;font-size:13px;line-height:1.6}
.cam-stage{display:block;width:100%;border-radius:10px;background:#0c0e0c;touch-action:none;margin-top:4px}
.cam-prompt{color:#dfe5db;font-size:14px;line-height:1.5;margin:12px 0 4px;min-height:42px}
.cam-chips{display:flex;flex-wrap:wrap;gap:6px;margin:8px 0}
.cam-chip{display:inline-flex;align-items:center;gap:6px;font-size:12px;padding:5px 9px;border:1px solid #39423a;border-radius:999px;color:var(--muted);text-transform:capitalize}
.cam-chip::before{content:'';width:10px;height:10px;border-radius:3px;background:var(--c)}
.cam-chip.now{border-color:var(--green);color:var(--text)}
.cam-chip.done{color:var(--green)}
.cam-chip.done::after{content:'✓'}
.cam-menu{display:grid;gap:8px;margin-top:8px}
.cam-dock{cursor:grab;touch-action:none;position:fixed;z-index:35;left:16px;bottom:16px;width:280px;display:none;flex-direction:column;gap:8px;padding:10px;background:#151915f2;border:1px solid #2f382f;border-radius:12px;box-shadow:0 12px 32px #0008;backdrop-filter:blur(6px)}
.cam-dock.show{display:flex}
.cam-dock-views{display:grid;grid-template-columns:1fr 96px;gap:8px;align-items:center}
.cam-mini{width:100%;border-radius:8px;background:#0c0e0c;display:block}
.cam-cube{width:96px;height:96px;display:block}
.cam-dock.collapsed .cam-dock-views,.cam-dock.collapsed .cam-helper{display:none}
.cam-status{font-size:13px;color:#dfe5db;line-height:1.4}
.cam-status.armed{color:var(--green)}
.cam-status.running{color:var(--green);font-family:'DM Mono',monospace}
.cam-status.warn{color:#f2cf9c}
.cam-helper{display:flex;flex-wrap:wrap;gap:3px 7px;font:13px/1.5 'DM Mono',monospace;color:#7d877c}
.cam-helper .done{color:#4c564b;text-decoration:line-through}
.cam-helper .next{color:var(--green);font-weight:600}
.cam-dock-actions{display:flex;gap:4px;flex-wrap:wrap}
.cam-dock-actions .mini{margin:0;padding:5px 8px;font-size:12px}
.cam-stop{color:#f19b9b!important}
@media(min-width:1051px){.cam-dock{left:44px;bottom:auto;top:44%}}
.cam-dock.dragging{opacity:.9;cursor:grabbing}
@media(max-width:720px){.cam-dock{left:8px;right:8px;width:auto;bottom:calc(80px + env(safe-area-inset-bottom));padding:8px}.cam-dock.inline{position:static;margin:10px 0 0;box-shadow:none;backdrop-filter:none;background:#171c17;cursor:default}.cam-dock.show{display:grid;grid-template-columns:auto minmax(0,1fr);grid-template-areas:"v s" "v h" "v a";gap:3px 10px;align-items:start}.cam-dock-views{grid-area:v;grid-template-columns:88px 56px;gap:4px}.cam-mini{width:88px}.cam-cube{width:56px;height:56px}.cam-status{grid-area:s;font-size:12px}.cam-helper{grid-area:h;font-size:11px;gap:1px 5px;max-height:34px;overflow:hidden}.cam-dock-actions{grid-area:a}.cam-dock-actions .mini{padding:4px 6px;font-size:11px}}
`;
