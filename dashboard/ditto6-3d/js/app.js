/* ditto 6 · explainer shell controller
 *
 *   ./data.js       -> PER_UPDATE (workbench readout)
 *   ./manim3b1b.js  -> scaling proof, divergence observatory (synced with the workbench
 *                      update scrubber both ways), Cycle 4 league orbit
 *   ./scene3d.js    -> createDitto3DStage (lazy: three.js comes from the CDN import map)
 *
 * QA hooks: ?p=<0..1>  ?screenshot=1  ?reducedMotion=1
 *   body#screenshot-ready once fonts + visible plates + 3D init settle,
 *   window.__QA_TEXT_BOXES__ = visible text boxes for qa_capture.mjs.
 */

import { PER_UPDATE } from './data.js';
import { mountManimScalingProof, mountManimDivergenceCurves, mountManimLeagueOrbit } from './manim3b1b.js';

/* ------------------------------------------------------------------ utils */
const clamp = (v, a = 0, b = 1) => Math.min(b, Math.max(a, v));
const lerp = (a, b, t) => a + (b - a) * t;
const smooth = (a, b, x) => {
  if (a === b) return x >= b ? 1 : 0;
  const t = clamp((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};
const easeInOut = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
const SVGNS = 'http://www.w3.org/2000/svg';
const raf = () => new Promise((r) => requestAnimationFrame(() => r()));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const withTimeout = (p, ms) => Promise.race([Promise.resolve(p).catch(() => null), wait(ms)]);

function svg(tag, attrs = {}, parent = null, text = null) {
  const el = document.createElementNS(SVGNS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined || v === false) continue;
    el.setAttribute(k, String(v));
  }
  if (text !== null) el.textContent = text;
  if (parent) parent.appendChild(el);
  return el;
}
function html(tag, attrs = {}, parent = null, text = null) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') el.className = v;
    else el.setAttribute(k, String(v));
  }
  if (text !== null) el.textContent = text;
  if (parent) parent.appendChild(el);
  return el;
}
const signed = (v, d = 1) => (v > 0 ? '+' : '') + v.toFixed(d);
const eloFromPct = (p) => 400 * Math.log10(p / (100 - p));

/* ------------------------------------------------------------------ flags */
const qs = new URLSearchParams(location.search);
const QA = {
  screenshot: qs.get('screenshot') === '1',
  p: qs.has('p') ? clamp(parseFloat(qs.get('p')) || 0) : null,
  reduced: qs.get('reducedMotion') === '1',
};
const mqReduce = window.matchMedia('(prefers-reduced-motion: reduce)');
const mqFine = window.matchMedia('(hover: hover) and (pointer: fine)');
let reduced = QA.reduced || mqReduce.matches;
const root = document.documentElement;
root.classList.toggle('reduced-motion', reduced);
if (QA.screenshot) root.classList.add('qa-screenshot');
if (QA.p !== null && 'scrollRestoration' in history) history.scrollRestoration = 'manual';

/* ------------------------------------------------------------------ canonical receipts
 * every number below is copied from ledger/LEDGER.md (measurement receipts).
 * Ditto 5.2 rows are a post-hoc eval-only yardstick, zero training contamination. */
const MED = '#4F8BE8';
const MED_HI = '#8FB4F0';
const MIRROR_TINT = '#B9D0F5';
const LARGE = '#F5D04C';
const INK = '#F4F6FA';
const SLATE = '#9AA5B8';
const OB = '#090c12';

const YARDSTICK = [
  { label: 'Tick 1 u80', short: 'Tick 1', mirror: [5.66, 3.71, 7.62], mirrorElo: -488.8, field: [43.86, 41.64, 46.17], fieldElo: -42.9 },
  { label: 'Spec-A u160', short: 'A u160', mirror: [11.33, 8.79, 14.06], mirrorElo: -357.4, field: [54.88, 52.5, 57.29], fieldElo: 34.0 },
  { label: 'Spec-A u240', short: 'A u240', mirror: [13.67, 10.94, 16.6], mirrorElo: -320.2, field: [55.74, 53.35, 58.15], fieldElo: 40.1 },
  { label: 'Spec-A* u280', short: 'Spec-A*', mirror: [13.48, 10.74, 16.41], mirrorElo: -323.0, field: [56.74, 54.38, 59.14], fieldElo: 47.1 },
  { label: 'Spec-B* u240', short: 'Spec-B*', mirror: [26.17, 22.66, 29.88], mirrorElo: -180.2, field: [64.08, 61.63, 66.58], fieldElo: 100.6 },
  { label: 'Spec-C* u200', short: 'Spec-C*', mirror: [32.03, 28.52, 35.74], mirrorElo: -130.7, field: [68.34, 65.99, 70.65], fieldElo: 133.7 },
  { label: 'Spec-D Large u240 (greedy, no search)', short: 'Spec-D L', mirror: [51.56, 47.85, 55.47], mirrorElo: 10.9, field: [80.20, 78.08, 82.28], fieldElo: 243.1 },
];
const C_STAR = 5; /* Spec-C* index; CRN-PIMC sits in the column right after it, Spec-D Large after that */
const PIMC = { label: 'Spec-C* + CRN-PIMC W=8', short: '+ PIMC', mirror: [42.97, 35.94, 50.0], mirrorElo: -49.2, gain: 81.5 };

const ANATOMY = [
  { name: 'Med', total: 9.67, body: 2.63, embed: 5.71, cls: 'seg-body-med', mark: 'circle' },
  { name: 'Large', total: 20.69, body: 10.65, embed: 7.61, cls: 'seg-body-large', mark: 'square' },
];

