// manim3b1b.js — 3Blue1Brown-style math visuals for the Ditto 6 explainer.
// Every number rendered here is read from ./data.js (or derived from it with the arithmetic shown on screen).
// Pure vanilla ES module: SVG + DOM, no dependencies.
import * as D from "./data.js";

const { ARCH_SPECS, LINEAGE_MILESTONES, PER_UPDATE, ROLLING_CURVES, CURVE_SOURCES } = D;

export const MANIM_PALETTE = Object.freeze({
  cobalt: "#4F8BE8", // Med: solid line, circle markers
  gold: "#F5D04C", // Large: dashed thick luminous line, square markers
  slate: "#94A3B8", // secondary control (Spec-D Med u001-u027): dotted line, triangle markers
  chalk: "#EDF2F8", // math annotations, brackets
  obsidian: "#070A0F",
  panel: "#0D131D",
  basalt: "#3A4352",
});
const P = MANIM_PALETTE;

/* ----------------------------------------------------------------- helpers */

const NS = "http://www.w3.org/2000/svg";
let uidCounter = 0;
const uid = (p) => `m3b-${p}-${++uidCounter}`;

function s(tag, attrs = {}, parent, text) {
  const el = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v != null) el.setAttribute(k, String(v));
  if (text != null) el.textContent = text;
  if (parent) parent.appendChild(el);
  return el;
}

function h(tag, attrs = {}, parent, text) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null) continue;
    if (k === "class") el.className = v;
    else el.setAttribute(k, String(v));
  }
  if (text != null) el.textContent = text;
  if (parent) parent.appendChild(el);
  return el;
}

/** Inline rich text: parts are strings or [className, text]. */
function rich(parent, parts) {
  for (const part of parts) {
    if (typeof part === "string") parent.appendChild(document.createTextNode(part));
    else h("span", { class: part[0] }, parent, part[1]);
  }
  return parent;
}

const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const lerp = (a, b, t) => a + (b - a) * t;
const smoother = (t) => t * t * t * (t * (t * 6 - 15) + 10); // manim-like "smooth" rate function
const fmtInt = (n) => n.toLocaleString("en-US");
const fmtM = (n) => `${(n / 1e6).toFixed(2)}M`;
const pct100 = (v, d = 2) => `${Number(v).toFixed(d)}%`; // value already in percent units
const pctFrac = (v, d = 2) => `${(v * 100).toFixed(d)}%`; // value is a fraction
const signed = (v, d = 1) => `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(d)}`;

function lerpColor(a, b, t) {
  const pa = [1, 3, 5].map((i) => parseInt(a.slice(i, i + 2), 16));
  const pb = [1, 3, 5].map((i) => parseInt(b.slice(i, i + 2), 16));
  return `#${pa.map((v, i) => Math.round(lerp(v, pb[i], t)).toString(16).padStart(2, "0")).join("")}`;
}

