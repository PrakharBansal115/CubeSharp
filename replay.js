// Solve replay for the solve window: a 3D cube that plays the solve back at its real speed,
// with the CFOP breakdown (cross, F2L, OLL, PLL) and the full move list.
import { CubeRenderer, ReconPlayer, cfopSplits, decodeRecon, isTurn } from './cube-model.js';

let current = null;
const STYLE = `
.replay{margin-top:14px;border-top:1px solid #2a312a;padding-top:12px}
.replay-head{display:flex;justify-content:space-between;align-items:baseline;gap:10px;margin-bottom:6px}
.replay-head b{font-size:13px}.replay-head small{color:var(--muted);font-size:12px}
.replay-main{display:grid;grid-template-columns:150px 1fr;gap:14px;align-items:center}
.replay-cube{width:150px;height:150px;display:block}
.replay-controls{display:flex;align-items:center;gap:6px;margin-top:4px}
.replay-controls .mini{margin:0;padding:5px 9px;min-width:34px}
.replay-controls input[type=range]{flex:1;min-width:0;accent-color:var(--green)}
.replay-time{font:12px 'DM Mono',monospace;color:var(--muted);min-width:46px;text-align:right}
.replay-steps{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:6px}
.replay-steps button{display:grid;gap:2px;text-align:left;background:#151915;border:1px solid #2c342c;border-radius:8px;padding:7px 9px;color:var(--text)}
.replay-steps button.active{border-color:var(--green)}
.replay-steps small{color:var(--muted);font-size:11px}.replay-steps b{font:500 14px 'DM Mono',monospace}.replay-steps em{font-style:normal;color:var(--muted);font-size:11px}
.replay-moves{display:flex;flex-wrap:wrap;gap:2px 6px;margin-top:10px;max-height:110px;overflow:auto;font:13px/1.6 'DM Mono',monospace;color:#9aa499}
.replay-moves span{cursor:pointer;border-radius:4px;padding:0 2px}
.replay-moves span.rot{color:#6c766b}
.replay-moves span.done{color:#dfe5db}
.replay-moves span.now{background:var(--green);color:#172014}
.replay-moves i{flex-basis:100%;height:0}
.replay-moves .phase{color:var(--muted);font:600 11px 'DM Sans';letter-spacing:.5px;text-transform:uppercase;margin-right:4px}
@media(max-width:720px){.replay-main{grid-template-columns:1fr}.replay-cube{margin:0 auto}.replay-steps{grid-template-columns:repeat(2,minmax(0,1fr))}}
`;

export function stopReplay() { current?.player.pause(); current = null; }