const RECEIPTS = [
  {
    group: 'pure Ditto 6 promotions',
    rows: [
      ['2026-12-05', 'tick1', 'Tick 1 Hammers u80', 'FAIL', 'held-out +5.52 pp [+3.87, +7.15], confirm +9.62 pp [+6.41, +12.84]', 'tick1_u80_eval.json'],
      ['2026-12-06', 'cycle1', 'Spec-A* u280', 'PROMOTED', 'mirror 51.37% [47.27%, 55.47%] (+9.5 Elo), confirm +15.92 pp', 'cycle1_spec_a_promote.json'],
      ['2026-12-07', 'cycle2', 'Spec-B* u240', 'PROMOTED', 'mirror 71.09% [67.38%, 74.80%] (+156.3 Elo), held-out +7.07 pp', 'cycle2_spec_b_promote.json'],
      ['2026-12-08', 'cycle3', 'Spec-C* u200', 'PROMOTED', 'mirror 56.45% [52.54%, 60.35%] (+45.1 Elo), held-out -0.81 / -1.76 pp', 'cycle3_spec_c_promote.json'],
      ['2026-12-08', 'cycle4', 'Large-init (8M pure Spec-C* distill) vs Spec-C* u200', 'PASS', 'mirror 50.39% [46.88%, 54.30%] (+2.7 Elo), held-out -1.78 / -4.12 pp', 'cycle4_large_init_8m_promote.json'],
      ['2026-12-09', 'cycle4', 'Spec-D Large u240 (10.65M body, Colab L4) vs Spec-C* u200', 'PROMOTED', 'mirror 62.70% [58.98%, 66.41%] (+90.2 Elo, 0 aborts); held-out step a +0.97 pp (93.10%), step b +3.15 pp [+0.16, +6.29] (92.09%); dev e4_field +3.39 pp, e4_mirror_clean +5.88 pp; 43.90 CU, 0 retries', 'cycle4_spec_d_large_promote.json'],
      ['2026-12-09', 'cycle4', 'Spec-D Med u240 (matched control, RTX 3080) vs Spec-C* u200', 'RECORDED', 'mirror 55.86% [51.95%, 59.77%] (+40.9 Elo); held-out step a +1.98 pp, step b +1.38 pp [-1.81, +4.55] (not significant); 0 CU, 0 retries', 'cycle4_spec_d_med_promote.json'],
    ],
  },
  {
    group: 'asymmetric exploiter gates',
    rows: [
      ['2026-12-06', 'cycle1', 'E1_local', 'PASS', 'field WR 41.86%, paired gain +7.97 pp [+5.72, +10.30]', 'cycle1_e1_local_gate.json'],
      ['2026-12-06', 'cycle1', 'E1_colab', 'PASS', 'field WR 41.99%, paired gain +8.11 pp [+5.87, +10.33]', 'cycle1_e1_colab_gate.json'],
      ['2026-12-07', 'cycle2', 'E2_field', 'PASS', 'field WR 23.84%, paired gain +4.51 pp [+2.57, +6.38]', 'cycle2_e2_field_gate.json'],
      ['2026-12-07', 'cycle2', 'E2_direct_mirror', 'PASS', '68.16% [64.45%, 71.88%] vs Spec-A* (+132.2 Elo)', 'cycle2_e2_direct_mirror_gate.json'],
      ['2026-12-07', 'cycle2', 'E2_mirror_clean', 'PASS', '68.16% [64.45%, 71.68%] vs Spec-A* (+132.2 Elo)', 'cycle2_e2_mirror_clean_gate.json'],
      ['2026-12-08', 'cycle3', 'E3_field', 'PASS', 'field WR 20.73%, paired gain +3.03 pp [+1.19, +4.82]', 'cycle3_e3_field_gate.json'],
      ['2026-12-08', 'cycle3', 'E3_direct_mirror', 'PASS', '55.86% [51.95%, 59.77%] vs Spec-B* (+40.9 Elo)', 'cycle3_e3_direct_mirror_gate.json'],
      ['2026-12-08', 'cycle3', 'E3_mirror_clean', 'PASS', '60.35% [56.45%, 64.06%] vs Spec-B* (+73.0 Elo)', 'cycle3_e3_mirror_clean_gate.json'],
      ['2026-12-08', 'cycle4', 'E4_field (80u G4 prizeline)', 'PASS', 'field WR 20.14%, paired gain +3.76 pp [+1.24, +6.23] vs E3_field', 'cycle4_e4_field_gate.json'],
      ['2026-12-08', 'cycle4', 'E4_direct_mirror (80u G4 prizeline)', 'FAIL', '53.12% [49.80%, 56.45%] vs Spec-C* (+21.7 Elo)', 'cycle4_e4_direct_mirror_gate.json'],
      ['2026-12-08', 'cycle4', 'E4_mirror_clean (120u G4 prizeline)', 'PASS', '57.62% [54.10%, 61.13%] vs Spec-C* (+53.4 Elo)', 'cycle4_e4_mirror_clean_gate.json'],
    ],
  },
  {
    group: 'engine parity, search and infrastructure gates',
    rows: [
      ['2026-12-07', 'infra', 'prizeline d7bb431 3080 vet', 'PASS', 'mirror -2.73 pp [-7.42, +2.15], field +1.37 pp; PPO 1295 vs 1255 dec/s', 'prizeline_d7bb431_3080_vet.json'],
      ['2026-12-07', 'infra', 'prizeline 3baebc3 WS4 L4 cutover', 'PASS', 'CRN-PIMC 85.94% vs 87.50% (2.023× search); L4 PPO 2699 vs 2572 dec/s', 'prizeline_3baebc3_ws4_l4.json'],
      ['2026-12-08', 'cycle3', 'Spec-C* + CRN-PIMC vs Spec-C* greedy', 'PASS', 'W=8 K=4 direct mirror 63.28% [55.47%, 71.09%] (+94.6 Elo), 0 cens', 'cycle3_spec_c_pimc_vs_self.json'],
      ['2026-12-08', 'cycle3', 'Med ExIt R1 4-arm sweep vs Spec-C*', 'FAIL', 'null across 50× KL: 50.59% / 49.41% / 50.98% / 49.22% (256c, 0 cens)', 'cycle3_exit_r1_null_sweep.json'],
    ],
  },
  {
    group: 'Ditto 5.2 scaling curve and energy probe',
    tag: 'post-hoc eval-only yardstick, zero training contamination',
    rows: [
      ['2026-12-06', 'tick1', 'Tick 1 u80', 'RECORDED', 'mirror 5.66% (-488.8 Elo), field 43.86% (-42.9 Elo), dup-energy 50.48%', 'tick1_u80_scaling52.json'],
      ['2026-12-06', 'cycle1', 'Spec-A u160', 'RECORDED', 'mirror 11.33% (-357.4 Elo), field 54.88% (+34.0 Elo)', 'cycle1_spec_a_u160_scaling52.json'],
      ['2026-12-06', 'cycle1', 'Spec-A u240', 'RECORDED', 'mirror 13.67% (-320.2 Elo), field 55.74% (+40.1 Elo)', 'cycle1_spec_a_u240_scaling52.json'],
      ['2026-12-06', 'cycle1', 'Spec-A* u280', 'RECORDED', 'mirror 13.48% (-323.0 Elo), field 56.74% (+47.1 Elo)', 'cycle1_spec_a_u280_scaling52.json'],
      ['2026-12-07', 'cycle2', 'Spec-B* u240', 'RECORDED', 'mirror 26.17% (-180.2 Elo), field 64.08% (+100.6 Elo), greedy dup-energy 0.00%', 'cycle2_spec_b_scaling52.json'],
      ['2026-12-08', 'cycle3', 'Spec-C* u200', 'RECORDED', 'mirror 32.03% (-130.7 Elo), field 68.34% (+133.7 Elo), dup-energy 2.92%', 'cycle3_spec_c_scaling52.json'],
      ['2026-12-08', 'cycle3', 'Spec-C* + CRN-PIMC W=8 vs Ditto 5.2', 'RECORDED', 'mirror 42.97% [35.94%, 50.00%] (-49.2 Elo, +81.5 over greedy)', 'cycle3_spec_c_pimc_vs_52.json'],
      ['2026-12-08', 'cycle4', 'Large-init 8M vs Ditto 5.2', 'RECORDED', 'mirror 31.64% (-133.8 Elo), field 67.48% (+126.8 Elo)', 'cycle4_large_init_8m_scaling52.json'],
      ['2026-12-09', 'cycle4', 'Spec-D Large u240 vs Ditto 5.2 (greedy, no search)', 'RECORDED', 'mirror 51.56% [47.85%, 55.47%] (+10.9 Elo, 0 aborts, 0 cens); field 80.20% [78.08%, 82.28%] (+243.1 Elo, 0 aborts, 9 cens); 160g probe dup-energy 0.00% greedy / 0.60% cond, overstack 0.00% / 1.71%', 'cycle4_spec_d_large_scaling52.json'],
      ['2026-12-09', 'cycle4', 'Spec-D Med u240 (matched control) vs Ditto 5.2', 'RECORDED', 'mirror 41.41% [37.70%, 45.12%] (-60.3 Elo); field 75.77% [73.54%, 77.95%] (+198.1 Elo); paired vs Spec-D Large -10.16 pp [-15.23, -4.88] mirror, -4.43 pp [-7.00, -1.86] field', 'cycle4_spec_d_med_scaling52.json'],
    ],
  },
];

/* ------------------------------------------------------------------ stage config
 * x = scroll position inside the cinema track, in viewport heights. */
const TL = { coverEnd: 0.8, t12: [0.8, 1.85], s2: [1.85, 5.1], t23: [5.1, 6.15], s3: [6.15, 8.5] };

const BEATS = {
  cover: { a: -10, b: 0.8, f: 0.45 },
  s2a: { a: 1.55, b: 2.85, f: 0.3 },
  s2b: { a: 2.85, b: 3.95, f: 0.3 },
  s2c: { a: 3.95, b: 5.25, f: 0.3 },
  s3a: { a: 5.9, b: 7.2, f: 0.3 },
  s3b: { a: 7.2, b: Infinity, f: 0.3 },
};

/* speed = vertical camera multiplier, s0/s1 = scale across the rest window,
   dx/dy = drift as a fraction of plane width across the rest window,
   ptr = fine-pointer parallax amplitude in px (sign = direction). focus = mobile pan target. */
const SCENES = {
  s1: {
    focus: 0.5,
    layers: {
      scene: { speed: 1, s0: 1.02, s1: 1.05, ptr: -5 },
    },
  },
  s2: {
    focus: 0.7,
    layers: {
      scene: { speed: 1, s0: 1.02, s1: 1.06, dx: -0.01, ptr: -5 },
    },
  },
  s3: {
    focus: 0.3,
    layers: {
      scene: { speed: 1, s0: 1.02, s1: 1.06, dx: 0.008, ptr: -5 },
    },
  },
  s4: {
    focus: 0.64,
    layers: {
      scene: { speed: 1, s0: 1.02, s1: 1.06, dy: -0.006, ptr: -5 },
    },
  },
};