function prefersReducedMotion() {
  return typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function assertContainer(container, fn) {
  if (!container || typeof container.appendChild !== "function") {
    throw new TypeError(`${fn}: container must be a DOM element`);
  }
}

function tween({ from, to, duration, ease = (k) => k, onFrame, onDone }) {
  let raf = 0;
  let start = null;
  const step = (ts) => {
    if (start == null) start = ts;
    const k = duration > 0 ? clamp((ts - start) / duration, 0, 1) : 1;
    onFrame(lerp(from, to, ease(k)));
    if (k < 1) raf = requestAnimationFrame(step);
    else onDone?.();
  };
  raf = requestAnimationFrame(step);
  return () => cancelAnimationFrame(raf);
}

function niceTicks(min, max, count = 5) {
  const step0 = (max - min) / count;
  const mag = 10 ** Math.floor(Math.log10(step0));
  const r = step0 / mag;
  const step = (r < 1.5 ? 1 : r < 3 ? 2 : r < 7 ? 5 : 10) * mag;
  const ticks = [];
  for (let v = Math.ceil(min / step) * step; v <= max + step * 1e-9; v += step) ticks.push(+v.toFixed(12));
  return { ticks, step };
}

const decimalsForStep = (step) => Math.max(0, -Math.floor(Math.log10(step) + 1e-9));

function tagChip(parent, kind, text) {
  const chip = h("div", { class: "m3b-tag" }, parent);
  h("span", { class: "m3b-tag-kind" }, chip, kind);
  if (text) h("span", { class: "m3b-tag-text" }, chip, text);
  return chip;
}

function drawMarker(parent, shape, x, y, r, attrs = {}) {
  if (shape === "circle") return s("circle", { cx: x, cy: y, r, ...attrs }, parent);
  if (shape === "square") return s("rect", { x: x - r, y: y - r, width: 2 * r, height: 2 * r, ...attrs }, parent);
  if (shape === "diamond") {
    return s("path", { d: `M${x} ${y - r * 1.3}L${x + r * 1.3} ${y}L${x} ${y + r * 1.3}L${x - r * 1.3} ${y}Z`, ...attrs }, parent);
  }
  // triangle
  return s("path", { d: `M${x} ${y - r * 1.2}L${x + r * 1.1} ${y + r * 0.8}L${x - r * 1.1} ${y + r * 0.8}Z`, ...attrs }, parent);
}

function svgDefs(svg) {
  const defs = s("defs", {}, svg);
  const ids = { hatch: uid("hatch"), dots: uid("dots"), cross: uid("cross"), glow: uid("glow"), arrow: uid("arrow"), arrowMuted: uid("arrowm") };
  const hatch = s("pattern", { id: ids.hatch, width: 7, height: 7, patternUnits: "userSpaceOnUse", patternTransform: "rotate(45)" }, defs);
  s("line", { x1: 0, y1: 0, x2: 0, y2: 7, stroke: P.chalk, "stroke-opacity": 0.22, "stroke-width": 1.4 }, hatch);
  const dots = s("pattern", { id: ids.dots, width: 6, height: 6, patternUnits: "userSpaceOnUse" }, defs);
  s("circle", { cx: 3, cy: 3, r: 1, fill: P.chalk, "fill-opacity": 0.28 }, dots);
  const cross = s("pattern", { id: ids.cross, width: 6, height: 6, patternUnits: "userSpaceOnUse" }, defs);
  s("path", { d: "M0 0L6 6M6 0L0 6", stroke: P.obsidian, "stroke-opacity": 0.5, "stroke-width": 1 }, cross);
  const glow = s("filter", { id: ids.glow, x: "-50%", y: "-50%", width: "200%", height: "200%" }, defs);
  s("feGaussianBlur", { stdDeviation: 3.2, result: "b" }, glow);
  const merge = s("feMerge", {}, glow);
  s("feMergeNode", { in: "b" }, merge);
  s("feMergeNode", { in: "SourceGraphic" }, merge);
  for (const [id, color] of [[ids.arrow, P.chalk], [ids.arrowMuted, P.slate]]) {
    const m = s("marker", { id, viewBox: "0 0 10 10", refX: 9, refY: 5, markerWidth: 6, markerHeight: 6, orient: "auto-start-reverse" }, defs);
    s("path", { d: "M0 0L10 5L0 10Z", fill: color, "fill-opacity": 0.75 }, m);
  }
  return { defs, ids };
}

/** Chalk curly brace from (x, y1) to (x, y2), bulging toward +dir (1 = right, -1 = left). */
function bracePath(x, y1, y2, dir = 1, depth = 9) {
  const ym = (y1 + y2) / 2;
  const q = depth * dir;
  return `M${x} ${y1}C${x + q} ${y1} ${x} ${ym} ${x + q} ${ym}C${x} ${ym} ${x + q} ${y2} ${x} ${y2}`;
}

let stylesInjected = false;
function injectStyles() {
  if (stylesInjected || typeof document === "undefined") return;
  if (document.getElementById("m3b-styles")) { stylesInjected = true; return; }
  stylesInjected = true;
  const css = `
.m3b-root{--m3b-cobalt:${P.cobalt};--m3b-gold:${P.gold};--m3b-slate:${P.slate};--m3b-chalk:${P.chalk};--m3b-panel:${P.panel};--m3b-obsidian:${P.obsidian};
  container-type:inline-size;position:relative;box-sizing:border-box;background:var(--m3b-panel);color:var(--m3b-chalk);
  border:1px solid rgba(237,242,248,.10);border-radius:14px;padding:16px;max-width:100%;min-width:0;overflow-wrap:anywhere;font:14px/1.45 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif}
.m3b-root *,.m3b-root *::before,.m3b-root *::after{box-sizing:border-box}
.m3b-root svg{display:block;width:100%;height:auto;overflow:visible}
.m3b-root svg text{fill:var(--m3b-chalk);font-family:ui-monospace,"JetBrains Mono","Cascadia Code",Consolas,monospace}
.m3b-root svg .m3b-math,.m3b-math{font-family:"Latin Modern Math","STIX Two Math","Cambria Math","Times New Roman",serif}
.m3b-root svg .m3b-halo{paint-order:stroke;stroke:var(--m3b-panel);stroke-width:4px;stroke-linejoin:round}
.m3b-head{display:flex;flex-wrap:wrap;align-items:baseline;justify-content:space-between;gap:8px 16px;margin:0 0 12px}
.m3b-title{margin:0;font-size:16px;font-weight:600;letter-spacing:.01em}
.m3b-tag{display:inline-flex;flex-wrap:wrap;gap:6px;align-items:baseline;font-size:12px;color:var(--m3b-slate)}
.m3b-tag-kind{font:600 11px ui-monospace,Consolas,monospace;padding:2px 7px;border-radius:999px;border:1px solid rgba(237,242,248,.35);color:var(--m3b-chalk);letter-spacing:.04em}
.m3b-med{color:var(--m3b-cobalt)}.m3b-large{color:var(--m3b-gold)}.m3b-dim{color:var(--m3b-slate)}
.m3b-controls{display:flex;flex-wrap:wrap;align-items:center;gap:8px 12px;margin-top:12px}
.m3b-btn{appearance:none;border:1px solid rgba(237,242,248,.25);background:rgba(237,242,248,.06);color:var(--m3b-chalk);font:600 13px ui-sans-serif,system-ui,sans-serif;
  padding:7px 14px;border-radius:999px;cursor:pointer;min-width:118px}
.m3b-btn:hover{background:rgba(237,242,248,.12)}.m3b-btn:focus-visible,.m3b-range:focus-visible,.m3b-hit:focus-visible,.m3b-node:focus-visible{outline:2px solid var(--m3b-gold);outline-offset:2px}
.m3b-range{flex:1;min-width:80px;accent-color:var(--m3b-gold)}
.m3b-out{font:12px ui-monospace,Consolas,monospace;color:var(--m3b-slate);min-width:120px;text-align:right}
.m3b-scaling-grid>*,.m3b-div-grid>*,.m3b-orbit-grid>*{min-width:0}
.m3b-scaling-grid{display:grid;grid-template-columns:minmax(0,1.05fr) minmax(0,1fr);gap:18px;align-items:start}
.m3b-eqs{list-style:none;margin:0;padding:0;display:grid;gap:10px}
.m3b-eq{opacity:0;transform:translateY(6px);border-left:2px solid rgba(237,242,248,.18);padding:2px 0 2px 12px}
.m3b-eq-m{font-size:17px;line-height:1.35}
.m3b-eq-n{font-size:12px;color:var(--m3b-slate);margin-top:2px}
.m3b-sub{font-size:.66em;vertical-align:-.34em;margin-left:1px;line-height:0}
.m3b-eq-k{font:11px ui-monospace,Consolas,monospace;color:var(--m3b-slate);margin-right:6px}
.m3b-eq.m3b-key{border-left-color:var(--m3b-gold)}
.m3b-warn{color:#FF9F6B}
.m3b-div-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,460px),1fr));gap:14px}
.m3b-panel-fig{margin:0;position:relative}
.m3b-panel-cap{font-size:13px;margin:0 0 4px;color:var(--m3b-chalk)}
.m3b-hit{cursor:crosshair;touch-action:none}
.m3b-marker{opacity:0;transform-box:fill-box;transform-origin:center;transform:scale(.2);transition:opacity .25s ease,transform .35s cubic-bezier(.2,1.4,.4,1)}
.m3b-marker.on{opacity:1;transform:scale(1)}
.m3b-fade{transition:opacity .35s ease}
.m3b-tip-glow{animation:m3b-pulse 1.6s ease-in-out infinite}
@keyframes m3b-pulse{0%,100%{opacity:.85}50%{opacity:.3}}
.m3b-legend{display:flex;flex-wrap:wrap;gap:6px 16px;font-size:12px;margin:10px 0 0;color:var(--m3b-chalk)}
.m3b-legend span{display:inline-flex;align-items:center;gap:6px}
.m3b-legend svg{width:30px;height:12px;display:inline-block}
.m3b-readout{display:grid;grid-template-columns:auto minmax(0,1fr) auto auto;gap:3px 12px;font:12px ui-monospace,Consolas,monospace;margin-top:10px;align-items:center}
.m3b-readout .m3b-rh{color:var(--m3b-slate)}
.m3b-orbit-grid{display:grid;grid-template-columns:minmax(0,1fr) 250px;gap:16px;align-items:start}
.m3b-node{cursor:pointer}
.m3b-node .m3b-node-shape{transition:stroke-width .15s ease}
.m3b-node:hover .m3b-node-shape,.m3b-node.sel .m3b-node-shape{stroke-width:3px}
.m3b-ruler{border:1.5px dashed rgba(148,163,184,.55);border-radius:12px;padding:12px;background:rgba(7,10,15,.55);color:var(--m3b-slate);font-size:12px}
.m3b-ruler h4{margin:0 0 4px;font:600 12px ui-monospace,Consolas,monospace;color:var(--m3b-slate);letter-spacing:.03em}
.m3b-ruler p{margin:0 0 10px;font-size:11px}
.m3b-ruler-row{margin:0 0 9px}
.m3b-ruler-row b{font-weight:500;color:#B8C2D0}
.m3b-ruler-bar{position:relative;height:7px;border:1px dashed rgba(148,163,184,.45);border-radius:2px;margin-top:3px}
.m3b-ruler-bar::after{content:"";position:absolute;left:50%;top:-4px;bottom:-4px;border-left:1.5px solid rgba(244,246,250,.75)}
.m3b-ruler-bar i{position:absolute;left:0;top:0;bottom:0;background:repeating-linear-gradient(90deg,rgba(148,163,184,.55) 0 4px,transparent 4px 7px)}
.m3b-receipt{margin-top:12px;border:1px solid rgba(237,242,248,.14);border-radius:10px;padding:10px 12px;background:rgba(7,10,15,.5);min-height:64px}
.m3b-receipt h5{margin:0 0 6px;font-size:14px}
.m3b-receipt dl{display:grid;grid-template-columns:max-content 1fr;gap:2px 12px;margin:0;font:12px ui-monospace,Consolas,monospace}
.m3b-receipt dt{color:var(--m3b-slate)}.m3b-receipt dd{margin:0;word-break:break-word}
.m3b-note{font-size:12px;color:var(--m3b-slate);margin-top:8px}
@container (max-width:760px){.m3b-scaling-grid,.m3b-orbit-grid{grid-template-columns:minmax(0,1fr)}}
@media (prefers-reduced-motion:reduce){.m3b-root *{animation:none!important;transition:none!important}}
.m3b-root.m3b-reduced *{animation:none!important;transition:none!important}`;
  const style = document.createElement("style");
  style.id = "m3b-styles";
  style.textContent = css;
  document.head.appendChild(style);
}

/* ===================================================== 1. scaling proof */

/**
 * mountManimScalingProof(container, opts)
 * opts: { initialProgress?: number (0..1), duration?: ms, reducedMotion?: boolean, onProgress?: (t) => void, showControls?: boolean }
 * returns { setProgress(t), getProgress(), play(), pause(), dispose(), element }
 */
export function mountManimScalingProof(container, opts = {}) {
  assertContainer(container, "mountManimScalingProof");
  injectStyles();
  const reduced = opts.reducedMotion ?? prefersReducedMotion();
  const duration = opts.duration ?? 2800;
  const { med: M, large: L, ratios: R } = ARCH_SPECS;

  const PARTS = [
    { key: "embeddings", pctKey: "embPct", label: "lookup embeddings", fill: P.basalt, pattern: "hatch" },
    { key: "frontend", pctKey: "frontendPct", label: "frontend", fill: "#556173", pattern: "dots" },
    { key: "body", pctKey: "bodyPct", label: "transformer body", fill: null, pattern: null },
    { key: "heads", pctKey: "headsPct", label: "heads", fill: "#C9D3E0", pattern: "cross" },
  ];
  const partsSumOk = PARTS.reduce((a, p) => a + M[p.key], 0) === M.total && PARTS.reduce((a, p) => a + L[p.key], 0) === L.total;

  // exact reconstruction of the body count: per layer = attention 4d² + FFN 2m·d² + biases/LayerNorm (9+m)·d
  const perLayer = (x) => (4 + 2 * x.ffnMult) * x.dModel ** 2 + (9 + x.ffnMult) * x.dModel;
  const bodyRecon = (x) => x.nLayers * perLayer(x);
  const reconOk = bodyRecon(M) === M.body && bodyRecon(L) === L.body;
  const ffnTerm = (x) => 4 + 2 * x.ffnMult;
  const approx = (L.nLayers / M.nLayers) * (L.dModel / M.dModel) ** 2 * (ffnTerm(L) / ffnTerm(M));
  const rows = (x) => ({ atk: x.attackEmb / x.attackIdDim, card: x.cardEmb / x.cardIdDim });
  const rM = rows(M);
  const rL = rows(L);
  const rowsOk = rM.atk === rL.atk && rM.card === rL.card && Number.isInteger(rM.atk) && Number.isInteger(rM.card);
  const ratio = (a, b) => (a / b).toFixed(2);

  const root = h("div", { class: `m3b-root m3b-scaling${reduced ? " m3b-reduced" : ""}`, role: "group", "aria-label": "parameter budget transformation from Med to Large" }, container);
  const head = h("div", { class: "m3b-head" }, root);
  h("h3", { class: "m3b-title" }, head, `why Large is ${R.total.toFixed(2)}× the parameters but ${R.body.toFixed(2)}× the transformer body`);
  tagChip(head, "measurement", "exact parameter counts · ARCH_SPECS");

  const grid = h("div", { class: "m3b-scaling-grid" }, root);
  const fig = h("div", { class: "m3b-figure" }, grid);
  const VB = { w: 560, h: 540 };
  const svg = s("svg", { viewBox: `0 0 ${VB.w} ${VB.h}`, role: "img", "aria-label": `Med ${fmtInt(M.total)} parameters to Large ${fmtInt(L.total)}; transformer body ${fmtInt(M.body)} to ${fmtInt(L.body)}` }, fig);
  const { ids } = svgDefs(svg);

  const ABS = { x: 64, w: 104, base: 492, maxH: 420 };
  const SH = { x: 244, w: 60, top: 72, h: 420 };
  const LABEL_X = 330;
  const scale = ABS.maxH / Math.max(M.total, L.total);

  s("line", { x1: 30, x2: SH.x + SH.w + 12, y1: ABS.base + 0.5, y2: ABS.base + 0.5, stroke: P.chalk, "stroke-opacity": 0.35 }, svg);
  s("text", { x: ABS.x + ABS.w / 2, y: 518, "text-anchor": "middle", "font-size": 12, opacity: 0.7 }, svg, "absolute ∝ params");
  s("text", { x: SH.x + SH.w / 2, y: 518, "text-anchor": "middle", "font-size": 12, opacity: 0.7 }, svg, "share");

  const gConn = s("g", {}, svg);
  const gGhost = s("g", { class: "m3b-fade" }, svg);
  const ghost = s("rect", { x: ABS.x - 0.5, width: ABS.w + 1, fill: "none", stroke: P.cobalt, "stroke-width": 1.5, "stroke-dasharray": "5 4" }, gGhost);
  const ghostLabel = s("text", { x: ABS.x - 6, "text-anchor": "end", "font-size": 12, fill: P.cobalt }, gGhost, "Med");
  ghostLabel.style.fill = P.cobalt;
  const gAbs = s("g", {}, svg);
  const gShare = s("g", {}, svg);
  const gLabels = s("g", {}, svg);
  const gNotes = s("g", {}, svg);

  const parts = PARTS.map((p) => {
    const conn = s("polygon", { fill: p.fill ?? P.cobalt, "fill-opacity": 0.1 }, gConn);
    const mk = (g) => {
      const glowRect = p.key === "body" ? s("rect", { filter: `url(#${ids.glow})`, opacity: 0 }, g) : null;
      const base = s("rect", { fill: p.fill ?? P.cobalt, stroke: P.obsidian, "stroke-width": 1 }, g);
      const tex = p.pattern ? s("rect", { fill: `url(#${ids[p.pattern]})`, "pointer-events": "none" }, g) : null;
      return { base, tex, glowRect };
    };
    const abs = mk(gAbs);
    const share = mk(gShare);
    const lg = s("g", {}, gLabels);
    const leader = s("path", { fill: "none", stroke: P.chalk, "stroke-opacity": 0.35, "stroke-width": 1 }, lg);
    const name = s("text", { x: LABEL_X, "font-size": 15, class: "m3b-math" }, lg, p.label);
    const pctT = s("text", { x: LABEL_X, "font-size": 14 }, lg);
    const pm = s("tspan", { fill: P.cobalt }, pctT, pct100(M[p.pctKey], 1));
    s("tspan", { opacity: 0.6 }, pctT, " → ");
    const pl = s("tspan", { fill: P.gold }, pctT, pct100(L[p.pctKey], 1));
    pm.style.fill = P.cobalt;
    pl.style.fill = P.gold;
    const nums = s("text", { x: LABEL_X, "font-size": 11.5, opacity: 0.75 }, lg, `${fmtInt(M[p.key])} → ${fmtInt(L[p.key])}`);
    return { ...p, conn, abs, share, leader, name, pctT, pm, pl, nums };
  });

  const totalMed = s("text", { x: ABS.x + ABS.w / 2, "text-anchor": "middle", "font-size": 13, class: "m3b-halo" }, gNotes, `Σ ${fmtInt(M.total)}`);
  const totalLarge = s("text", { x: ABS.x + ABS.w / 2, "text-anchor": "middle", "font-size": 13, class: "m3b-halo" }, gNotes, `Σ ${fmtInt(L.total)}`);
  totalMed.style.fill = P.cobalt;
  totalLarge.style.fill = P.gold;
  const gFinal = s("g", {}, gNotes);
  const totalRatio = s("text", { x: ABS.x + ABS.w / 2, "text-anchor": "middle", "font-size": 15, class: "m3b-math m3b-halo" }, gFinal, `×${R.total.toFixed(2)} total`);
  const bodyBrace = s("path", { fill: "none", stroke: P.chalk, "stroke-width": 1.6 }, gFinal);
  const bodyRatio = s("text", { "font-size": 16, class: "m3b-math m3b-halo" }, gFinal, `×${R.body.toFixed(2)}`);
  const embBrace = s("path", { fill: "none", stroke: P.chalk, "stroke-width": 1.4, "stroke-opacity": 0.7 }, gFinal);
  const embRatio = s("text", { "font-size": 13, "text-anchor": "end", class: "m3b-math m3b-halo", opacity: 0.85 }, gFinal, `×${R.embeddings.toFixed(2)}`);

  // equations
  const eqs = h("ol", { class: "m3b-eqs", "aria-label": "derivation" }, grid);
  const med = (v) => ["m3b-med", v];
  const lg = (v) => ["m3b-large", v];
  const steps = [
    { m: ["d", ": ", med(M.dModel), " → ", lg(L.dModel)], n: `width ×${R.width.toFixed(2)}` },
    { m: ["L", ": ", med(M.nLayers), " → ", lg(L.nLayers)], n: `depth ×${R.layers.toFixed(2)}` },
    { m: ["ffn: ", med(`${M.ffnMult}·d`), " → ", lg(`${L.ffnMult}·d`), " = ", med(fmtInt(M.dModel * M.ffnMult)), " → ", lg(fmtInt(L.dModel * L.ffnMult))], n: `hidden width ×${R.ffnWidth.toFixed(2)}` },
    {
      m: ["P", ["m3b-sub m3b-dim", "layer"], " = (4 + 2m)·d² + (9 + m)·d"],
      n: reconOk ? "attention 4d² + ffn 2m·d² + biases/layernorm (9+m)·d — reconstructed; reproduces both data.js body counts exactly" : "⚠ reconstruction does not reproduce data.js body counts",
      warn: !reconOk,
    },
    {
      m: ["Body = L·P", ["m3b-sub m3b-dim", "layer"], ": ", med(`${M.nLayers}·(${ffnTerm(M)}·${M.dModel}² + ${9 + M.ffnMult}·${M.dModel}) = ${fmtInt(bodyRecon(M))}`), " → ", lg(`${L.nLayers}·(${ffnTerm(L)}·${L.dModel}² + ${9 + L.ffnMult}·${L.dModel}) = ${fmtInt(bodyRecon(L))}`)],
      n: "",
      warn: !reconOk,
    },
    {
      m: ["Body", ["m3b-sub m3b-large", "L"], " / Body", ["m3b-sub m3b-med", "M"], " = ", lg(fmtInt(L.body)), " / ", med(fmtInt(M.body)), " = ", lg(`${ratio(L.body, M.body)}×`)],
      n: `≈ ${(L.nLayers / M.nLayers).toFixed(1)} (depth) · ${(L.dModel / M.dModel).toFixed(1)}² (width²) · ${ffnTerm(L)}/${ffnTerm(M)} (ffn) = ${approx.toFixed(2)} — quadratic in d`,
      key: true,
    },
    rowsOk
      ? {
        m: ["Emb = (N", ["m3b-sub m3b-dim", "atk"], " + N", ["m3b-sub m3b-dim", "card"], ")·d", ["m3b-sub m3b-dim", "id"], " = (", fmtInt(rM.atk), " + ", fmtInt(rM.card), ")·", med(M.attackIdDim), " → ·", lg(L.attackIdDim)],
        n: `lookups ×${R.embeddings.toFixed(2)} — linear in d_id (rows = attackEmb/attackIdDim, cardEmb/cardIdDim)`,
      }
      : { m: ["Emb: ", med(fmtInt(M.embeddings)), " → ", lg(fmtInt(L.embeddings))], n: `lookups ×${R.embeddings.toFixed(2)}` },
    {
      m: ["Total", ["m3b-sub m3b-large", "L"], " / Total", ["m3b-sub m3b-med", "M"], " = ", lg(fmtInt(L.total)), " / ", med(fmtInt(M.total)), " = ", lg(`${ratio(L.total, M.total)}×`)],
      n: `quadratic body outgrows linear lookups → body share ${pct100(M.bodyPct, 1)} → ${pct100(L.bodyPct, 1)}, lookup share ${pct100(M.embPct, 1)} → ${pct100(L.embPct, 1)}${partsSumOk ? "" : " · ⚠ parts do not sum to total"}`,
      key: true,
    },
  ];
  const stepEls = steps.map((st, i) => {
    const li = h("li", { class: `m3b-eq${st.key ? " m3b-key" : ""}` }, eqs);
    const m = h("div", { class: "m3b-eq-m m3b-math" }, li);
    h("span", { class: "m3b-eq-k" }, m, String(i + 1));
    rich(m, st.m);
    if (st.n) h("div", { class: `m3b-eq-n${st.warn ? " m3b-warn" : ""}` }, li, st.n);
    return li;
  });

  // controls
  let controls = null;
  let btn = null;
  let range = null;
  let out = null;
  if (opts.showControls !== false) {
    controls = h("div", { class: "m3b-controls" }, root);
    btn = h("button", { class: "m3b-btn", type: "button", "aria-pressed": "false" }, controls, "▶ play morph");
    range = h("input", { class: "m3b-range", type: "range", min: 0, max: 1000, step: 1, value: 0, "aria-label": "morph progress from Med (0) to Large (1)" }, controls);
    out = h("output", { class: "m3b-out" }, controls);
  }

  let t = clamp(opts.initialProgress ?? (reduced ? 1 : 0), 0, 1);
  let cancel = null;

  function render() {
    // cobalt -> pale chalk -> gold: luminance rises monotonically, never passes through the muddy grey-green midpoint
    const bodyColor = t < 0.5 ? lerpColor(P.cobalt, "#DCE6F5", t * 2) : lerpColor("#DCE6F5", P.gold, t * 2 - 1);
    const vals = parts.map((p) => lerp(M[p.key], L[p.key], t));
    const total = vals.reduce((a, b) => a + b, 0);
    let yAbs = ABS.base;
    let yShare = SH.top + SH.h;
    const centers = [];
    parts.forEach((p, i) => {
      const hA = vals[i] * scale;
      const hS = (vals[i] / total) * SH.h;
      const a0 = yAbs - hA;
      const s0 = yShare - hS;
      const fill = p.fill ?? bodyColor;
      for (const [blk, x, w, y, hh] of [[p.abs, ABS.x, ABS.w, a0, hA], [p.share, SH.x, SH.w, s0, hS]]) {
        for (const r of [blk.base, blk.tex, blk.glowRect]) {
          if (!r) continue;
          r.setAttribute("x", x); r.setAttribute("width", w); r.setAttribute("y", y); r.setAttribute("height", Math.max(0, hh));
        }
        blk.base.setAttribute("fill", fill);
        if (blk.glowRect) { blk.glowRect.setAttribute("fill", bodyColor); blk.glowRect.setAttribute("opacity", (0.25 + 0.55 * t).toFixed(3)); }
      }
      p.conn.setAttribute("points", `${ABS.x + ABS.w},${a0} ${SH.x},${s0} ${SH.x},${yShare} ${ABS.x + ABS.w},${yAbs}`);
      p.conn.setAttribute("fill", fill);
      p._abs = [a0, yAbs];
      centers.push(s0 + hS / 2);
      yAbs = a0;
      yShare = s0;
    });
    // label layout: resolve collisions top->bottom
    const order = centers.map((c, i) => ({ c, i })).sort((a, b) => a.c - b.c);
    const GAP = 58;
    const minY = SH.top + 12;
    const maxY = SH.top + SH.h - 30;
    let prev = -Infinity;
    for (const o of order) { o.y = Math.max(o.c - 10, prev + GAP, minY); prev = o.y; }
    let next = Infinity;
    for (let k = order.length - 1; k >= 0; k--) { order[k].y = Math.min(order[k].y, next - GAP, maxY); next = order[k].y; }
    for (const o of order) {
      const p = parts[o.i];
      const y = o.y;
      p.name.setAttribute("y", y);
      p.pctT.setAttribute("y", y + 18);
      p.nums.setAttribute("y", y + 34);
      p.pm.setAttribute("opacity", lerp(1, 0.4, t).toFixed(3));
      p.pl.setAttribute("opacity", lerp(0.4, 1, t).toFixed(3));
      const x0 = SH.x + SH.w + 2;
      p.leader.setAttribute("d", `M${x0} ${o.c}C${x0 + 12} ${o.c} ${LABEL_X - 18} ${y + 6} ${LABEL_X - 6} ${y + 6}`);
      if (p.key === "body") p.name.style.fill = lerpColor(P.chalk, P.gold, t * 0.6);
    }
    // ghost of the Med stack and totals
    const ghostH = M.total * scale;
    ghost.setAttribute("y", ABS.base - ghostH);
    ghost.setAttribute("height", ghostH);
    ghostLabel.setAttribute("y", ABS.base - ghostH + 4);
    gGhost.setAttribute("opacity", (clamp(t * 4, 0, 1) * 0.85).toFixed(3));
    const top = ABS.base - total * scale;
    totalMed.setAttribute("y", top - 10);
    totalLarge.setAttribute("y", top - 10);
    totalMed.setAttribute("opacity", clamp(1 - 2.5 * t, 0, 1).toFixed(3));
    totalLarge.setAttribute("opacity", clamp(2.5 * t - 1.5, 0, 1).toFixed(3));
    const fin = clamp((t - 0.82) / 0.18, 0, 1);
    gFinal.setAttribute("opacity", fin.toFixed(3));
    totalRatio.setAttribute("y", top - 30);
    totalRatio.style.fill = P.gold;
    const body = parts.find((p) => p.key === "body")._abs;
    const bx = ABS.x + ABS.w + 6;
    bodyBrace.setAttribute("d", bracePath(bx, body[0] + 2, body[1] - 2, 1, 10));
    bodyRatio.setAttribute("x", bx + 14);
    bodyRatio.setAttribute("y", (body[0] + body[1]) / 2 + 5);
    bodyRatio.style.fill = P.gold;
    const emb = parts.find((p) => p.key === "embeddings")._abs;
    const ex = ABS.x - 6;
    embBrace.setAttribute("d", bracePath(ex, emb[0] + 2, emb[1] - 2, -1, 8));
    embRatio.setAttribute("x", ex - 12);
    embRatio.setAttribute("y", (emb[0] + emb[1]) / 2 + 4);

    stepEls.forEach((li, i) => {
      const k = clamp((t - (0.04 + i * 0.11)) / 0.08, 0, 1);
      li.style.opacity = k.toFixed(3);
      li.style.transform = `translateY(${((1 - k) * 6).toFixed(2)}px)`;
    });
    if (range) range.value = String(Math.round(t * 1000));
    if (out) out.textContent = `t = ${t.toFixed(2)} · ${t <= 0.001 ? "Med" : t >= 0.999 ? "Large" : "morph"}`;
  }

  function setPlaying(on) {
    if (!btn) return;
    btn.textContent = on ? "❚❚ pause" : t >= 0.999 ? "↺ replay morph" : "▶ play morph";
    btn.setAttribute("aria-pressed", String(on));
  }

  function setProgress(next, { silent = false } = {}) {
    t = clamp(Number(next) || 0, 0, 1);
    render();
    if (!silent) opts.onProgress?.(t);
  }

  function pause() {
    cancel?.();
    cancel = null;
    setPlaying(false);
  }

  function play() {
    pause();
    const target = t >= 0.999 ? 0 : 1;
    if (target === 0) setProgress(0);
    if (reduced) { setProgress(1); setPlaying(false); return; }
    setPlaying(true);
    cancel = tween({
      from: t, to: 1, duration: duration * (1 - t), ease: smoother,
      onFrame: (v) => setProgress(v),
      onDone: () => { cancel = null; setPlaying(false); },
    });
  }

  const onBtn = () => (cancel ? pause() : play());
  const onRange = () => { pause(); setProgress(Number(range.value) / 1000); setPlaying(false); };
  btn?.addEventListener("click", onBtn);
  range?.addEventListener("input", onRange);

  render();
  setPlaying(false);

  return {
    element: root,
    setProgress: (v) => setProgress(v),
    getProgress: () => t,
    play,
    pause,
    dispose() {
      pause();
      btn?.removeEventListener("click", onBtn);
      range?.removeEventListener("input", onRange);
      root.remove();
    },
  };
}

/* ============================================ 2. divergence curve observatory */

const CURVE_SERIES = [
  { key: "specCMed", color: P.cobalt, pattern: null, width: 2.6, marker: "circle", note: "" },
  { key: "specDMed", color: P.slate, pattern: [1.5, 5], width: 2.4, marker: "triangle", note: " · matched control" },
  { key: "specDLarge", color: P.gold, pattern: [12, 5], width: 3.6, marker: "square", note: "", glow: true },
];

function dashReveal(pattern, visible, total) {
  if (!pattern) return `${Math.max(0, visible)} ${total + 1}`;
  const out = [];
  let acc = 0;
  let i = 0;
  while (acc < visible - 1e-6) {
    const seg = Math.min(pattern[i % pattern.length], visible - acc);
    out.push(seg.toFixed(2));
    acc += seg;
    i++;
  }
  if (out.length % 2 === 1) out.push(total + 1);
  else out.push(0, total + 1);
  return out.join(" ");
}

function polyMetrics(pts) {
  const cum = [0];
  for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
  return { cum, total: cum[cum.length - 1] || 0 };
}

function lengthAtX(pts, cum, X) {
  if (!pts.length || X <= pts[0][0]) return 0;
  for (let i = 1; i < pts.length; i++) {
    if (X <= pts[i][0]) {
      const f = (X - pts[i - 1][0]) / (pts[i][0] - pts[i - 1][0] || 1);
      return cum[i - 1] + f * (cum[i] - cum[i - 1]);
    }
  }
  return cum[cum.length - 1];
}

function pointAtX(pts, X) {
  if (!pts.length) return null;
  if (X <= pts[0][0]) return pts[0];
  for (let i = 1; i < pts.length; i++) {
    if (X <= pts[i][0]) {
      const f = (X - pts[i - 1][0]) / (pts[i][0] - pts[i - 1][0] || 1);
      return [lerp(pts[i - 1][0], pts[i][0], f), lerp(pts[i - 1][1], pts[i][1], f)];
    }
  }
  return pts[pts.length - 1];
}

function legendSwatch(parent, ser) {
  const sv = s("svg", { viewBox: "0 0 30 12", "aria-hidden": "true" }, parent);
  s("line", { x1: 1, x2: 29, y1: 6, y2: 6, stroke: ser.color, "stroke-width": Math.min(3, ser.width), "stroke-dasharray": ser.pattern ? ser.pattern.join(" ") : null, "stroke-linecap": ser.pattern && ser.pattern[0] < 3 ? "round" : "butt" }, sv);
  drawMarker(sv, ser.marker, 15, 6, 3.4, { fill: ser.color, stroke: P.obsidian, "stroke-width": 1 });
  return sv;
}

/**
 * mountManimDivergenceCurves(container, opts)
 * opts: { initialUpdate?: number, duration?: ms (full u001→u240 draw), autoplay?: boolean (default true, plays once when 35% visible),
 *         showRaw?: boolean (per-update traces, default true), panelHeight?: px, reducedMotion?: boolean,
 *         onUpdateChange?: (u, { source: "drag" | "keyboard" | "play" }) => void }
 * returns { setUpdate(u), getUpdate(), play(), pause(), dispose(), element, domain: { uMin, uMax } }
 */
export function mountManimDivergenceCurves(container, opts = {}) {
  assertContainer(container, "mountManimDivergenceCurves");
  injectStyles();
  const reduced = opts.reducedMotion ?? prefersReducedMotion();
  const showRaw = opts.showRaw !== false;
  const fullDuration = opts.duration ?? 6500;

  const uMin = Math.min(...Object.values(PER_UPDATE).map((rows) => rows[0].u));
  const uMax = Math.max(...Object.values(PER_UPDATE).map((rows) => rows[rows.length - 1].u));
  const series = CURVE_SERIES.map((ser) => {
    const windows = ROLLING_CURVES[ser.key].filter((w) => w.end <= uMax);
    return { ...ser, label: CURVE_SOURCES[ser.key].label, source: CURVE_SOURCES[ser.key].source, raw: PER_UPDATE[ser.key], windows };
  });
  const byKey = Object.fromEntries(series.map((x) => [x.key, x]));
  // reference = Spec-C Med's final window (u191–200, the promoted Spec-C* checkpoint)
  const refWin = ROLLING_CURVES.specCMed.at(-1) ?? null;
  const crossWin = refWin ? byKey.specDLarge.windows.find((w) => w.anc > refWin.anc) ?? null : null;
  // wedge = Spec-D Large vs the matched Spec-D Med control, same league, same seed, same u
  const lastCommon = (() => {
    const a = byKey.specDLarge.windows.at(-1);
    const b = byKey.specDMed.windows.find((w) => w.start === a?.start);
    return a && b ? { large: a, med: b } : null;
  })();
  const mid = (w) => (w.start + w.end) / 2;

  const PANELS = [
    {
      key: "anc", field: "anc", caption: "panel a · anchor win rate (anc) vs training update u",
      fmt: (v) => pctFrac(v, 2), tick: (v, step) => pctFrac(v, decimalsForStep(step * 100)), ref: refWin,
    },
    {
      key: "vf", field: "vf_loss", caption: "panel b · value loss (vf_loss) vs training update u",
      fmt: (v) => v.toFixed(4), tick: (v, step) => v.toFixed(decimalsForStep(step)), wedge: true,
    },
  ];

  const root = h("div", { class: `m3b-root m3b-divergence${reduced ? " m3b-reduced" : ""}`, role: "group", "aria-label": "Spec-C Med, Spec-D Med and Spec-D Large training curves" }, container);
  const head = h("div", { class: "m3b-head" }, root);
  h("h3", { class: "m3b-title" }, head, `divergence observatory · u${String(uMin).padStart(3, "0")} → u${String(uMax).padStart(3, "0")}`);
  tagChip(head, "measurement", "in-league stochastic telemetry — not causal on its own; the causal verdict is the u240 paired seat-swapped H2H");

  const gridEl = h("div", { class: "m3b-div-grid" }, root);
  const panels = PANELS.map((cfg) => {
    const figure = h("figure", { class: "m3b-panel-fig" }, gridEl);
    h("figcaption", { class: "m3b-panel-cap" }, figure, cfg.caption);
    const svg = s("svg", { role: "img", "aria-label": cfg.caption }, figure);
    // domain from data
    const vals = [];
    for (const ser of series) {
      if (showRaw) for (const r of ser.raw) vals.push(r[cfg.field]);
      for (const w of ser.windows) vals.push(w[cfg.field]);
    }
    if (cfg.ref) vals.push(cfg.ref[cfg.field]);
    const lo = Math.min(...vals);
    const hi = Math.max(...vals);
    const pad = (hi - lo) * 0.06;
    return { cfg, figure, svg, domain: [lo - pad, hi + pad], built: null, width: 0 };
  });

  const legend = h("div", { class: "m3b-legend" }, root);
  for (const ser of series) {
    const it = h("span", {}, legend);
    legendSwatch(it, ser);
    h("span", {}, it, `${ser.label}${ser.note} · u${String(ser.raw[0].u).padStart(3, "0")}–u${String(ser.raw.at(-1).u).padStart(3, "0")}`);
  }
  if (refWin) {
    const it = h("span", {}, legend);
    const sv = s("svg", { viewBox: "0 0 30 12", "aria-hidden": "true" }, it);
    s("line", { x1: 1, x2: 29, y1: 6, y2: 6, stroke: P.cobalt, "stroke-width": 1.4, "stroke-dasharray": "3 6" }, sv);
    h("span", {}, it, `panel a line: Spec-C Med ${refWin.label} window = ${pctFrac(refWin.anc, 2)} (the Spec-C* mark)`);
  }
  if (showRaw) h("span", { class: "m3b-dim" }, legend, "faint = per-update · bold = 10-update window means");
  h("span", { class: "m3b-dim" }, legend, "panel b wedge: Spec-D Large vs matched Spec-D Med window means");

  const readout = h("div", { class: "m3b-readout", "aria-live": "polite" }, root);
  const sources = h("div", { class: "m3b-note" }, root);
  sources.textContent = `sources: ${series.map((x) => `${x.label} — ${x.source}`).join(" · ")}`;

  let drawU = clamp(opts.initialUpdate ?? (reduced ? uMax : uMin), uMin, uMax);
  let cursorU = null;
  let cancel = null;
  let dragging = false;

  function build(panel) {
    const W = Math.round(panel.figure.clientWidth || opts.width || 640);
    if (W < 40) return;
    panel.width = W;
    const H = opts.panelHeight ?? clamp(Math.round(W * 0.48), 220, 320);
    const svg = panel.svg;
    svg.replaceChildren();
    svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
    svg.setAttribute("height", H);
    const { ids } = svgDefs(svg);
    const m = { l: 58, r: 18, t: 16, b: 32 };
    const xs = (u) => m.l + ((u - uMin) / (uMax - uMin)) * (W - m.l - m.r);
    const [d0, d1] = panel.domain;
    const ys = (v) => m.t + (1 - (v - d0) / (d1 - d0)) * (H - m.t - m.b);
    const cfg = panel.cfg;

    // axes + grid (3b1b number plane)
    const gAx = s("g", {}, svg);
    const { ticks, step } = niceTicks(d0, d1, 5);
    for (const v of ticks) {
      s("line", { x1: m.l, x2: W - m.r, y1: ys(v), y2: ys(v), stroke: P.chalk, "stroke-opacity": 0.07 }, gAx);
      s("text", { x: m.l - 8, y: ys(v) + 4, "text-anchor": "end", "font-size": 11, opacity: 0.7 }, gAx, cfg.tick(v, step));
    }
    const xt = niceTicks(uMin, uMax, Math.max(3, Math.floor((W - m.l - m.r) / 70))).ticks.filter((u) => xs(u) - xs(uMin) > 28 && xs(uMax) - xs(u) > 28);
    for (const u of [uMin, ...xt, uMax]) {
      s("line", { x1: xs(u), x2: xs(u), y1: m.t, y2: H - m.b, stroke: P.chalk, "stroke-opacity": 0.05 }, gAx);
      s("line", { x1: xs(u), x2: xs(u), y1: H - m.b, y2: H - m.b + 5, stroke: P.chalk, "stroke-opacity": 0.5 }, gAx);
      s("text", { x: xs(u), y: H - m.b + 18, "text-anchor": "middle", "font-size": 11, opacity: 0.7 }, gAx, `u${u}`);
    }
    s("line", { x1: m.l, x2: W - m.r, y1: H - m.b, y2: H - m.b, stroke: P.chalk, "stroke-opacity": 0.5, "marker-end": `url(#${ids.arrow})` }, gAx);
    s("line", { x1: m.l, x2: m.l, y1: H - m.b, y2: m.t - 4, stroke: P.chalk, "stroke-opacity": 0.5, "marker-end": `url(#${ids.arrow})` }, gAx);

    const clipId = uid("clip");
    const clipRect = s("rect", { x: m.l, y: 0, width: 0, height: H }, s("clipPath", { id: clipId }, svg.querySelector("defs")));

    // reference line (Spec-C Med late window)
    let callout = null;
    if (cfg.ref) {
      const y = ys(cfg.ref[cfg.field]);
      const gRef = s("g", {}, svg);
      // the line is captioned in the legend: Spec-C Med's own end label sits on it at u200
      s("line", { x1: m.l, x2: W - m.r, y1: y, y2: y, stroke: P.cobalt, "stroke-opacity": 0.75, "stroke-dasharray": "3 6", "stroke-width": 1.4 }, gRef);
      if (crossWin) {
        const cx = xs(mid(crossWin));
        const cy = ys(crossWin[cfg.field]);
        callout = s("g", { class: "m3b-fade", opacity: 0 }, svg);
        // the crossing is near the left edge of a u001→u240 axis: hang the label in the empty band above the Large curve
        const ty = m.t + 30;
        s("path", { d: `M${cx} ${cy - 8}L${cx} ${ty + 6}`, stroke: P.chalk, "stroke-opacity": 0.6, fill: "none", "marker-end": null }, callout);
        s("text", { x: cx - 4, y: ty, "text-anchor": "start", "font-size": 12, class: "m3b-math m3b-halo" }, callout, W < 520 ? `${crossWin.label}: Large clears it` : `Large ${crossWin.label} = ${cfg.fmt(crossWin[cfg.field])}, first above the line`);
        callout._x = mid(crossWin);
      }
    }

    // divergence wedge (panel b)
    let wedgeLabel = null;
    if (cfg.wedge && lastCommon) {
      const a = byKey.specDLarge.windows;
      const b = byKey.specDMed.windows.filter((w) => a.some((x) => x.start === w.start));
      const pts = [...a.map((w) => [xs(mid(w)), ys(w[cfg.field])]), ...b.slice().reverse().map((w) => [xs(mid(w)), ys(w[cfg.field])])];
      s("polygon", { points: pts.map((p) => p.join(",")).join(" "), fill: P.gold, "fill-opacity": 0.09, "clip-path": `url(#${clipId})` }, svg);
      s("polygon", { points: pts.map((p) => p.join(",")).join(" "), fill: `url(#${ids.hatch})`, "fill-opacity": 0.6, "clip-path": `url(#${clipId})` }, svg);
      const gap = lastCommon.large[cfg.field] - lastCommon.med[cfg.field];
      const x = xs(mid(lastCommon.large));
      const yA = ys(lastCommon.large[cfg.field]);
      const yB = ys(lastCommon.med[cfg.field]);
      wedgeLabel = s("g", { class: "m3b-fade", opacity: 0 }, svg);
      s("path", { d: bracePath(x + 10, Math.min(yA, yB), Math.max(yA, yB), 1, 7), stroke: P.chalk, fill: "none", "stroke-width": 1.3 }, wedgeLabel);
      s("text", { x: x + 4, y: Math.max(yA, yB) + 22, "text-anchor": "end", "font-size": 11.5, class: "m3b-math m3b-halo" }, wedgeLabel, `Δ ${lastCommon.large.label}: ${signed(gap, 4)}`);
      wedgeLabel._x = mid(lastCommon.large);
    }

    // series
    const lines = [];
    const markers = [];
    const tips = [];
    const endLabels = [];
    for (const ser of series) {
      if (showRaw) {
        const pts = ser.raw.map((r) => [xs(r.u), ys(r[cfg.field])]);
        const el = s("polyline", { points: pts.map((p) => p.join(",")).join(" "), fill: "none", stroke: ser.color, "stroke-opacity": 0.2, "stroke-width": 1, "stroke-linejoin": "round" }, svg);
        lines.push({ el, pts, ...polyMetrics(pts), pattern: null });
      }
    }
    for (const ser of series) {
      const pts = ser.windows.map((w) => [xs(mid(w)), ys(w[cfg.field])]);
      if (ser.glow) s("polyline", { points: pts.map((p) => p.join(",")).join(" "), fill: "none", stroke: ser.color, "stroke-opacity": 0.25, "stroke-width": ser.width + 5, filter: `url(#${ids.glow})`, "clip-path": `url(#${clipId})` }, svg);
      const el = s("polyline", {
        points: pts.map((p) => p.join(",")).join(" "), fill: "none", stroke: ser.color, "stroke-width": ser.width,
        "stroke-linejoin": "round", "stroke-linecap": ser.pattern && ser.pattern[0] < 3 ? "round" : "butt",
      }, svg);
      lines.push({ el, pts, ...polyMetrics(pts), pattern: ser.pattern });
      ser.windows.forEach((w, i) => {
        const mk = drawMarker(svg, ser.marker, pts[i][0], pts[i][1], ser.marker === "square" ? 4.2 : 4.4, { fill: ser.color, stroke: P.obsidian, "stroke-width": 1.2, class: "m3b-marker" });
        const tt = s("title", {}, mk, `${ser.label} ${w.label}: ${cfg.fmt(w[cfg.field])}`);
        void tt;
        markers.push({ el: mk, u: mid(w) });
      });
      if (ser.windows.length) {
        const first = ser.windows[0];
        const last = ser.windows.at(-1);
        const gl = s("g", { class: "m3b-fade", opacity: 0 }, svg);
        const above = ser.key === "specDLarge" ? cfg.field === "anc" : cfg.field !== "anc";
        const dy = above ? -10 : 18;
        const tl = s("text", { x: pts.at(-1)[0] + 6, y: pts.at(-1)[1] + dy, "font-size": 11.5, class: "m3b-halo" }, gl, cfg.fmt(last[cfg.field]));
        tl.style.fill = ser.color;
        endLabels.push({ el: gl, u: mid(last) });
        if (ser.key !== "specDMed") {
          const gf = s("g", { class: "m3b-fade", opacity: 0 }, svg);
          const rival = series.find((x) => x.key !== ser.key && x.key !== "specDMed")?.windows[0];
          const dyFirst = rival && first[cfg.field] >= rival[cfg.field] ? -10 : 18;
          const tf = s("text", { x: pts[0][0] - 2, y: pts[0][1] + dyFirst, "font-size": 11, class: "m3b-halo", opacity: 0.85 }, gf, cfg.fmt(first[cfg.field]));
          tf.style.fill = ser.color;
          endLabels.push({ el: gf, u: mid(first) });
        }
      }
      const tipG = s("g", {}, svg);
      const glow = ser.glow ? s("circle", { r: 9, fill: ser.color, "fill-opacity": 0.35, filter: `url(#${ids.glow})`, class: "m3b-tip-glow" }, tipG) : null;
      const dot = s("circle", { r: ser.glow ? 4.6 : 3.6, fill: ser.color, stroke: P.obsidian, "stroke-width": 1 }, tipG);
      tips.push({ g: tipG, glow, dot, pts, firstU: ser.windows.length ? mid(ser.windows[0]) : Infinity, lastU: ser.windows.length ? mid(ser.windows.at(-1)) : -Infinity, ser });
    }

    const hair = s("line", { y1: m.t, y2: H - m.b, stroke: P.chalk, "stroke-opacity": 0.55, "stroke-width": 1, "stroke-dasharray": "2 3", "pointer-events": "none" }, svg);
    const hairLabel = s("text", { y: m.t + 2, "text-anchor": "middle", "font-size": 11, class: "m3b-halo", "pointer-events": "none" }, svg);
    const hit = s("rect", { x: m.l, y: m.t, width: W - m.l - m.r, height: H - m.t - m.b, fill: "transparent", class: "m3b-hit", tabindex: 0, role: "slider", "aria-label": `${cfg.caption}: training update`, "aria-valuemin": uMin, "aria-valuemax": uMax }, svg);
    const uFromEvent = (ev) => {
      const r = svg.getBoundingClientRect();
      const x = ((ev.clientX - r.left) / r.width) * W;
      return clamp(uMin + ((x - m.l) / (W - m.l - m.r)) * (uMax - uMin), uMin, uMax);
    };
    hit.addEventListener("pointerdown", (ev) => {
      dragging = true;
      hit.setPointerCapture?.(ev.pointerId);
      pause();
      scrubTo(uFromEvent(ev), "drag");
    });
    hit.addEventListener("pointermove", (ev) => {
      if (dragging) scrubTo(uFromEvent(ev), "drag");
      else { cursorU = uFromEvent(ev); apply(); }
    });
    const end = () => { dragging = false; };
    hit.addEventListener("pointerup", end);
    hit.addEventListener("pointercancel", end);
    hit.addEventListener("pointerleave", () => { if (!dragging) { cursorU = null; apply(); } });
    hit.addEventListener("keydown", (ev) => {
      const k = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1, PageUp: 10, PageDown: -10 }[ev.key];
      if (ev.key === "Home") { ev.preventDefault(); pause(); scrubTo(uMin, "keyboard"); return; }
      if (ev.key === "End") { ev.preventDefault(); pause(); scrubTo(uMax, "keyboard"); return; }
      if (k) { ev.preventDefault(); pause(); scrubTo(Math.round(drawU) + k, "keyboard"); }
    });

    panel.built = { xs, ys, clipRect, lines, markers, tips, endLabels, callout, wedgeLabel, hair, hairLabel, hit, m };
  }

  function windowAt(ser, u) {
    return ser.windows.find((w) => u >= w.start && u <= w.end) ?? null;
  }

  function apply() {
    for (const panel of panels) {
      const b = panel.built;
      if (!b) continue;
      const X = b.xs(drawU);
      b.clipRect.setAttribute("width", Math.max(0, X - b.m.l));
      for (const ln of b.lines) {
        const vis = lengthAtX(ln.pts, ln.cum, X);
        if (ln.pattern) {
          ln.el.setAttribute("stroke-dasharray", dashReveal(ln.pattern, vis, ln.total));
          ln.el.setAttribute("stroke-dashoffset", 0);
        } else {
          ln.el.setAttribute("stroke-dasharray", `${ln.total.toFixed(2)} ${(ln.total + 1).toFixed(2)}`);
          ln.el.setAttribute("stroke-dashoffset", (ln.total - vis).toFixed(2));
        }
      }
      for (const mk of b.markers) mk.el.classList.toggle("on", mk.u <= drawU + 1e-6);
      for (const el of b.endLabels) el.el.setAttribute("opacity", drawU >= el.u ? 1 : 0);
      if (b.callout) b.callout.setAttribute("opacity", drawU >= b.callout._x ? 1 : 0);
      if (b.wedgeLabel) b.wedgeLabel.setAttribute("opacity", drawU >= b.wedgeLabel._x ? 1 : 0);
      for (const tip of b.tips) {
        const visible = drawU >= tip.firstU;
        tip.g.setAttribute("opacity", visible ? 1 : 0);
        if (!visible) continue;
        const p = pointAtX(tip.pts, X);
        tip.dot.setAttribute("cx", p[0]); tip.dot.setAttribute("cy", p[1]);
        if (tip.glow) { tip.glow.setAttribute("cx", p[0]); tip.glow.setAttribute("cy", p[1]); }
        const done = drawU >= tip.lastU;
        tip.dot.setAttribute("r", done && !tip.glow ? 2.5 : tip.glow ? 4.6 : 3.6);
      }
      const cu = cursorU ?? drawU;
      const hx = b.xs(cu);
      b.hair.setAttribute("x1", hx); b.hair.setAttribute("x2", hx);
      b.hairLabel.setAttribute("x", hx);
      b.hairLabel.textContent = `u${Math.round(cu)}`;
      b.hit.setAttribute("aria-valuenow", Math.round(drawU));
    }
    renderReadout();
  }

  function renderReadout() {
    const u = Math.round(cursorU ?? drawU);
    readout.replaceChildren();
    for (const t of ["", `u = ${u}`, "anc", "vf_loss"]) h("span", { class: "m3b-rh" }, readout, t);
    for (const ser of series) {
      const w = windowAt(ser, u);
      const r = ser.raw.find((x) => x.u === u);
      const sw = h("span", {}, readout);
      legendSwatch(sw, ser).style.cssText = "width:26px;height:10px";
      const ended = u > ser.raw.at(-1).u ? ` · ended u${ser.raw.at(-1).u}` : " · no data at this u";
      h("span", {}, readout, `${ser.label}${w ? ` · ${w.label} mean` : r ? " · per-update" : ended}`);
      const v = (f, fmt) => (w ? fmt(w[f]) : r ? fmt(r[f]) : "—");
      h("span", { style: `color:${ser.color}` }, readout, v("anc", (x) => pctFrac(x, 2)));
      h("span", { style: `color:${ser.color}` }, readout, v("vf_loss", (x) => x.toFixed(4)));
    }
  }

  function setUpdateInternal(u) {
    drawU = clamp(Number(u) || uMin, uMin, uMax);
    apply();
  }

  function scrubTo(u, source) {
    const prev = drawU;
    setUpdateInternal(u);
    if (Math.abs(prev - drawU) > 1e-9) opts.onUpdateChange?.(drawU, { source });
  }

  function pause() {
    cancel?.();
    cancel = null;
  }

  function play() {
    pause();
    if (reduced) { scrubTo(uMax, "play"); return; }
    const from = drawU >= uMax - 1e-6 ? uMin : drawU;
    cancel = tween({
      from, to: uMax, duration: fullDuration * ((uMax - from) / (uMax - uMin)),
      onFrame: (v) => scrubTo(v, "play"),
      onDone: () => { cancel = null; },
    });
  }

  function rebuildAll() {
    for (const p of panels) {
      const w = Math.round(p.figure.clientWidth);
      if (w && w !== p.width) build(p);
    }
    apply();
  }

  let rafResize = 0;
  const ro = typeof ResizeObserver === "function" ? new ResizeObserver(() => {
    cancelAnimationFrame(rafResize);
    rafResize = requestAnimationFrame(rebuildAll);
  }) : null;
  ro?.observe(root);
  for (const p of panels) build(p);
  apply();

  let io = null;
  if (opts.autoplay !== false && !reduced && typeof IntersectionObserver === "function") {
    io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) {
        io.disconnect();
        io = null;
        if (drawU < uMax) play();
      }
    }, { threshold: 0.35 });
    io.observe(root);
  }

  return {
    element: root,
    domain: { uMin, uMax },
    setUpdate: (u) => { pause(); setUpdateInternal(u); },
    getUpdate: () => drawU,
    play,
    pause,
    dispose() {
      pause();
      ro?.disconnect();
      io?.disconnect();
      cancelAnimationFrame(rafResize);
      root.remove();
    },
  };
}