export function renderReplay(host, solve, { fmt }) {
  stopReplay();
  host.textContent = '';
  const moves = decodeRecon(solve.recon);
  if (!moves.length || !solve.scramble) return;
  if (!document.getElementById('replayStyle')) { const s = document.createElement('style'); s.id = 'replayStyle'; s.textContent = STYLE; document.head.append(s); }
  const split = cfopSplits(solve.scramble, moves);
  const wrap = document.createElement('div');
  wrap.className = 'replay';
  const turns = moves.filter(x => isTurn(x.m)).length;
  const src = solve.reconSource === 'camera' ? 'camera' : 'smart cube';
  wrap.innerHTML = `<div class="replay-head"><b>Replay</b><small>${turns} moves · ${solve.tps || (turns / Math.max(.01, solve.time)).toFixed(2)} TPS · from ${src}</small></div>
  <div class="replay-main"><canvas class="replay-cube" aria-label="Cube replaying the solve"></canvas><div>
  ${split ? `<div class="replay-steps">${split.steps.map((st, k) => `<button data-step="${k}"><small>${st.name}</small><b>${fmt(st.time / 1000)}</b><em>${st.moves} moves${st.time > 0 ? ` · ${(st.moves / (st.time / 1000)).toFixed(1)} TPS` : ''}</em></button>`).join('')}</div>` : ''}
  <div class="replay-controls"><button class="mini" data-act="start" aria-label="Back to start">⏮</button><button class="mini" data-act="prev" aria-label="Previous move">‹</button><button class="mini" data-act="play" aria-label="Play">▶</button><button class="mini" data-act="next" aria-label="Next move">›</button><input type="range" min="0" max="1000" value="0" aria-label="Replay position"><select class="select-small" aria-label="Replay speed"><option value="0.5">0.5×</option><option value="1" selected>1×</option><option value="2">2×</option></select><span class="replay-time">0.00</span></div>
  </div></div><div class="replay-moves"></div>`;
  host.append(wrap);
  const list = wrap.querySelector('.replay-moves');
  const starts = split ? new Map(split.steps.map(st => [st.from, st.name])) : new Map();
  const spans = moves.map((mv, i) => {
    if (starts.has(i) && split) { if (i) list.append(document.createElement('i')); const p = document.createElement('span'); p.className = 'phase'; p.textContent = starts.get(i); list.append(p); }
    const s = document.createElement('span');
    s.textContent = mv.m;
    if (!isTurn(mv.m)) s.classList.add('rot');
    s.onclick = () => { player.pause(); player.seekMove(i + 1); };
    list.append(s);
    return s;
  });
  const range = wrap.querySelector('input[type=range]'), timeEl = wrap.querySelector('.replay-time'), playBtn = wrap.querySelector('[data-act=play]');
  const stepBtns = [...wrap.querySelectorAll('[data-step]')];
  let lastK = -1;
  const renderer = new CubeRenderer(wrap.querySelector('canvas'));
  const player = new ReconPlayer(renderer, solve.scramble, moves, (t, k, ended) => {
    range.value = player.duration ? Math.round(t / player.duration * 1000) : 0;
    timeEl.textContent = fmt(Math.min(t, moves.at(-1).t) / 1000);
    if (k !== lastK) {
      spans.forEach((s, i) => { s.classList.toggle('done', i < k - 1); s.classList.toggle('now', i === k - 1); });
      spans[k - 1]?.scrollIntoView?.({ block: 'nearest' });
      if (split) stepBtns.forEach((b, j) => b.classList.toggle('active', k > split.steps[j].from && k <= Math.max(split.steps[j].to, split.steps[j].from + 1)));
      lastK = k;
    }
    if (ended) playBtn.textContent = '▶';
  });
  current = { player };
  player.draw();
  const k = () => player.indexAt(player.t);
  wrap.querySelector('[data-act=start]').onclick = () => { player.pause(); player.seek(0); playBtn.textContent = '▶'; };
  wrap.querySelector('[data-act=prev]').onclick = () => { player.pause(); playBtn.textContent = '▶'; player.seekMove(Math.max(0, k() - 1)); };
  wrap.querySelector('[data-act=next]').onclick = () => { player.pause(); playBtn.textContent = '▶'; player.seekMove(Math.min(moves.length, k() + 1)); };
  playBtn.onclick = () => { if (player.playing) { player.pause(); playBtn.textContent = '▶'; } else { player.play(); playBtn.textContent = '❚❚'; } };
  range.oninput = () => { player.pause(); playBtn.textContent = '▶'; player.seek(range.value / 1000 * player.duration); };
  wrap.querySelector('select').onchange = e => { player.speed = Number(e.target.value); };
  stepBtns.forEach((b, j) => b.onclick = () => { player.pause(); playBtn.textContent = '▶'; player.seekMove(split.steps[j].from); });
}

export function reconText(solve) {
  const moves = decodeRecon(solve.recon);
  if (!moves.length) return '';
  const split = solve.scramble ? cfopSplits(solve.scramble, moves) : null;
  if (!split) return moves.map(x => x.m).join(' ');
  return split.steps.map(st => `${st.alg || '(skip)'} // ${st.name}`).join('\n');
}