/* ------------------------------------------------------------------ DOM refs */
const dom = {
  stage: $('#stage'),
  loader: $('#stage-loader'),
  corner: $('#corner'),
  track: $('#track-cinema'),
  workbench: $('#workbench'),
  wbFrame: $('.wb-frame'),
  divergence: $('#divergence'),
  finale: $('#track-finale'),
  coverTitle: $('.cover-title'),
  scenes: {},
  beats: {},
};
for (const id of Object.keys(SCENES)) {
  const el = document.getElementById(id);
  if (!el) continue;
  dom.scenes[id] = {
    el,
    layers: Object.fromEntries($$('.plane', el).map((p) => [p.dataset.layer, p])),
    seamTop: $('.seam-top', el),
    seamBottom: $('.seam-bottom', el),
    live: false,
    cache: {},
  };
}
for (const b of $$('.beat')) dom.beats[b.dataset.beat] = { el: b, on: null, interactive: null, last: '' };

/* ------------------------------------------------------------------ images */
function settleImage(img, timeoutMs = 12000) {
  if (img.complete) return Promise.resolve(img.naturalWidth > 0);
  return new Promise((resolve) => {
    let done = false;
    const fin = (ok) => {
      if (done) return;
      done = true;
      resolve(ok);
    };
    img.addEventListener('load', () => fin(true), { once: true });
    img.addEventListener('error', () => fin(false), { once: true });
    setTimeout(() => fin(img.complete && img.naturalWidth > 0), timeoutMs);
  });
}
function markMissing(img) {
  const plane = img.closest('.plane');
  if (plane) plane.classList.add('is-missing');
}
for (const img of $$('.plane img')) {
  if (img.complete && img.naturalWidth === 0) markMissing(img);
  img.addEventListener('error', () => markMissing(img));
}

/* ------------------------------------------------------------------ layout cache */
const L = { vw: 1, vh: 1, frameW: 1, trackTop: 0, wbFrameTop: 0, finaleTop: 0, finaleH: 1, docMax: 1, portrait: false };
function docTop(el) {
  let y = 0;
  let n = el;
  while (n) {
    y += n.offsetTop || 0;
    n = n.offsetParent;
  }
  return y;
}
function measure() {
  L.vw = window.innerWidth;
  L.vh = window.innerHeight;
  L.frameW = Math.max(L.vw * 1.1, L.vh * 1.1 * (16 / 9));
  L.portrait = L.vw / L.vh < 1.25;
  L.trackTop = dom.track ? docTop(dom.track) : 0;
  L.wbFrameTop = dom.wbFrame ? docTop(dom.wbFrame) : Infinity;
  L.finaleTop = dom.finale ? docTop(dom.finale) : Infinity;
  L.finaleH = dom.finale ? dom.finale.offsetHeight : L.vh;
  L.docMax = Math.max(1, document.documentElement.scrollHeight - L.vh);
  dirty = true;
}

/* ------------------------------------------------------------------ state */
let dirty = true;
let sy = window.scrollY;
let syTarget = sy;
const ptr = { x: 0, y: 0, tx: 0, ty: 0 };

window.addEventListener('scroll', () => { syTarget = window.scrollY; }, { passive: true });
window.addEventListener('pointermove', (e) => {
  if (!mqFine.matches || reduced || e.pointerType !== 'mouse') return;
  ptr.tx = (e.clientX / L.vw) * 2 - 1;
  ptr.ty = (e.clientY / L.vh) * 2 - 1;
}, { passive: true });
document.documentElement.addEventListener('mouseleave', () => { ptr.tx = 0; ptr.ty = 0; });

function setReduced(flag) {
  reduced = flag;
  root.classList.toggle('reduced-motion', reduced);
  if (reduced) { ptr.tx = ptr.ty = ptr.x = ptr.y = 0; }
  call3D('setReducedMotion', reduced);
  dirty = true;
}
mqReduce.addEventListener?.('change', (e) => { if (!QA.reduced) setReduced(e.matches); });

/* ------------------------------------------------------------------ scene state */
function sceneStates(x, realY) {
  const p12 = clamp((x - TL.t12[0]) / (TL.t12[1] - TL.t12[0]));
  const p23 = clamp((x - TL.t23[0]) / (TL.t23[1] - TL.t23[0]));
  const cinemaVisible = L.wbFrameTop - realY > 0;
  const finaleTopNow = L.finaleTop - sy;
  const finaleVisible = L.finaleTop - realY < L.vh;

  const st = {};
  st.s1 = {
    c: -easeInOut(p12), r: clamp(x / TL.coverEnd), exitE: easeInOut(p12),
    opacity: 1, seamTop: 0, seamBottom: Math.min(1, p12 * 5),
    live: cinemaVisible && p12 < 1,
  };
  st.s2 = {
    c: p23 > 0 ? -easeInOut(p23) : 1 - easeInOut(p12),
    r: clamp((x - TL.s2[0]) / (TL.s2[1] - TL.s2[0])), exitE: easeInOut(p23),
    opacity: reduced ? p12 : 1,
    seamTop: Math.min(1, (1 - p12) * 5), seamBottom: Math.min(1, p23 * 5),
    live: cinemaVisible && p12 > 0 && p23 < 1,
  };
  st.s3 = {
    c: 1 - easeInOut(p23), r: clamp((x - TL.s3[0]) / (TL.s3[1] - TL.s3[0])), exitE: 0,
    opacity: reduced ? p23 : 1,
    seamTop: Math.min(1, (1 - p23) * 5), seamBottom: 0,
    live: cinemaVisible && p23 > 0,
  };
  const fEnter = clamp((L.vh - finaleTopNow) / L.vh);
  st.s4 = {
    c: 0.3 * (1 - easeInOut(fEnter)),
    r: clamp(-finaleTopNow / Math.max(1, L.finaleH - L.vh)), exitE: 0,
    opacity: 1, seamTop: 0, seamBottom: 0,
    live: finaleVisible,
  };
  if (reduced) {
    for (const k of Object.keys(st)) st[k].c = 0;
    st.s1.live = cinemaVisible && p12 < 1;
    st.s2.seamTop = st.s2.seamBottom = st.s3.seamTop = st.s1.seamBottom = 0;
  }
  return { st, cinemaVisible, finaleVisible, finaleTopNow };
}

function layerTransform(cfg, s, focusPx) {
  const r = reduced ? 0 : s.r;
  let scale = lerp(cfg.s0, cfg.s1, r);
  if (!reduced && cfg.exitScale) scale += cfg.exitScale * s.exitE;
  const ptrX = reduced ? 0 : ptr.x * (cfg.ptr || 0);
  const ptrY = reduced ? 0 : ptr.y * (cfg.ptr || 0) * 0.55;
  const tx = focusPx + (cfg.dx || 0) * L.frameW * r + ptrX;
  const ty = s.c * L.vh * (cfg.speed - 1) + (cfg.dy || 0) * L.frameW * r + ptrY;
  return `translate(-50%, -50%) translate3d(${tx.toFixed(2)}px, ${ty.toFixed(2)}px, 0) scale(${scale.toFixed(4)})`;
}

function focusOffset(focus) {
  if (!L.portrait) return 0;
  const maxPan = Math.max(0, (L.frameW - L.vw) / 2 - 8);
  return clamp((0.5 - focus) * L.frameW, -maxPan, maxPan);
}

const styleCache = new WeakMap();
function setStyle(_unused, el, prop, value) {
  if (!el) return;
  let c = styleCache.get(el);
  if (!c) { c = {}; styleCache.set(el, c); }
  if (c[prop] === value) return;
  c[prop] = value;
  el.style[prop] = value;
}

/* ------------------------------------------------------------------ render loop */
let stageCulled = null;
let cornerOn = null;
let cornerOnPanel = null;
let scrollCamT = -1;