/* ======================================================== 3. league orbit */

const FIELD_STRATUM = "canonical_field";
// pool member -> LINEAGE_MILESTONES id whose receipt describes that checkpoint
// (spec_c_star = Spec-C* u200, checkpoint 98d78a08 — same sha prefix as the pool file in run provenance)
const MEMBER_RECEIPTS = { e4_field: "e4-field", e4_mirror_clean: "e4-mirror-clean", spec_c_star: "cycle3" };
const DEFAULT_GATED_OUT = [{ id: "e4_direct_mirror", milestoneId: "e4-direct-mirror" }];

function milestone(id) {
  return LINEAGE_MILESTONES.find((m) => m.id === id) ?? null;
}

function milestoneReceipt(m) {
  const rows = [];
  rows.push(["verdict", `${m.verdict}${m.outcome ? ` (${m.outcome})` : ""} · ${m.date}`]);
  if (m.baseline) rows.push(["baseline", m.baseline]);
  if (m.updates != null) rows.push(["updates", String(m.updates)]);
  if (m.mirror) rows.push(["mirror", `${pct100(m.mirror.pct)} [${pct100(m.mirror.ci95[0])}, ${pct100(m.mirror.ci95[1])}] · elo ${signed(m.mirror.elo, 1)}`]);
  if (m.winRate) rows.push(["win rate", `${pct100(m.winRate.pct)} [${pct100(m.winRate.ci95[0])}, ${pct100(m.winRate.ci95[1])}]`]);
  if (m.gain) rows.push(["gain", `${signed(m.gain.pp, 2)}pp [${signed(m.gain.ci95[0], 2)}, ${signed(m.gain.ci95[1], 2)}]`]);
  if (m.worstCaseGain) rows.push(["worst-case gain", `${signed(m.worstCaseGain.pp, 2)}pp [${signed(m.worstCaseGain.ci95[0], 2)}, ${signed(m.worstCaseGain.ci95[1], 2)}]`]);
  if (m.heldOutStepA) rows.push(["held-out step a", `${signed(m.heldOutStepA.pp, 2)}pp [${signed(m.heldOutStepA.ci95[0], 2)}, ${signed(m.heldOutStepA.ci95[1], 2)}]`]);
  if (m.heldOutStepB) rows.push(["held-out step b", `${signed(m.heldOutStepB.pp, 2)}pp [${signed(m.heldOutStepB.ci95[0], 2)}, ${signed(m.heldOutStepB.ci95[1], 2)}]`]);
  const audit = [m.censored != null ? `censored ${m.censored}` : null, m.aborts != null ? `aborts ${m.aborts}` : null, m.cu != null ? `cu ${m.cu}` : null].filter(Boolean);
  if (audit.length) rows.push(["audit", audit.join(" · ")]);
  if (m.checkpoint) rows.push(["checkpoint", m.checkpoint]);
  rows.push(["receipt", m.receipt]);
  return rows;
}

/**
 * mountManimLeagueOrbit(container, opts)
 * opts: { league?: { source?: string, members: [{ id, weight (fraction), stratum: "canonical_field"|"dragapult_variants"|"direct_mirror", milestoneId? }],
 *                    gatedOut?: [{ id, milestoneId }] }   // default: D.CYCLE4_LEAGUE from data.js if exported
 *         hardware?: { large?: string, med?: string }, particleDensity?: number (particles per unit weight, default 40),
 *         reducedMotion?: boolean, onSelect?: (nodeId) => void }
 * returns { select(nodeId|null), dispose(), element }
 */
export function mountManimLeagueOrbit(container, opts = {}) {
  assertContainer(container, "mountManimLeagueOrbit");
  injectStyles();
  const reduced = opts.reducedMotion ?? prefersReducedMotion();
  const league = opts.league ?? D.CYCLE4_LEAGUE ?? null;
  const members = Array.isArray(league?.members) ? league.members.filter((x) => x && typeof x.id === "string" && Number.isFinite(x.weight)) : [];
  const weightSum = members.reduce((a, x) => a + x.weight, 0);
  const hasLeague = members.length > 0;
  const gatedOut = (league?.gatedOut ?? DEFAULT_GATED_OUT).map((g) => ({ ...g, m: milestone(g.milestoneId) })).filter((g) => g.m);
  const { med: AM, large: AL } = ARCH_SPECS;

  const root = h("div", { class: `m3b-root m3b-orbit${reduced ? " m3b-reduced" : ""}`, role: "group", "aria-label": "Cycle 4 role-bound league geometry" }, container);
  const head = h("div", { class: "m3b-head" }, root);
  const field = members.filter((x) => x.stratum === FIELD_STRATUM);
  const mirror = members.filter((x) => x.stratum !== FIELD_STRATUM);
  const sumW = (arr) => arr.reduce((a, x) => a + x.weight, 0);
  const share = (w) => `${Math.round((w / (weightSum || 1)) * 100)}`;
  h("h3", { class: "m3b-title" }, head, hasLeague ? `cycle 4 role-bound league · ${share(sumW(field))}/${share(sumW(mirror))} field/mirror` : "cycle 4 role-bound league");
  tagChip(head, "measurement", league?.source ? `pool weights · ${league.source}` : "gate receipts · LINEAGE_MILESTONES");

  const gridEl = h("div", { class: "m3b-orbit-grid" }, root);
  const figWrap = h("div", {}, gridEl);
  const VB = { w: 720, h: 660 };
  const C = { x: 380, y: 350 };
  const R = 200;
  const svg = s("svg", { viewBox: `0 0 ${VB.w} ${VB.h}`, role: "img", "aria-label": "frozen opponent pool orbiting the Spec-D Large and Spec-D Med challengers" }, figWrap);
  const { ids } = svgDefs(svg);
  const gArcs = s("g", {}, svg);
  const gEdges = s("g", {}, svg);
  const gParticles = s("g", { "pointer-events": "none" }, svg);
  const gNodes = s("g", {}, svg);

  const nodes = [];
  const edges = [];
  const polar = (deg, r) => [C.x + r * Math.sin((deg * Math.PI) / 180), C.y - r * Math.cos((deg * Math.PI) / 180)];
  const arcPath = (a0, a1, r) => {
    const [x0, y0] = polar(a0, r);
    const [x1, y1] = polar(a1, r);
    return `M${x0} ${y0}A${r} ${r} 0 ${a1 - a0 > 180 ? 1 : 0} 1 ${x1} ${y1}`;
  };

  // challengers (area ∝ total params)
  const rL = 30;
  const rM = rL * Math.sqrt(AM.total / AL.total);
  const capsule = { x: C.x - 124, y: C.y - 82, w: 248, h: 186 };
  const capCy = capsule.y + capsule.h / 2;
  s("rect", { x: capsule.x, y: capsule.y, width: capsule.w, height: capsule.h, rx: 46, fill: P.obsidian, "fill-opacity": 0.6, stroke: P.chalk, "stroke-opacity": 0.25, "stroke-dasharray": "4 5" }, gNodes);
  s("text", { x: C.x, y: capsule.y + 22, "text-anchor": "middle", "font-size": 10.5, opacity: 0.7 }, gNodes, "cycle 4 challengers");
  const medHw = opts.hardware?.med ?? (/3080/.test(CURVE_SOURCES.specDMed.source) ? "RTX 3080" : null);
  const largeHw = opts.hardware?.large ?? null;
  const largeLast = ROLLING_CURVES.specDLarge.at(-1);
  const medLast = ROLLING_CURVES.specDMed.at(-1);
  const initLarge = milestone("large-init");
  const initMed = milestone("cycle3");
  const verdictLarge = milestone("spec-d-large");
  const verdictMed = milestone("spec-d-med");
  const verdictRow = (m) => m
    ? ["u240 verdict", `${m.verdict}${m.outcome ? ` (${m.outcome})` : ""} · mirror ${pct100(m.mirror.pct)} vs ${m.baseline} · Step B ${signed(m.heldOutStepB.pp, 2)}pp [${signed(m.heldOutStepB.ci95[0], 2)}, ${signed(m.heldOutStepB.ci95[1], 2)}]`]
    : null;
  const challengers = [
    {
      id: "spec_d_large", title: CURVE_SOURCES.specDLarge.label, x: C.x - 60, y: C.y - 6, r: rL, color: P.gold, shape: "square",
      sub: [`${fmtM(AL.total)} params`, `body ${fmtM(AL.body)}`, largeHw].filter(Boolean),
      receipt: [
        ["params", `${fmtInt(AL.total)} total · ${fmtInt(AL.body)} body`],
        ["init", initLarge ? `${initLarge.label} · ${initLarge.checkpoint}` : "—"],
        ["final window", `${largeLast.label}: anc ${pctFrac(largeLast.anc)} · vf ${largeLast.vf_loss.toFixed(4)}`],
        verdictRow(verdictLarge),
        ["hardware", largeHw ?? "not recorded in data.js"],
        ["source", CURVE_SOURCES.specDLarge.source],
        ["kind", "measurement · telemetry in-league, verdict from paired seat-swapped receipts"],
      ].filter(Boolean),
    },
    {
      id: "spec_d_med", title: `${CURVE_SOURCES.specDMed.label}`, x: C.x + 64, y: C.y - 6, r: rM, color: P.cobalt, shape: "circle",
      sub: [`${fmtM(AM.total)} params`, `body ${fmtM(AM.body)}`, "matched control", medHw].filter(Boolean),
      receipt: [
        ["params", `${fmtInt(AM.total)} total · ${fmtInt(AM.body)} body`],
        ["init", initMed ? `${initMed.label} · ${initMed.checkpoint}` : "—"],
        ["final window", `${medLast.label}: anc ${pctFrac(medLast.anc)} · vf ${medLast.vf_loss.toFixed(4)}`],
        verdictRow(verdictMed),
        ["hardware", medHw ?? "not recorded in data.js"],
        ["source", CURVE_SOURCES.specDMed.source],
        ["kind", "measurement · telemetry in-league, verdict from paired seat-swapped receipts"],
      ].filter(Boolean),
    },
  ];

  const receipt = h("div", { class: "m3b-receipt", "aria-live": "polite" }, figWrap);
  let selected = null;

  function showReceipt(node) {
    receipt.replaceChildren();
    if (!node) {
      h("div", { class: "m3b-note" }, receipt, "hover, tap or focus a node to see its measured receipt from data.js.");
      return;
    }
    h("h5", {}, receipt, node.title);
    const dl = h("dl", {}, receipt);
    for (const [k, v] of node.receipt) { h("dt", {}, dl, k); h("dd", {}, dl, v); }
  }

  function bindNode(g, node) {
    g.setAttribute("tabindex", "0");
    g.setAttribute("role", "button");
    g.setAttribute("aria-label", `${node.title}: show receipt`);
    g.classList.add("m3b-node");
    const sel = () => select(node.id);
    g.addEventListener("mouseenter", () => showReceipt(node));
    g.addEventListener("mouseleave", () => showReceipt(nodes.find((n) => n.id === selected) ?? null));
    g.addEventListener("focus", sel);
    g.addEventListener("click", sel);
    g.addEventListener("keydown", (ev) => { if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); sel(); } });
    node.g = g;
    nodes.push(node);
  }

  for (const c of challengers) {
    const g = s("g", {}, gNodes);
    if (c.shape === "square") {
      s("rect", { x: c.x - c.r - 6, y: c.y - c.r - 6, width: 2 * c.r + 12, height: 2 * c.r + 12, fill: c.color, "fill-opacity": 0.22, filter: `url(#${ids.glow})`, class: reduced ? null : "m3b-tip-glow" }, g);
    }
    drawMarker(g, c.shape, c.x, c.y, c.r, { fill: c.color, "fill-opacity": 0.92, stroke: P.chalk, "stroke-width": 1.5, class: "m3b-node-shape" });
    const t = s("text", { x: c.x, y: c.y + Math.max(rL, c.r) + 20, "text-anchor": "middle", "font-size": 13, "font-weight": 600, class: "m3b-halo" }, g, c.title);
    t.style.fill = c.color;
    c.sub.forEach((line, i) => s("text", { x: c.x, y: c.y + Math.max(rL, c.r) + 36 + i * 14, "text-anchor": "middle", "font-size": 10.5, opacity: 0.8, class: "m3b-halo" }, g, line));
    bindNode(g, c);
  }

  // ring
  const GAP_GATE = 30;
  const GAP_SPLIT = 6;
  const gateAngle = 315; // inter-arc gap that hosts the gated-out node
  if (hasLeague) {
    const usable = 360 - GAP_GATE - GAP_SPLIT;
    const per = usable / weightSum;
    let a = gateAngle + GAP_GATE / 2;
    const arcs = [];
    for (const [grp, label, dashed] of [[field, "canonical_field", false], [mirror, "mirror", true]]) {
      if (!grp.length) continue;
      const a0 = a;
      for (const mbr of grp) {
        const span = mbr.weight * per;
        mbr._angle = a + span / 2;
        a += span;
      }
      arcs.push({ a0, a1: a, label, dashed, w: sumW(grp) });
      a += GAP_SPLIT;
    }
    const nodeR = (w) => 7 + 20 * Math.sqrt(w / Math.max(...members.map((x) => x.weight)));
    for (const arc of arcs) {
      s("path", { d: arcPath(arc.a0, arc.a1, R), fill: "none", stroke: arc.dashed ? P.slate : P.chalk, "stroke-opacity": arc.dashed ? 0.8 : 0.5, "stroke-width": 3, "stroke-dasharray": arc.dashed ? "9 6" : null }, gArcs);
      // label rides the ring in the widest node-free stretch of this arc
      const grp = members.filter((x) => x._angle >= arc.a0 && x._angle <= arc.a1).sort((a, b) => a._angle - b._angle);
      const degOf = (x) => ((nodeR(x.weight) + 4) / R) * (180 / Math.PI);
      const stops = [[arc.a0, arc.a0], ...grp.map((x) => [x._angle - degOf(x), x._angle + degOf(x)]), [arc.a1, arc.a1]];
      let best = { span: -1, mid: (arc.a0 + arc.a1) / 2 };
      for (let k = 1; k < stops.length; k++) {
        const span = stops[k][0] - stops[k - 1][1];
        if (span > best.span) best = { span, mid: (stops[k - 1][1] + stops[k][0]) / 2 };
      }
      const half = Math.min(32, Math.max(10, best.span / 2));
      const bottom = Math.cos((best.mid * Math.PI) / 180) < 0;
      const pid = uid("arc");
      const rr = bottom ? R + 17 : R + 7;
      const [x0, y0] = polar(bottom ? best.mid + half : best.mid - half, rr);
      const [x1, y1] = polar(bottom ? best.mid - half : best.mid + half, rr);
      s("path", { id: pid, d: `M${x0} ${y0}A${rr} ${rr} 0 0 ${bottom ? 0 : 1} ${x1} ${y1}`, fill: "none" }, gArcs);
      const tl = s("text", { "font-size": 11.5, class: "m3b-math m3b-halo" }, gArcs);
      s("textPath", { href: `#${pid}`, startOffset: "50%", "text-anchor": "middle" }, tl, `${arc.label} · ${share(arc.w)}%`);
      tl.style.fill = arc.dashed ? P.slate : P.chalk;
    }
    const maxW = Math.max(...members.map((x) => x.weight));
    const density = opts.particleDensity ?? 40;
    for (const mbr of members) {
      const r = 7 + 20 * Math.sqrt(mbr.weight / maxW);
      const [x, y] = polar(mbr._angle, R);
      const isField = mbr.stratum === FIELD_STRATUM;
      const stroke = isField ? P.chalk : P.slate;
      const g = s("g", {}, gNodes);
      s("circle", { cx: x, cy: y, r, fill: P.panel, stroke, "stroke-width": 2, "stroke-dasharray": mbr.stratum === "direct_mirror" ? "4 3" : null, class: "m3b-node-shape" }, g);
      if (mbr.stratum === "dragapult_variants") s("circle", { cx: x, cy: y, r: Math.max(2, r - 4), fill: "none", stroke, "stroke-width": 1 }, g);
      if (isField) s("circle", { cx: x, cy: y, r: Math.max(2, r - 3), fill: `url(#${ids.dots})` }, g);
      const ang = mbr._angle;
      const [tx, ty] = polar(ang, R + r + 14);
      const sinA = Math.sin((ang * Math.PI) / 180);
      const anchor = sinA > 0.25 ? "start" : sinA < -0.25 ? "end" : "middle";
      const cosA = Math.cos((ang * Math.PI) / 180);
      const baseY = cosA > 0.6 ? ty - 12 : cosA < -0.6 ? ty + 8 : ty - 2;
      s("text", { x: tx, y: baseY, "text-anchor": anchor, "font-size": 13, class: "m3b-halo" }, g, mbr.id);
      s("text", { x: tx, y: baseY + 15, "text-anchor": anchor, "font-size": 11.5, opacity: 0.75, class: "m3b-halo" }, g, `${(mbr.weight * 100).toFixed(0)}%`);
      const msId = mbr.milestoneId ?? MEMBER_RECEIPTS[mbr.id];
      const ms = msId ? milestone(msId) : null;
      bindNode(g, {
        id: mbr.id, title: `${mbr.id} · ${(mbr.weight * 100).toFixed(0)}% · ${mbr.stratum}`,
        receipt: ms
          ? [["checkpoint receipt", ms.label], ...milestoneReceipt(ms), ["pool weight", `${(mbr.weight * 100).toFixed(0)}%${league.source ? ` · ${league.source}` : ""}`]]
          : [["receipt", "no gate receipt for this frozen checkpoint in data.js"], ["pool weight", `${(mbr.weight * 100).toFixed(0)}%${league.source ? ` · ${league.source}` : ""}`]],
      });
      // directed edge: pool member -> challenger capsule
      const dir = [C.x - x, capCy - y];
      const len = Math.hypot(...dir);
      const ux = dir[0] / len;
      const uy = dir[1] / len;
      const p0 = [x + ux * (r + 3), y + uy * (r + 3)];
      const tHit = Math.min(Math.abs((capsule.w / 2 + 6) / (ux || 1e-9)), Math.abs((capsule.h / 2 + 6) / (uy || 1e-9)));
      const p2 = [C.x - ux * tHit, capCy - uy * tHit];
      const curl = 0.18;
      const p1 = [(p0[0] + p2[0]) / 2 - (p2[1] - p0[1]) * curl, (p0[1] + p2[1]) / 2 + (p2[0] - p0[0]) * curl];
      s("path", { d: `M${p0[0]} ${p0[1]}Q${p1[0]} ${p1[1]} ${p2[0]} ${p2[1]}`, fill: "none", stroke, "stroke-opacity": 0.28, "stroke-width": 1 + 5 * (mbr.weight / maxW), "marker-end": `url(#${isField ? ids.arrow : ids.arrowMuted})` }, gEdges);
      const n = Math.max(1, Math.round(mbr.weight * density));
      const dots = Array.from({ length: n }, (_, i) => ({ s0: i / n, el: s("circle", { r: 2, fill: stroke, "fill-opacity": 0.85 }, gParticles) }));
      edges.push({ p0, p1, p2, dots });
    }
  } else {
    s("circle", { cx: C.x, cy: C.y, r: R, fill: "none", stroke: P.chalk, "stroke-opacity": 0.25, "stroke-dasharray": "3 7" }, gArcs);
    const tl = s("text", { x: C.x, y: C.y - R + 34, "text-anchor": "middle", "font-size": 13, class: "m3b-halo" }, gArcs, "league weights not exported by data.js");
    tl.style.fill = "#FF9F6B";
    s("text", { x: C.x, y: C.y - R + 52, "text-anchor": "middle", "font-size": 11.5, opacity: 0.75, class: "m3b-halo" }, gArcs, "pass opts.league or export CYCLE4_LEAGUE");
  }

  // gated-out nodes: outside the ring in the gate gap, no edge into the pool
  gatedOut.forEach((go, i) => {
    const m = go.m;
    const ciLo = m.mirror?.ci95?.[0];
    const [gx, gy] = polar(gateAngle, R + 96 + i * 60);
    const [bx0, by0] = polar(gateAngle - 9, R + 26);
    const [bx1, by1] = polar(gateAngle + 9, R + 26);
    const g = s("g", {}, gNodes);
    const [ex, ey] = polar(gateAngle, R + 34);
    s("path", { d: `M${gx} ${gy}L${ex} ${ey}`, stroke: P.slate, "stroke-opacity": 0.5, "stroke-dasharray": "2 5", fill: "none" }, g);
    s("line", { x1: bx0, y1: by0, x2: bx1, y2: by1, stroke: "#FF9F6B", "stroke-width": 3, "stroke-linecap": "round" }, g);
    s("circle", { cx: gx, cy: gy, r: 15, fill: P.obsidian, stroke: P.slate, "stroke-width": 1.5, "stroke-dasharray": "3 3", class: "m3b-node-shape" }, g);
    s("path", { d: `M${gx - 6} ${gy - 6}L${gx + 6} ${gy + 6}M${gx + 6} ${gy - 6}L${gx - 6} ${gy + 6}`, stroke: "#FF9F6B", "stroke-width": 2 }, g);
    const lines = [
      [m.label, 13, 1],
      [`${m.verdict}${m.outcome ? ` · ${m.outcome}` : ""} — gated out, zero leak`, 11.5, 0.85],
      m.mirror ? [`${pct100(m.mirror.pct)} [${pct100(m.mirror.ci95[0])}, ${pct100(m.mirror.ci95[1])}]${ciLo != null && ciLo < 50 ? " · CI lo < 50%" : ""}`, 11.5, 0.85] : null,
    ].filter(Boolean);
    lines.forEach(([txt, fs, op], k) => s("text", { x: gx, y: gy - 24 - (lines.length - 1 - k) * 15, "text-anchor": "middle", "font-size": fs, opacity: op, class: "m3b-halo" }, g, txt));
    bindNode(g, {
      id: go.id, title: `${m.label} · gated out`,
      receipt: [...milestoneReceipt(m), ["gate", `${ciLo != null && ciLo < 50 ? `CI lo ${pct100(ciLo)} < 50% → ` : ""}not in the frozen pool (zero training leak)`]],
    });
  });

  // legend
  const legendEl = h("div", { class: "m3b-legend" }, figWrap);
  const lgItem = (draw, text) => { const it = h("span", {}, legendEl); const sv = s("svg", { viewBox: "0 0 30 12", "aria-hidden": "true" }, it); draw(sv); h("span", {}, it, text); };
  lgItem((sv) => drawMarker(sv, "square", 15, 6, 5, { fill: P.gold }), "Spec-D Large (area ∝ params)");
  lgItem((sv) => drawMarker(sv, "circle", 15, 6, 4, { fill: P.cobalt }), "Spec-D Med");
  lgItem((sv) => { s("circle", { cx: 15, cy: 6, r: 4.5, fill: "none", stroke: P.chalk, "stroke-width": 1.5 }, sv); }, "canonical_field (solid ring)");
  lgItem((sv) => { s("circle", { cx: 15, cy: 6, r: 4.5, fill: "none", stroke: P.slate, "stroke-width": 1.5 }, sv); s("circle", { cx: 15, cy: 6, r: 2, fill: "none", stroke: P.slate }, sv); }, "dragapult_variants (double ring)");
  lgItem((sv) => { s("circle", { cx: 15, cy: 6, r: 4.5, fill: "none", stroke: P.slate, "stroke-width": 1.5, "stroke-dasharray": "2 2" }, sv); }, "direct_mirror (dashed ring)");
  h("span", { class: "m3b-dim" }, legendEl, "node area & edge width ∝ pool weight · particles ∝ sampling weight");

  // Ditto 5.2 ruler — segregated, no edges into the league
  const ruler = h("aside", { class: "m3b-ruler", "aria-label": "Ditto 5.2 post-hoc eval-only yardstick" }, gridEl);
  h("h4", {}, ruler, "Ditto 5.2 · post\u2011hoc eval\u2011only yardstick");
  h("p", {}, ruler, "0% training contamination — never sampled in the league, never used for selection. win rates of each Ditto 6 checkpoint against it (solid tick = 50% parity):");
  for (const m of LINEAGE_MILESTONES.filter((x) => x.yardstick)) {
    const y = m.yardstick;
    const row = h("div", { class: "m3b-ruler-row" }, ruler);
    h("b", {}, row, `${m.label}${m.outcome ? ` · ${m.outcome}` : ""}`);
    for (const [k, v] of [["field", y.field], ["mirror", y.mirror]]) {
      if (!v) continue;
      const vsHalf = v.ci95[0] > 50 ? " · ahead" : v.ci95[1] < 50 ? "" : " · CI spans 50%";
      h("div", {}, row, `${k} ${pct100(v.pct)} [${pct100(v.ci95[0])}, ${pct100(v.ci95[1])}]${vsHalf}`);
      const bar = h("div", { class: "m3b-ruler-bar", role: "presentation" }, row);
      h("i", { style: `width:${clamp(v.pct, 0, 100)}%` }, bar);
    }
  }

  function select(id) {
    selected = id;
    for (const n of nodes) n.g.classList.toggle("sel", n.id === id);
    showReceipt(nodes.find((n) => n.id === id) ?? null);
    opts.onSelect?.(id);
  }
  showReceipt(null);

  // particles
  const quad = (e, t) => {
    const u = 1 - t;
    return [u * u * e.p0[0] + 2 * u * t * e.p1[0] + t * t * e.p2[0], u * u * e.p0[1] + 2 * u * t * e.p1[1] + t * t * e.p2[1]];
  };
  const placeParticles = (time) => {
    for (const e of edges) {
      for (const d of e.dots) {
        const t = (d.s0 + time * 0.16) % 1;
        const [x, y] = quad(e, t);
        d.el.setAttribute("cx", x.toFixed(1));
        d.el.setAttribute("cy", y.toFixed(1));
        d.el.setAttribute("fill-opacity", (0.85 * Math.sin(Math.PI * t)).toFixed(2));
      }
    }
  };
  placeParticles(0.31);
  let raf = 0;
  let visible = true;
  const loop = (ts) => {
    placeParticles(ts / 1000);
    raf = requestAnimationFrame(loop);
  };
  const startLoop = () => { if (!raf && !reduced && visible && edges.length && !document.hidden) raf = requestAnimationFrame(loop); };
  const stopLoop = () => { cancelAnimationFrame(raf); raf = 0; };
  const onVis = () => (document.hidden ? stopLoop() : startLoop());
  document.addEventListener("visibilitychange", onVis);
  let io = null;
  if (typeof IntersectionObserver === "function") {
    io = new IntersectionObserver((entries) => {
      visible = entries.some((e) => e.isIntersecting);
      if (visible) startLoop(); else stopLoop();
    });
    io.observe(root);
  } else startLoop();

  return {
    element: root,
    select,
    dispose() {
      stopLoop();
      io?.disconnect();
      document.removeEventListener("visibilitychange", onVis);
      root.remove();
    },
  };
}