function render() {
  const realY = window.scrollY;
  const x = (sy - L.trackTop) / L.vh;
  const { st, cinemaVisible, finaleVisible, finaleTopNow } = sceneStates(x, realY);

  const cull = !(cinemaVisible || finaleVisible);
  if (cull !== stageCulled) {
    stageCulled = cull;
    dom.stage.classList.toggle('is-culled', cull);
  }

  for (const [id, s] of Object.entries(st)) {
    const sc = dom.scenes[id];
    if (!sc) continue;
    const live = !cull && s.live && s.c > -1 && s.c < 1 && s.opacity > 0;
    if (live !== sc.live) {
      sc.live = live;
      sc.el.classList.toggle('is-live', live);
    }
    if (!live) continue;
    const cfg = SCENES[id];
    const focusPx = focusOffset(cfg.focus);
    setStyle(sc.cache, sc.el, 'transform', `translate3d(0, ${(s.c * L.vh).toFixed(2)}px, 0)`);
    setStyle(sc.cache, sc.el, 'opacity', s.opacity >= 1 ? '' : s.opacity.toFixed(3));
    for (const [name, plane] of Object.entries(sc.layers)) {
      const lc = cfg.layers[name];
      if (lc) setStyle(sc.cache, plane, 'transform', layerTransform(lc, s, focusPx));
    }
    if (sc.seamTop) setStyle(sc.cache, sc.seamTop, 'opacity', s.seamTop.toFixed(3));
    if (sc.seamBottom) setStyle(sc.cache, sc.seamBottom, 'opacity', s.seamBottom.toFixed(3));
  }

  /* cover title: mid-depth drift, fades as the piers push past */
  if (dom.coverTitle && dom.scenes.s1?.live) {
    const s = st.s1;
    const fade = 1 - smooth(0.7, 1.3, x);
    const tScale = reduced ? 1 : lerp(1, 0.965, s.r);
    const ty = reduced ? 0 : s.c * L.vh * 0.16 + ptr.y * 4;
    const tx = reduced ? 0 : ptr.x * 5;
    setStyle(dom.scenes.s1.cache, dom.coverTitle, 'transform',
      `translate(-50%, -50%) translate3d(${tx.toFixed(2)}px, ${ty.toFixed(2)}px, 0) scale(${tScale.toFixed(4)})`);
    setStyle(dom.scenes.s1.cache, dom.coverTitle, 'opacity', fade.toFixed(3));
  }

  /* copy beats */
  for (const [id, b] of Object.entries(dom.beats)) {
    let op;
    let rise;
    if (id === 's4') {
      const enterB = clamp(-finaleTopNow / L.vh);
      const inK = smooth(0.12, 0.48, enterB);
      op = cull ? 0 : inK;
      rise = (1 - inK) * 26;
    } else {
      const w = BEATS[id];
      if (!w) continue;
      const inK = smooth(w.a, w.a + w.f, x);
      const outK = w.b === Infinity ? 0 : smooth(w.b - w.f, w.b, x);
      op = cinemaVisible ? inK * (1 - outK) : 0;
      rise = reduced ? 0 : (1 - inK) * 26 - outK * 26;
    }
    if (reduced) rise = 0;
    const on = op > 0.002;
    if (on !== b.on) {
      b.on = on;
      b.el.classList.toggle('is-on', on);
      b.el.toggleAttribute('inert', !on);
    }
    const interactive = op > 0.6;
    if (interactive !== b.interactive) {
      b.interactive = interactive;
      b.el.classList.toggle('is-interactive', interactive);
    }
    const key = op.toFixed(3) + '|' + rise.toFixed(1);
    if (key !== b.last) {
      b.last = key;
      b.el.style.opacity = op.toFixed(3);
      b.el.style.setProperty('--rise', `${rise.toFixed(1)}px`);
    }
  }

  /* corner header */
  const wantCorner = realY > L.vh * 0.4;
  if (wantCorner !== cornerOn) {
    cornerOn = wantCorner;
    dom.corner.classList.toggle('is-on', wantCorner);
    dom.corner.toggleAttribute('inert', !wantCorner);
  }
  const onPanel = realY + 90 > L.wbFrameTop && realY + 90 < L.finaleTop;
  if (onPanel !== cornerOnPanel) {
    cornerOnPanel = onPanel;
    dom.corner.classList.toggle('on-panel', onPanel);
  }

  /* establishing fly-in for the 3D stage while the workbench arrives */
  if (stage3d && !cameraTouched && !reduced) {
    const t = clamp((L.vh - (L.wbFrameTop - realY)) / L.vh);
    if (t > 0 && t < 1.001 && Math.abs(t - scrollCamT) > 0.002) {
      scrollCamT = t;
      call3D('setScrollCamera', t);
    }
  }
}

function tick() {
  const smoothScroll = !(QA.screenshot || reduced);
  const prevSy = sy;
  if (smoothScroll) {
    const d = syTarget - sy;
    sy = Math.abs(d) < 0.3 ? syTarget : sy + d * 0.16;
  } else {
    sy = syTarget;
  }
  const px = ptr.x;
  const py = ptr.y;
  ptr.x += (ptr.tx - ptr.x) * 0.07;
  ptr.y += (ptr.ty - ptr.y) * 0.07;
  if (Math.abs(ptr.tx - ptr.x) < 0.0005) ptr.x = ptr.tx;
  if (Math.abs(ptr.ty - ptr.y) < 0.0005) ptr.y = ptr.ty;
  if (dirty || sy !== prevSy || ptr.x !== px || ptr.y !== py || Math.abs(window.scrollY - syTarget) > 0.5) {
    syTarget = window.scrollY;
    dirty = false;
    render();
  }
  requestAnimationFrame(tick);
}

/* ------------------------------------------------------------------ actions */
function scrollToY(y) {
  window.scrollTo({ top: y, behavior: reduced || QA.screenshot ? 'auto' : 'smooth' });
}
document.addEventListener('click', (e) => {
  const t = e.target.closest('[data-action]');
  if (!t) return;
  const a = t.dataset.action;
  if (a === 'top') { e.preventDefault(); scrollToY(0); }
  else if (a === 'workbench') { e.preventDefault(); scrollToY(L.wbFrameTop); }
  else if (a === 'receipts') { e.preventDefault(); openReceipts(); }
  else if (a === 'close-receipts') { e.preventDefault(); $('#receipts')?.close(); }
});

/* ------------------------------------------------------------------ receipts dialog */
let receiptsBuilt = false;
const VERDICT_CLASS = { PROMOTED: 'v-promoted', PASS: 'v-pass', FAIL: 'v-fail', RECORDED: 'v-recorded' };
function buildReceipts() {
  const host = $('#rc-scroll');
  if (!host || receiptsBuilt) return;
  receiptsBuilt = true;
  const table = html('table', { class: 'rc-table' }, host);
  const thead = html('thead', {}, table);
  const hr = html('tr', {}, thead);
  for (const h of ['date', 'cycle', 'milestone', 'verdict', 'key result', 'receipt']) html('th', { scope: 'col' }, hr, h);
  for (const g of RECEIPTS) {
    const tb = html('tbody', {}, table);
    const gr = html('tr', { class: 'rc-group' }, tb);
    const gth = html('th', { colspan: 6, scope: 'colgroup' }, gr, g.group);
    if (g.tag) html('span', { class: 'rc-group-tag' }, gth, g.tag);
    for (const [date, cycle, name, verdict, key, file] of g.rows) {
      const tr = html('tr', {}, tb);
      html('td', { class: 'd' }, tr, date);
      html('td', { class: 'd' }, tr, cycle);
      html('td', {}, tr, name);
      const vtd = html('td', {}, tr);
      html('span', { class: `verdict ${VERDICT_CLASS[verdict] || ''}` }, vtd, verdict.toLowerCase());
      html('td', { class: 'm' }, tr, key);
      html('td', { class: 'f' }, tr, file);
    }
  }
}
function openReceipts() {
  const dlg = $('#receipts');
  if (!dlg) return;
  buildReceipts();
  if (typeof dlg.showModal === 'function') dlg.showModal();
  else dlg.setAttribute('open', '');
}
$('#receipts')?.addEventListener('click', (e) => {
  if (e.target === e.currentTarget) e.currentTarget.close();
});

/* ------------------------------------------------------------------ tooltip helper */
function makeTip(host) {
  let tip = $('.tip', host);
  if (!tip) tip = html('div', { class: 'tip', role: 'status' }, host);
  return tip;
}
function placeTip(tip, host, x, y) {
  const w = host.clientWidth;
  const tw = tip.offsetWidth || 200;
  const th = tip.offsetHeight || 80;
  let left = x + 16;
  if (left + tw > w) left = x - tw - 16;
  left = clamp(left, 0, Math.max(0, w - tw));
  let top = y - th - 12;
  if (top < 0) top = y + 16;
  tip.style.left = `${left}px`;
  tip.style.top = `${top}px`;
}

/* ------------------------------------------------------------------ chapter 2: lineage chart */
function renderLineage() {
  const host = $('#lineage-chart');
  if (!host) return;
  const W = Math.max(280, host.clientWidth || 560);
  const narrow = W < 460;
  const H = Math.round(clamp(W * 0.47, 200, Math.min(300, L.vh * 0.34)));
  host.replaceChildren();
  const m = { l: narrow ? 40 : 48, r: narrow ? 8 : 14, t: 18, b: 30 };
  const iw = W - m.l - m.r;
  const ih = H - m.t - m.b;
  const cols = [...YARDSTICK.slice(0, C_STAR + 1), PIMC, ...YARDSTICK.slice(C_STAR + 1)];
  const colOf = (i) => (i <= C_STAR ? i : i + 1); /* YARDSTICK index -> column */
  const P_COL = C_STAR + 1;
  const xAt = (col) => m.l + (col + 0.5) * (iw / cols.length);
  const xY = (i) => xAt(colOf(i));
  const yAt = (elo) => m.t + (1 - (elo + 600) / 900) * ih;
  const root = svg('svg', { viewBox: `0 0 ${W} ${H}`, width: W, height: H, role: 'img', 'aria-label': 'Elo against Ditto 5.2 for each pure Ditto 6 checkpoint, field and direct mirror' }, host);

  for (const v of [-600, -400, -200, 0, 200]) {
    svg('line', { x1: m.l, x2: W - m.r, y1: yAt(v), y2: yAt(v), class: v === 0 ? 'ref-line' : 'grid-line' }, root);
    svg('text', { x: m.l - 8, y: yAt(v) + 3.5, 'text-anchor': 'end', class: 'ax-label' }, root, v > 0 ? `+${v}` : `${v}`);
  }
  svg('text', { x: xAt(1) - 14, y: yAt(0) + 15, 'text-anchor': 'start', class: 'ref-label' }, root, 'parity with Ditto 5.2');
  const showLabel = (i) => !narrow || i === 0 || i >= 4;
  cols.forEach((c, i) => {
    if (!showLabel(i)) return;
    svg('text', { x: xAt(i), y: H - 9, 'text-anchor': 'middle', class: `ax-label${i >= C_STAR ? ' is-strong' : ''}`, 'font-size': narrow ? 9 : 11 }, root, c.short);
  });

  const ci = (arr) => [eloFromPct(arr[1]), eloFromPct(arr[2])];
  /* whiskers */
  YARDSTICK.forEach((c, i) => {
    const [fl, fh] = ci(c.field);
    const [ml, mh] = ci(c.mirror);
    svg('line', { x1: xY(i) - 4, x2: xY(i) - 4, y1: yAt(fl), y2: yAt(fh), stroke: MED, 'stroke-width': 1.5, opacity: 0.6 }, root);
    svg('line', { x1: xY(i) + 4, x2: xY(i) + 4, y1: yAt(ml), y2: yAt(mh), stroke: MIRROR_TINT, 'stroke-width': 1.25, opacity: 0.55 }, root);
  });
  const [pl, ph] = ci(PIMC.mirror);
  svg('line', { x1: xAt(P_COL), x2: xAt(P_COL), y1: yAt(pl), y2: yAt(ph), stroke: MIRROR_TINT, 'stroke-width': 1.25, opacity: 0.55 }, root);

  /* series */
  const path = (key, dx) => YARDSTICK.map((c, i) => `${i ? 'L' : 'M'}${(xY(i) + dx).toFixed(1)},${yAt(c[key]).toFixed(1)}`).join('');
  svg('path', { d: path('fieldElo', -4), fill: 'none', stroke: MED, 'stroke-width': 2.5, 'stroke-linejoin': 'round' }, root);
  svg('path', { d: path('mirrorElo', 4), fill: 'none', stroke: MIRROR_TINT, 'stroke-width': 1.6, 'stroke-linejoin': 'round' }, root);

  /* search jump: dotted arc from greedy Spec-C* mirror to + CRN-PIMC */
  const x5 = xY(C_STAR) + 4;
  const y5 = yAt(YARDSTICK[C_STAR].mirrorElo);
  const x6 = xAt(P_COL);
  const y6 = yAt(PIMC.mirrorElo);
  svg('path', { d: `M${x5},${y5} C${x5 + (x6 - x5) * 0.45},${y5} ${x6 - 10},${y6 + (y5 - y6) * 0.5} ${x6},${y6 + 9}`, fill: 'none', stroke: INK, 'stroke-width': 1.25, 'stroke-dasharray': '1.5 4', 'stroke-linecap': 'round' }, root);
  svg('text', { x: x6 - 13, y: y6 + 4, 'text-anchor': 'end', class: 'ax-label is-strong', 'font-size': narrow ? 9.5 : 11 }, root, '+81.5');

  YARDSTICK.forEach((c, i) => {
    svg('circle', { cx: xY(i) - 4, cy: yAt(c.fieldElo), r: 4.5, fill: MED, stroke: OB, 'stroke-width': 1.5 }, root);
    svg('circle', { cx: xY(i) + 4, cy: yAt(c.mirrorElo), r: 4, fill: OB, stroke: MIRROR_TINT, 'stroke-width': 2 }, root);
  });
  svg('circle', { cx: x6, cy: y6, r: 8.5, fill: 'none', stroke: INK, 'stroke-width': 1, 'stroke-dasharray': '1.5 2.5' }, root);
  svg('circle', { cx: x6, cy: y6, r: 4.5, fill: OB, stroke: MIRROR_TINT, 'stroke-width': 2.2 }, root);

  /* direct labels: first and last of each series */
  const lab = (x, y, t, anchor = 'middle') => svg('text', { x, y, 'text-anchor': anchor, class: 'ax-label is-strong', 'font-size': narrow ? 9.5 : 11 }, root, t);
  const D_L = YARDSTICK.length - 1;
  lab(xY(0) + 12, yAt(YARDSTICK[0].mirrorElo) + 4, '-488.8', 'start');
  lab(xY(0) - 4, yAt(YARDSTICK[0].fieldElo) + 18, '-42.9');
  lab(xY(C_STAR) - 4, yAt(YARDSTICK[C_STAR].fieldElo) - 11, '+133.7');
  lab(xY(C_STAR) + 4, yAt(YARDSTICK[C_STAR].mirrorElo) + 20, '-130.7');
  lab(x6, y6 - 15, '-49.2');
  lab(xY(D_L) - 4, yAt(YARDSTICK[D_L].fieldElo) - 11, '+243.1');
  lab(xY(D_L) + 4, yAt(YARDSTICK[D_L].mirrorElo) + 20, '+10.9');

  /* hover + keyboard targets */
  const tip = makeTip(host);
  const show = (c, kind, cx, cy) => {
    tip.replaceChildren();
    html('strong', {}, tip, c.label);
    const rows = [];
    if (kind === 'field') rows.push(['70/30 field', `${c.field[0].toFixed(2)}%`], ['95% CI', `[${c.field[1].toFixed(2)}, ${c.field[2].toFixed(2)}]`], ['Elo', signed(c.fieldElo)]);
    else rows.push(['direct mirror', `${c.mirror[0].toFixed(2)}%`], ['95% CI', `[${c.mirror[1].toFixed(2)}, ${c.mirror[2].toFixed(2)}]`], ['Elo', signed(c.mirrorElo)]);
    if (c === PIMC) rows.push(['vs greedy Spec-C*', `+${PIMC.gain} Elo`]);
    for (const [k, v] of rows) {
      const r = html('div', { class: 'tip-row' }, tip);
      html('span', {}, r, k);
      html('span', {}, r, v);
    }
    html('div', { class: 'tip-tag' }, tip, 'Ditto 5.2: post-hoc eval-only yardstick');
    tip.classList.add('is-on');
    placeTip(tip, host, cx, cy);
  };
  const hide = () => tip.classList.remove('is-on');
  const target = (c, kind, cx, cy, label) => {
    const h = svg('circle', { cx, cy, r: 13, class: 'hit', tabindex: 0, role: 'button', 'aria-label': label }, root);
    h.addEventListener('pointerenter', () => show(c, kind, cx, cy));
    h.addEventListener('pointerleave', hide);
    h.addEventListener('focus', () => show(c, kind, cx, cy));
    h.addEventListener('blur', hide);
  };
  YARDSTICK.forEach((c, i) => {
    target(c, 'field', xY(i) - 4, yAt(c.fieldElo), `${c.label}, 70/30 field ${c.field[0]}%, Elo ${signed(c.fieldElo)}`);
    target(c, 'mirror', xY(i) + 4, yAt(c.mirrorElo), `${c.label}, direct mirror ${c.mirror[0]}%, Elo ${signed(c.mirrorElo)}`);
  });
  target(PIMC, 'mirror', x6, y6, `${PIMC.label}, direct mirror ${PIMC.mirror[0]}%, ${signed(PIMC.mirrorElo)} Elo, +81.5 over greedy`);
}

/* ------------------------------------------------------------------ chapter 3: anatomy bars */
function renderAnatomy() {
  const host = $('#anatomy');
  if (!host || host.childElementCount) return;
  const maxTotal = Math.max(...ANATOMY.map((a) => a.total));
  for (const a of ANATOMY) {
    const other = +(a.total - a.body - a.embed).toFixed(2);
    const pct = (v) => ((v / a.total) * 100).toFixed(1);
    const row = html('div', { class: 'anat-row' }, host);
    const title = html('div', { class: 'anat-title' }, row);
    html('strong', {}, title, a.name);
    html('span', { class: 'num' }, title, `${a.total.toFixed(2)}M parameters`);
    const track = html('div', { class: 'anat-track', role: 'img', 'aria-label': `${a.name}: transformer body ${a.body}M (${pct(a.body)}%), embeddings ${a.embed}M (${pct(a.embed)}%), frontend and heads ${other}M (${pct(other)}%)` }, row);
    const bar = html('div', { class: 'anat-bar' }, track);
    bar.style.width = `${((a.total / maxTotal) * 100).toFixed(2)}%`;
    const seg = (cls, v) => {
      const s = html('span', { class: cls }, bar);
      s.style.width = `${pct(v)}%`;
    };
    seg(a.cls, a.body);
    seg('seg-embed', a.embed);
    seg('seg-other', other);
    const lg = html('div', { class: 'anat-legend' }, row);
    const item = (cls, label, v) => {
      const s = html('span', {}, lg);
      html('i', { class: cls }, s);
      s.append(`${label} `);
      html('b', {}, s, `${v}M ${pct(v)}%`);
    };
    item(a.cls, 'body', a.body.toFixed(2));
    item('seg-embed', 'embeddings', a.embed.toFixed(2));
    item('seg-other', 'frontend + heads', other.toFixed(2));
  }
  html('p', { class: 'anat-punch' }, host, 'body 2.63M → 10.65M = 4.04×. embeddings 5.71M → 7.61M = 1.33×.');
}

/* ------------------------------------------------------------------ segmented controls */
function initSeg(name, onChange) {
  const group = $(`[data-seg="${name}"]`);
  if (!group) return;
  const buttons = $$('button', group);
  const select = (btn, focus = false) => {
    if (!btn || btn.disabled) return;
    for (const b of buttons) {
      const on = b === btn;
      b.setAttribute('aria-checked', String(on));
      b.tabIndex = on ? 0 : -1;
    }
    if (focus) btn.focus();
    onChange(btn.dataset.value);
  };
  for (const b of buttons) {
    b.tabIndex = b.getAttribute('aria-checked') === 'true' ? 0 : -1;
    b.addEventListener('click', () => select(b));
    b.addEventListener('keydown', (e) => {
      const i = buttons.indexOf(b);
      let n = null;
      if (e.key === 'ArrowRight' || e.key === 'ArrowDown') n = buttons[(i + 1) % buttons.length];
      if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') n = buttons[(i - 1 + buttons.length) % buttons.length];
      if (n) { e.preventDefault(); select(n, true); }
    });
  }
}

/* ------------------------------------------------------------------ chapter 4: 3D workbench */
let stage3d = null;
let stage3dPromise = null;
let cameraTouched = false;
const U_MAX = 240;
const wb = { mode: 'side-by-side', camera: 'scale-compare', u: U_MAX };
const staticMotion = () => reduced || QA.screenshot;

function call3D(name, ...args) {
  if (!stage3d || typeof stage3d[name] !== 'function') return undefined;
  try { return stage3d[name](...args); } catch { return undefined; }
}

const fmtParams = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : `${n}`);
/* block inspector pill: model · part · params (share), detail on a second line */
function onHoverBlock(info) {
  const el = $('#wb-hover');
  if (!el) return;
  if (!info || typeof info !== 'object') {
    el.hidden = true;
    el.replaceChildren();
    return;
  }
  el.replaceChildren();
  const line = html('span', { class: 'hv-line' }, el);
  const large = /large/i.test(info.model) && !/→/.test(info.model);
  html('i', { class: `hv-mark ${/→/.test(info.model) ? 'hv-morph' : large ? 'hv-large' : 'hv-med'}`, 'aria-hidden': 'true' }, line);
  html('strong', {}, line, info.model);
  line.append(` · ${info.part} · `);
  html('b', { class: 'num' }, line, `${fmtParams(info.params)} (${Number(info.pct).toFixed(2)}%)`);
  if (info.detail) html('span', { class: 'hv-detail' }, el, info.detail);
  el.hidden = false;
}

function renderFallback3D(reason) {
  const host = $('#wb-fallback');
  const canvasHost = $('#stage3d');
  $('#wb-loading')?.classList.add('is-done');
  if (!host || host.childElementCount) { if (host) host.hidden = false; return; }
  if (canvasHost) canvasHost.hidden = true;
  host.hidden = false;
  const W = 760;
  const H = 420;
  const s = svg('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': 'flat elevation of Med (4 layers, 256 wide) and Large (6 layers, 384 wide)' }, host);
  const defs = svg('defs', {}, s);
  const pat = svg('pattern', { id: 'fb-hatch', width: 7, height: 7, patternUnits: 'userSpaceOnUse', patternTransform: 'rotate(45)' }, defs);
  svg('rect', { width: 7, height: 7, fill: LARGE }, pat);
  svg('line', { x1: 0, y1: 0, x2: 0, y2: 7, stroke: '#8A6F14', 'stroke-width': 2.2 }, pat);
  const base = 330;
  const tierH = 34;
  const gap = 9;
  const stack = (cx, n, w, fill, label, sub, marker) => {
    for (let i = 0; i < n; i += 1) {
      const y = base - (i + 1) * tierH - i * gap;
      svg('rect', { x: cx - w / 2, y, width: w, height: tierH, rx: 4, fill, stroke: INK, 'stroke-opacity': 0.25 }, s);
      svg('rect', { x: cx - w / 2, y, width: w, height: 2.5, fill: INK, opacity: 0.35 }, s);
    }
    if (marker === 'circle') svg('circle', { cx: cx - 60, cy: base + 30, r: 6, fill: MED }, s);
    else svg('rect', { x: cx - 66, y: base + 24, width: 12, height: 12, fill: LARGE }, s);
    svg('text', { x: cx - 46, y: base + 35, fill: INK, 'font-family': 'Allo, sans-serif', 'font-size': 18, 'font-weight': 640 }, s, label);
    svg('text', { x: cx - 66, y: base + 58, class: 'fb-note' }, s, sub);
  };
  stack(220, 4, 256 * 0.62, MED, 'Med', '4L · 256d · body 2.63M', 'circle');
  stack(520, 6, 384 * 0.62, 'url(#fb-hatch)', 'Large', '6L · 384d · body 10.65M', 'square');
  svg('line', { x1: 40, x2: W - 40, y1: base + 0.5, y2: base + 0.5, stroke: SLATE, 'stroke-opacity': 0.4 }, s);
  svg('text', { x: W / 2, y: H - 6, 'text-anchor': 'middle', class: 'fb-note' }, s, reason === 'webgl' ? 'WebGL is unavailable here, so this is a flat elevation drawn to scale' : '3D stage unavailable right now, so this is a flat elevation drawn to scale');
}

function applyWorkbenchState() {
  call3D('setMode', wb.mode);
  if (wb.mode === 'morph') morphUI.enter();
  call3D('setCameraPreset', wb.camera);
  call3D('setUpdate', wb.u);
  call3D('setReducedMotion', reduced);
}

function init3D() {
  if (stage3dPromise) return stage3dPromise;
  stage3dPromise = (async () => {
    const container = $('#stage3d');
    if (!container) return false;
    let mod = null;
    try { mod = await import('./scene3d.js'); } catch { mod = null; }
    const create = mod && (mod.createDitto3DStage || mod.default?.createDitto3DStage || (typeof mod.default === 'function' ? mod.default : null));
    if (typeof create !== 'function') { renderFallback3D('module'); return false; }
    /* scene3d paints its own 2D canvas fallback immediately and upgrades to WebGL
       asynchronously (exposed as api.ready); onReady is honoured if a future version calls it.
       isWebGL() is therefore only meaningful after ready settles, and false there still means
       a working 2D stage, so our own SVG elevation is reserved for create() failing outright. */
    let readyCb = null;
    const readySignal = new Promise((r) => { readyCb = r; });
    let api = null;
    try {
      api = await create(container, {
        onHoverBlock,
        onMorphUpdate: (info) => morphUI.sync(info),
        onReady: () => readyCb?.(true),
        reducedMotion: reduced,
        mode: wb.mode,
        cameraPreset: wb.camera,
        update: wb.u,
      });
    } catch {
      api = null;
    }
    if (!api || typeof api !== 'object') { renderFallback3D('module'); return false; }
    stage3d = api;
    applyWorkbenchState();
    const ready = api.ready && typeof api.ready.then === 'function' ? api.ready : null;
    await withTimeout(Promise.race([readySignal, ready || wait(QA.screenshot ? 2500 : 600)]), QA.screenshot ? 9000 : 12000);
    applyWorkbenchState();
    call3D('resize');
    $('#wb-loading')?.classList.add('is-done');
    container.dataset.renderer = call3D('isWebGL') ? 'webgl' : 'canvas2d';
    return true;
  })();
  return stage3dPromise;
}

/* morph mode: a 0.00 Med -> 1.00 Large scrubber + play/pause driving stage.setMorph / setMorphAuto */
const morphUI = {
  row: null, range: null, play: null, tLabel: null, readout: null, auto: false,
  init() {
    this.row = $('#morph-row');
    this.range = $('#morph');
    this.play = $('#morph-play');
    this.tLabel = $('#morph-t');
    this.readout = $('#morph-readout');
    this.range?.addEventListener('input', () => {
      const t = Number(this.range.value) / 1000;
      this.setAuto(false);
      this.paint(t);
      call3D('setMorph', t);
    });
    this.play?.addEventListener('click', () => {
      const next = !this.auto;
      if (next && Number(this.range?.value) >= 1000) call3D('setMorph', 0);
      this.setAuto(next);
    });
  },
  setAuto(flag) {
    this.auto = Boolean(flag) && !staticMotion();
    call3D('setMorphAuto', this.auto);
    this.play?.setAttribute('aria-pressed', String(this.auto));
    this.play?.setAttribute('aria-label', this.auto ? 'pause the morph' : 'play the Med to Large morph');
  },
  enter() {
    if (staticMotion()) {
      call3D('setMorph', 1);
      this.paint(1);
      this.setAuto(false);
    } else {
      this.setAuto(true);
    }
  },
  paint(t) {
    if (!this.range) return;
    this.range.value = String(Math.round(t * 1000));
    this.range.style.setProperty('--fill', `${(t * 100).toFixed(1)}%`);
    const end = t < 0.005 ? ', Med' : t > 0.995 ? ', Large' : '';
    this.range.setAttribute('aria-valuetext', `morph ${t.toFixed(2)}${end}`);
    if (this.tLabel) this.tLabel.textContent = t.toFixed(2);
  },
  sync(info) {
    if (!info || !this.readout) return;
    this.paint(info.t);
    if (info.auto !== this.auto && !staticMotion()) {
      this.auto = info.auto;
      this.play?.setAttribute('aria-pressed', String(this.auto));
    }
    const L = Math.abs(info.L - Math.round(info.L)) < 0.02 ? String(Math.round(info.L)) : info.L.toFixed(1);
    this.readout.replaceChildren(`L ${L} · d ${Math.round(info.d)} · body `);
    html('b', {}, this.readout, `${fmtParams(info.body)} = ${info.bodyRatio.toFixed(2)}× Med`);
    this.readout.append(` · ${info.bodyPct.toFixed(1)}% of ${fmtParams(info.total)}`);
  },
};

function initWorkbench() {
  morphUI.init();
  initSeg('mode', (v) => {
    wb.mode = v;
    call3D('setMode', v);
    const morph = v === 'morph';
    const title = $('#wb-title');
    if (title) title.textContent = morph ? 'Med, growing into Large' : 'Med and Large, side by side';
    $('#morph-row').hidden = !morph;
    $('#update-row').hidden = morph;
    if (morph) morphUI.enter();
    else morphUI.setAuto(false);
  });
  initSeg('camera', (v) => { wb.camera = v; cameraTouched = true; call3D('setCameraPreset', v); });
  const canvasHost = $('#stage3d');
  canvasHost?.addEventListener('pointerdown', () => { cameraTouched = true; }, { passive: true });

  const range = $('#scrub');
  const play = $('#scrub-play');
  const uLabel = $('#scrub-u');
  const readout = $('#scrub-readout');
  let playing = false;
  let lastStep = 0;

  const setU = (u, from = 'user') => {
    const next = clamp(Math.round(u), 1, U_MAX);
    const changed = next !== wb.u;
    wb.u = next;
    if (range && from !== 'range') range.value = String(wb.u);
    if (range) {
      range.style.setProperty('--fill', `${(((wb.u - 1) / (U_MAX - 1)) * 100).toFixed(2)}%`);
      range.setAttribute('aria-valuetext', `update ${wb.u}`);
    }
    if (uLabel) uLabel.textContent = `u${String(wb.u).padStart(3, '0')}`;
    if (readout) {
      /* per-update telemetry: exactly what the monoliths react to */
      const lg = PER_UPDATE.specDLarge.find((r) => r.u === wb.u);
      const dm = PER_UPDATE.specDMed.find((r) => r.u === wb.u);
      readout.replaceChildren('anc ');
      if (lg) { readout.append('Large '); html('b', {}, readout, `${(lg.anc * 100).toFixed(1)}%`); }
      if (lg && dm) readout.append(' vs ');
      if (dm) { readout.append('Med control '); html('b', {}, readout, `${(dm.anc * 100).toFixed(1)}%`); }
      readout.append(' per-update');
    }
    if (changed || from === 'init') call3D('setUpdate', wb.u);
    /* the divergence observatory follows the workbench (its own scrubs come back as 'manim') */
    if (from !== 'manim' && from !== 'init') manim.divergence?.setUpdate(wb.u);
  };
  initWorkbench.setU = setU;
  const stop = () => {
    playing = false;
    play?.setAttribute('aria-pressed', 'false');
    play?.setAttribute('aria-label', `play updates 1 to ${U_MAX}`);
  };
  const step = (t) => {
    if (!playing) return;
    if (t - lastStep > (reduced ? 160 : 40)) {
      lastStep = t;
      if (wb.u >= U_MAX) { stop(); return; }
      setU(wb.u + 1, 'play');
    }
    requestAnimationFrame(step);
  };
  range?.addEventListener('input', () => { stop(); setU(Number(range.value), 'range'); });
  play?.addEventListener('click', () => {
    if (playing) { stop(); return; }
    playing = true;
    if (wb.u >= U_MAX) setU(1, 'play');
    play.setAttribute('aria-pressed', 'true');
    play.setAttribute('aria-label', 'pause');
    requestAnimationFrame(step);
  });
  setU(U_MAX, 'init');

  if (QA.screenshot) {
    init3D();
  } else if ('IntersectionObserver' in window && dom.workbench) {
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) { io.disconnect(); init3D(); }
    }, { rootMargin: '80% 0px 80% 0px' });
    io.observe(dom.workbench);
  } else {
    init3D();
  }
}

/* ------------------------------------------------------------------ manim3b1b sections */
const manim = { proof: null, divergence: null, league: null };
function mountManim() {
  const still = staticMotion();
  const mount = (key, sel, fn, opts) => {
    const host = $(sel);
    if (!host || manim[key]) return;
    try { manim[key] = fn(host, opts); } catch (err) { host.textContent = 'this figure failed to load.'; console.warn(err); }
  };
  mount('proof', '#manim-proof', mountManimScalingProof, { reducedMotion: still });
  mount('divergence', '#manim-divergence', mountManimDivergenceCurves, {
    reducedMotion: still,
    autoplay: !still,
    initialUpdate: still ? U_MAX : undefined,
    onUpdateChange: (u) => initWorkbench.setU?.(u, 'manim'),
  });
  mount('league', '#manim-league', mountManimLeagueOrbit, {
    reducedMotion: still,
    hardware: { large: 'Colab L4', med: 'RTX 3080' },
  });
  /* phones pan the orbit diagram (only the svg) sideways, starting centred on the challengers */
  const orbit = $('#manim-league .m3b-orbit-grid svg');
  if (orbit) {
    const pan = html('div', { class: 'orbit-pan' });
    orbit.before(pan);
    pan.append(orbit);
    if (pan.scrollWidth > pan.clientWidth) pan.scrollLeft = (pan.scrollWidth - pan.clientWidth) / 2;
  }
}

/* ------------------------------------------------------------------ QA text boxes */
function effectiveOpacity(el) {
  let cur = el;
  let op = 1;
  while (cur && cur.nodeType === 1) {
    const cs = getComputedStyle(cur);
    if (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse') return 0;
    op *= parseFloat(cs.opacity || '1');
    if (op <= 0) return 0;
    cur = cur.parentElement;
  }
  return op;
}
function collectQATextBoxes() {
  const sel = 'h1, h2, h3, h4, p, a, button, li, dt, dd, th, td, label, output, figcaption, .cover-title, .brand-mark, [data-qa-text]';
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const boxes = [];
  const cornerRect = dom.corner.classList.contains('is-on') ? dom.corner.getBoundingClientRect() : null;
  for (const el of document.querySelectorAll(sel)) {
    if (el.closest('dialog:not([open])') || el.closest('svg') || el.closest('.tip')) continue;
    const text = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const direct = Array.from(el.childNodes).some((n) => n.nodeType === Node.TEXT_NODE && n.textContent.trim());
    if (!direct && el.querySelector(sel) && !el.hasAttribute('data-qa-text')) continue;
    const op = effectiveOpacity(el);
    if (op < 0.25) continue;
    let r = el.getBoundingClientRect();
    const csBox = getComputedStyle(el);
    let solidFill = false;
    /* opaque pills: inset past the rounded corners so the outer page background does not
       leak into the sample; the padded fill around the text is still measured */
    const bgAlpha = (() => {
      const mm = csBox.backgroundColor.match(/rgba?\(([^)]+)\)/);
      if (!mm) return 0;
      const parts = mm[1].split(',').map((s) => parseFloat(s));
      return parts.length > 3 ? parts[3] : 1;
    })();
    if (bgAlpha > 0.9 && r.height > 0) {
      const rad = Math.min(parseFloat(csBox.borderTopLeftRadius) || 0, r.height / 2);
      const ix = Math.min(rad * 0.8, r.width / 4);
      /* at 0.8r horizontal / 2px vertical inset every sampled pixel stays inside the rounded fill */
      r = { left: r.left + ix, right: r.right - ix, top: r.top + 2, bottom: r.bottom - 2, width: r.width - 2 * ix, height: r.height - 4 };
      solidFill = true;
    } else if (el.matches('th')) {
      r = { left: r.left, right: r.right, top: r.top, bottom: r.bottom - 5, width: r.width, height: r.height - 5 };
    }
    /* text sliding under the corner-header scrim is occluded, not low-contrast copy */
    if (cornerRect && !dom.corner.contains(el) && r.top < cornerRect.bottom + 44) continue;
    /* text cropped by the viewport edge cannot be audited (half a glyph row is not a contrast sample) */
    if (r.width < 4 || r.height < 4 || r.left < -1 || r.right > vw + 1 || r.top < -1 || r.bottom > vh + 1) continue;
    const cs = csBox;
    const x0 = Math.max(0, Math.round(r.left));
    const y0 = Math.max(0, Math.round(r.top));
    const x1 = Math.min(vw, Math.round(r.right));
    const y1 = Math.min(vh, Math.round(r.bottom));
    if (x1 - x0 < 4 || y1 - y0 < 4) continue;
    boxes.push({
      label: el.getAttribute('data-qa-label') || `${el.tagName.toLowerCase()}: ${text.slice(0, 36)}`,
      color: cs.color,
      opacity: Number(op.toFixed(3)),
      fontSize: parseFloat(cs.fontSize || '16'),
      fontWeight: parseInt(cs.fontWeight || '400', 10) || 400,
      x0, y0, x1, y1,
      /* bg_std flags text crossing photographic edges; an opaque fill we paint cannot, and dark
         glyph anti-aliasing on it inflates std. ratio checks (median, p15, cells, last line) still apply */
      ...(solidFill ? { allowBusyBg: true } : {}),
    });
  }
  window.__QA_TEXT_BOXES__ = boxes;
  return boxes;
}
window.__QA_COLLECT__ = collectQATextBoxes;

/* ------------------------------------------------------------------ resize */
let resizeT = 0;
function onResize() {
  measure();
  clearTimeout(resizeT);
  resizeT = setTimeout(() => {
    measure();
    renderLineage();
    call3D('resize');
  }, 120);
}
window.addEventListener('resize', onResize);
if ('ResizeObserver' in window) {
  let lastH = 0;
  new ResizeObserver(() => {
    const h = document.documentElement.scrollHeight;
    if (h !== lastH) { lastH = h; measure(); }
  }).observe(document.body);
  const c = $('#stage3d');
  if (c) new ResizeObserver(() => call3D('resize')).observe(c);
  /* the control dock wraps at narrower widths: the canvas + rail clear its real height, not a guess */
  const dock = $('.wb-controls');
  if (dock && dom.wbFrame) {
    new ResizeObserver(() => {
      dom.wbFrame.style.setProperty('--wb-ctrl-h', `${Math.ceil(dock.offsetHeight)}px`);
    }).observe(dock);
  }
}

/* ------------------------------------------------------------------ boot */
async function boot() {
  measure();
  renderAnatomy();
  renderLineage();
  initWorkbench();
  mountManim();
  render();
  requestAnimationFrame(tick);

  /* beat-0 loader: wait for the cover planes (load, error or timeout) */
  const coverImgs = $$('#s1 .plane img');
  withTimeout(Promise.all(coverImgs.map((i) => settleImage(i, 9000))), 9500).then(() => {
    dom.loader?.classList.add('is-done');
    for (const img of $$('.plane img')) if (img.complete && img.naturalWidth > 0 && img.decode) img.decode().catch(() => {});
  });

  if (document.fonts?.ready) await withTimeout(document.fonts.ready, 5000);
  measure();
  renderLineage();

  if (QA.p !== null) {
    measure();
    const y = Math.round(QA.p * L.docMax);
    window.scrollTo(0, y);
    syTarget = sy = window.scrollY;
    dirty = true;
    render();
  }

  if (QA.screenshot) {
    render();
    const visible = $$('.scene.is-live .plane:not(.is-missing) img');
    await withTimeout(Promise.all(visible.map((i) => settleImage(i, 14000))), 15000);
    await withTimeout(init3D(), 9000);
    if (QA.p !== null) {
      measure();
      window.scrollTo(0, Math.round(QA.p * L.docMax));
      syTarget = sy = window.scrollY;
    }
    dirty = true;
    render();
  } else {
    await withTimeout(Promise.all($$('.scene.is-live .plane img').map((i) => settleImage(i, 12000))), 12500);
  }
  await raf();
  await raf();
  collectQATextBoxes();
  document.body.id = 'screenshot-ready';
}

boot().catch(() => {
  document.body.id = 'screenshot-ready';
});
