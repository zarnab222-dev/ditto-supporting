// ditto 6 · live observatory — tracker command deck.
// polls live.json / nightly.json / autoresearch.json every 20 s; blank beats stale.
"use strict";

const GIST_BASE = "https://gist.githubusercontent.com/zarnab222-dev/5ed601b0816b7f3a5fa5ff536b476f75/raw";
const LIVE_URL = GIST_BASE + "/live.json";
const NIGHTLY_URL = GIST_BASE + "/nightly.json";
const AUTORESEARCH_URL = GIST_BASE + "/autoresearch.json";
const POLL_MS = 20000;
const STALE_S = 300; // live heartbeat freshness
const NIGHTLY_STALE_S = 600; // nightly publisher cadence is ~5 min
const CU_STALE_S = 1800; // cu balance moves slowly; still never shown past 30 min
const RECEIPTS = "https://github.com/zarnab222-dev/ditto/blob/main/ledger/receipts/";
// Ditto 6 frontier (Spec-D Large u240) + the pre-registered Arceus target band
const D6_CKPT = "6c185879";
const ARCEUS_TARGET = [1850, 2000];
// /tracker sets <html data-default-tab="ranked">; "/" falls back to training
const DEFAULT_TAB = document.documentElement.dataset.defaultTab || window.__DITTO_DEFAULT_TAB__ || "training";
const SVGNS = "http://www.w3.org/2000/svg";

// ---------------------------------------------------------------------------
// verified Ditto 6 lineage (ledger/LEDGER.md, measurement receipts). Ditto 5.2 columns are
// post-hoc eval-only yardstick numbers (zero_training_contamination=true).
const LADDER = [
  { id: "tick1", name: "Tick 1 u80", sub: "Hammers · first tick", date: "2026-12-05", arch: "other", verdict: "fail",
    inc: null, stepB: "+9.62 pp [+6.41, +12.84]", m52: [5.66, 3.71, 7.62], f52: [43.86, 41.64, 46.17], ckpt: "b844bcb9", receipt: "tick1_u80_eval.json" },
  { id: "a", name: "Spec-A* u280", sub: "cycle 1", date: "2026-12-06", arch: "other", verdict: "promoted",
    inc: [51.37, 47.27, 55.47, "+9.5"], stepB: "+15.92 pp [+12.68, +19.16]", m52: [13.48, 10.74, 16.41], f52: [56.74, 54.38, 59.14], ckpt: "45588ba8", receipt: "cycle1_spec_a_promote.json" },
  { id: "b", name: "Spec-B* u240", sub: "cycle 2", date: "2026-12-07", arch: "other", verdict: "promoted",
    inc: [71.09, 67.38, 74.80, "+156.3"], stepB: "+8.22 pp [+4.84, +11.71]", m52: [26.17, 22.66, 29.88], f52: [64.08, 61.63, 66.58], ckpt: "871b1b3b", receipt: "cycle2_spec_b_promote.json" },
  { id: "c", name: "Spec-C* u200", sub: "cycle 3", date: "2026-12-08", arch: "other", verdict: "promoted",
    inc: [56.45, 52.54, 60.35, "+45.1"], stepB: "−1.76 pp [−4.87, +1.33]", m52: [32.03, 28.52, 35.74], f52: [68.34, 65.99, 70.65], ckpt: "98d78a08", receipt: "cycle3_spec_c_promote.json" },
  { id: "linit", name: "Large-init", sub: "8M pure Spec-C* distill · cycle 4", date: "2026-12-08", arch: "large", verdict: "pass",
    inc: [50.39, 46.88, 54.30, "+2.7"], stepB: "−4.12 pp [−7.44, −0.81]", m52: [31.64, 28.12, 35.55], f52: [67.48, 64.93, 69.96], ckpt: "c8fda41f", receipt: "cycle4_large_init_8m_promote.json" },
  { id: "dmed", name: "Spec-D Med u240", sub: "matched control · 2.63M body", date: "2026-12-09", arch: "med", verdict: "recorded",
    inc: [55.86, 51.95, 59.77, "+40.9"], stepB: "+1.38 pp [−1.81, +4.55]", m52: [41.41, 37.70, 45.12], f52: [75.77, 73.54, 77.95], ckpt: "94a0ce0f", receipt: "cycle4_spec_d_med_promote.json" },
  { id: "dlarge", name: "Spec-D Large u240", sub: "frontier · 10.65M body", date: "2026-12-09", arch: "large", verdict: "promoted", frontier: true,
    inc: [62.70, 58.98, 66.41, "+90.2"], stepB: "+3.15 pp [+0.16, +6.29]", m52: [51.56, 47.85, 55.47], f52: [80.20, 78.08, 82.28], ckpt: "6c185879", receipt: "cycle4_spec_d_large_promote.json" },
  { id: "pimc", name: "Spec-D Large + CRN-PIMC W=8", sub: "eval-time search · 128g", date: "2026-12-09", arch: "large", verdict: "recorded",
    inc: [60.94, 53.12, 68.75, "+77.2"], incLabel: "search lift vs Large greedy", stepB: null, m52: [60.16, 53.12, 67.19], f52: null, ckpt: "6c185879", receipt: "cycle4_spec_d_large_pimc_vs_52.json" },
];

// ---------------------------------------------------------------------------
const S = {
  live: null, nightly: null, ar: null,
  err: { live: null, nightly: null, ar: null },
  lastFetch: null, fetching: false,
  tab: DEFAULT_TAB, arch: "large", archUser: false,
  curveMetric: "anc", curveStalled: false,
  eloScope: "latest", gFilter: "latest", gLimit: 25, ladderMetric: "mirror",
  hero: null,
};
const reducedParam = new URLSearchParams(location.search).get("reducedMotion") === "1";

// ---------- helpers ----------
const $ = (s) => document.querySelector(s);
const isNum = (v) => typeof v === "number" && Number.isFinite(v);
const arr = (v) => (Array.isArray(v) ? v : []);
const obj = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : {});
const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmt = (v, d = 0) => (isNum(v) ? v.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d }) : "—");
const fmtInt = (v) => (isNum(v) ? Math.round(v).toLocaleString("en-US") : "—");
const pct = (v, d = 1) => (isNum(v) ? (v * 100).toFixed(d) + "%" : "—");
const signed = (v, d = 0, unit = "") => {
  if (!isNum(v)) return "—";
  const r = Number(v.toFixed(d));
  if (r === 0) return "±" + Math.abs(r).toFixed(d) + unit;
  return (r > 0 ? "+" : "−") + Math.abs(r).toFixed(d) + unit;
};
const kfmt = (v) => (!isNum(v) ? "—" : v >= 1e6 ? (v / 1e6).toFixed(1) + "M" : v >= 1e3 ? (v / 1e3).toFixed(1) + "k" : String(Math.round(v)));
const nowS = () => Date.now() / 1000;
const parseUtc = (s) => { if (!s) return null; const t = Date.parse(s); return Number.isFinite(t) ? t / 1000 : null; };
function ago(sec) {
  if (!isNum(sec)) return "—";
  const d = Math.max(0, nowS() - sec);
  if (d < 60) return Math.round(d) + "s ago";
  if (d < 3600) return Math.round(d / 60) + "m ago";
  if (d < 86400) return (d / 3600).toFixed(1) + "h ago";
  return Math.round(d / 86400) + "d ago";
}
function dur(sec) {
  if (!isNum(sec)) return "—";
  const m = Math.floor(sec / 60), s = Math.round(sec % 60);
  return m ? `${m}m ${String(s).padStart(2, "0")}s` : `${s}s`;
}
const dtf = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
const fmtDate = (sec) => (isNum(sec) ? dtf.format(new Date(sec * 1000)).toLowerCase() : "—");
function niceStep(span, target) {
  const raw = span / Math.max(1, target);
  const mag = Math.pow(10, Math.floor(Math.log10(raw || 1)));
  const n = raw / mag;
  return (n < 1.5 ? 1 : n < 3 ? 2 : n < 7 ? 5 : 10) * mag;
}
const isD6 = (m) => /\bditto\s*6\b/i.test(String(m || "")) || /\bspec-[a-z]/i.test(String(m || ""));
// a game belongs to Ditto 6 by label or by known Ditto 6 checkpoint hashes — never legacy Ditto 5.2 games
const isD6Game = (g) => isD6(g && (g.model_label || g.model)) || String((g && g.checkpoint_sha256) || "").toLowerCase().startsWith(D6_CKPT);
function latestIteration() {
  const L = obj(S.live), am = obj(L.active_model), mt = obj(L.model_totals);
  const rankedGames = arr(L.games).filter((g) => g && g.mode === "ranked" && (g.model_label || g.checkpoint_sha256));
  const newestGame = rankedGames[0] || {};
  const byModel = arr(obj(L.elo_tracker).by_model);
  const newestBm = byModel[byModel.length - 1] || {};
  const label = String(am.model_label || mt.model_label || newestGame.model_label || newestBm.model_label || "").trim();
  const sha = String(am.checkpoint_sha256 || mt.checkpoint_sha256 || newestGame.checkpoint_sha256 || "").trim().toLowerCase();
  const m = label.match(/\b(spec-[a-z0-9*]+)/i);
  const shortBtn = m ? m[1] : (label ? shortModel(label).slice(0, 18) : "latest");
  return { label, sha, sha8: sha.slice(0, 8), shortBtn };
}
function matchesLatestModel(label, sha) {
  const info = latestIteration();
  const s = String(label || "").trim().toLowerCase();
  const h = String(sha || "").trim().toLowerCase();
  if (info.sha8 && h && h.startsWith(info.sha8)) return true;
  if (info.label && s && s === info.label.toLowerCase()) return true;
  return false;
}
const prettyModel = (m) => String(m || "?").replace(/^Ditto\s*6\s*[-–·]\s*/i, "Ditto 6 · ");
const shortModel = (m) => String(m || "?").replace(/^Ditto\s*6\s*[-–·]\s*/i, "").replace(/^Ditto\s+/, "");
const archOf = (s) => (/large/i.test(String(s || "")) ? "large" : /\bmed\b|medium/i.test(String(s || "")) ? "med" : "other");
function standby(title, body) {
  return `<div class="standby"><span class="ring" aria-hidden="true"><i></i></span><p><b>${title}</b>${body}</p></div>`;
}
function safe(fn) { try { fn(); } catch (e) { console.warn("render skipped:", e && e.message); } }

// ---------- feed freshness ----------
const liveT = () => parseUtc(obj(S.live).updated_utc);
const nightlyT = () => { const n = obj(S.nightly); return isNum(n.updated_epoch) ? n.updated_epoch : parseUtc(n.updated_utc); };
const arT = () => parseUtc(obj(S.ar).updated_utc);
const fresh = (t, lim = STALE_S) => isNum(t) && nowS() - t < lim;
const liveFresh = () => fresh(liveT());
const nightlyFresh = () => fresh(nightlyT(), NIGHTLY_STALE_S);
const arFresh = () => fresh(arT());

const turnTxt = () => { const t = obj(obj(S.live).match).turn; return isNum(t) ? "T" + t : "match starting"; };
function inGame() { const L = obj(S.live); return L.state === "playing" && !!L.match && liveFresh(); }
function rankedActive() {
  const L = obj(S.live);
  const idle = ["idle", "stopped", "disabled", "error", "off", "paused", "offline"];
  return !!L.enabled && liveFresh() && !!L.state && !idle.includes(String(L.state).toLowerCase());
}
const curModel = () => obj(obj(S.live).active_model).model_label || obj(obj(S.live).model_totals).model_label || null;
function liveRuns() { return nightlyFresh() ? arr(obj(S.nightly).live).filter((r) => r && r.state !== "stale") : []; }
function stalledRuns() {
  const n = obj(S.nightly);
  const stale = arr(n.stale);
  // a "live" entry inside a stale feed is itself stalled
  return nightlyFresh() ? stale : stale.concat(arr(n.live));
}
function scratchLive() {
  const X = obj(obj(S.ar).scratch);
  return X.task_state === "Running" && arFresh() ? X : null;
}
function cuData() {
  // newest fresh compute_units block across feeds; null when all stale
  const cands = [];
  const lc = obj(obj(S.live).compute_units), ac = obj(obj(S.ar).compute_units);
  if (isNum(lc.balance)) cands.push({ t: parseUtc(lc.updated_utc) ?? liveT(), balance: lc.balance, active: lc.active_assignments, rate: lc.rate_per_hour, gpu: lc.active_gpu, runway: lc.runway_hours, pool: lc.pool_total, used: lc.project_used });
  if (isNum(ac.balance)) cands.push({ t: parseUtc(ac.updated_utc) ?? arT(), balance: ac.balance, active: ac.active_assignments, rate: ac.rate_per_hour, gpu: ac.active_gpu, runway: ac.runway_hours, pool: ac.pool_total, used: ac.project_used });
  const nc = obj(obj(S.nightly).colab);
  if (isNum(nc.balance)) cands.push({ t: nightlyT(), balance: nc.balance, active: nc.active, rate: nc.rate, gpu: nc.gpu, runway: nc.runway_h });
  const ok = cands.filter((c) => fresh(c.t, CU_STALE_S)).sort((a, b) => b.t - a.t);
  return ok[0] || null;
}
function gpuData() {
  if (nightlyFresh() && obj(S.nightly).local_gpu) return { ...obj(S.nightly).local_gpu, t: nightlyT() };
  if (arFresh() && obj(S.ar).gpu) return { ...obj(S.ar).gpu, t: arT() };
  return null;
}

// ---------- heartbeat pills + pulse ----------
function setPill(id, on, text, warn) {
  const el = $(id);
  el.querySelector(".dot").className = "dot" + (on ? " on" : warn ? " warn" : "");
  el.querySelector(".v").textContent = text;
}
function renderPills() {
  const runs = liveRuns();
  if (!S.nightly) setPill("#pill-train", false, S.err.nightly ? "offline" : "loading…", !!S.err.nightly);
  else if (runs.length) { const r = runs[0]; setPill("#pill-train", true, `${r.title} · u${r.update}/${r.target_updates}${runs.length > 1 ? ` +${runs.length - 1}` : ""}`); }
  else if (scratchLive()) setPill("#pill-train", true, `autoresearch · ${scratchLive().active_arm || "running"}`);
  else setPill("#pill-train", false, nightlyFresh() ? "standby" : "feed stale", !nightlyFresh());

  const L = obj(S.live);
  if (!S.live) setPill("#pill-ranked", false, S.err.live ? "offline" : "loading…", !!S.err.live);
  else if (inGame()) setPill("#pill-ranked", true, `${turnTxt()} · win ${pct(L.win_prob, 1)}`);
  else if (rankedActive()) setPill("#pill-ranked", true, String(L.state));
  else setPill("#pill-ranked", false, liveFresh() ? "standby" : "feed stale", !liveFresh());

  const cu = cuData();
  if (cu) setPill("#pill-cu", (cu.active || 0) > 0, `${fmt(cu.balance, 2)} CU${(cu.active || 0) > 0 ? ` · ${cu.active} active` : ""}`);
  else setPill("#pill-cu", false, S.live || S.nightly || S.ar ? "stale" : "loading…", !!(S.live || S.nightly || S.ar));
}

function pcard(id, k, v, s, isStandby) {
  const el = $(id);
  el.className = "pcard" + (isStandby ? " idle" : "");
  el.innerHTML = `<div class="k">${k}</div><div class="v">${v}</div><div class="s">${s}</div>`;
}
function renderPulse() {
  const cu = cuData();
  if (cu) {
    const act = (cu.active || 0) > 0;
    pcard("#pc-cu", `<i class="dot${act ? " on" : ""}"></i>colab cu`, `${fmt(cu.balance, 2)} <span class="muted" style="font-size:.8em;font-weight:400">CU</span>`,
      act ? `${esc(String(cu.gpu || "gpu").toUpperCase())} · ${fmt(cu.rate, 2)}/h${isNum(cu.runway) ? ` · ${fmt(cu.runway, 1)} h runway` : ""}` : `0 active assignments · ${ago(cu.t)}`, !act);
  } else pcard("#pc-cu", `<i class="dot"></i>colab cu`, "—", "no fresh balance", true);

  const g = gpuData();
  if (g) {
    pcard("#pc-gpu", `<i class="dot${(g.util_pct || 0) > 5 ? " on" : ""}"></i>RTX 3080`, `${fmt(g.util_pct, 0)}% · ${fmt(g.power_w, 0)} W`,
      `${fmt(g.temp_c, 0)} °C · ${isNum(g.vram_used_mb) ? (g.vram_used_mb / 1024).toFixed(1) : "—"}/${isNum(g.vram_total_mb) ? (g.vram_total_mb / 1024).toFixed(0) : "—"} GB · ${ago(g.t)}`, (g.util_pct || 0) <= 5);
  } else pcard("#pc-gpu", `<i class="dot"></i>RTX 3080`, "—", "no fresh telemetry", true);

  const runs = liveRuns(), L = obj(S.live);
  if (runs.length) {
    const r = runs[0];
    pcard("#pc-run", `<i class="dot on"></i>active run`, `${esc(r.title)} · u${r.update}/${r.target_updates}`, `anc ${pct(r.anc, 1)} · ${fmtInt(r.dps)} dec/s · ${esc(r.hardware || "")}`, false);
  } else if (inGame()) {
    pcard("#pc-run", `<i class="dot on"></i>ranked · live match`, `${turnTxt()} · win ${pct(L.win_prob, 1)}`, `vs ${esc(L.opponent_archetype || "opponent pending")} · ${esc(shortModel(curModel()))}`, false);
  } else if (rankedActive()) {
    pcard("#pc-run", `<i class="dot on"></i>ranked`, esc(L.state), `queue · ${esc(shortModel(curModel()))}`, false);
  } else pcard("#pc-run", `<i class="dot"></i>active run / ranked`, "standby", "no live run · no active match", true);
}

// ---------- 3d hologram ----------
function heroTelemetry() {
  const runs = liveRuns(), L = obj(S.live);
  if (runs.length) {
    const r = runs[0];
    return { mode: "training", active: true, anc: r.anc ?? null, vfLoss: r.vf ?? null, dps: r.dps ?? null, winProb: null, stateLabel: `training · ${String(r.title).toLowerCase()} u${r.update}/${r.target_updates}` };
  }
  if (inGame()) {
    return { mode: "ranked", active: true, anc: null, vfLoss: null, dps: null, winProb: isNum(L.win_prob) ? L.win_prob : null, stateLabel: `ranked · ${turnTxt().toLowerCase()} · win ${pct(L.win_prob, 0)}` };
  }
  return { mode: "idle", active: false, anc: null, vfLoss: null, dps: null, winProb: null, stateLabel: "standby · no live run" };
}
function renderHolo() {
  if (!$("#holo-read")) return; // /tracker has no hologram
  const t = heroTelemetry();
  const parts = [`<span>mode <b>${t.mode === "idle" ? "standby" : t.mode}</b></span>`];
  if (t.mode === "training") parts.push(`<span>anc <b>${pct(t.anc, 1)}</b></span>`, `<span>vf <b>${fmt(t.vfLoss, 3)}</b></span>`, `<span><b>${fmtInt(t.dps)}</b> dec/s</span>`);
  if (t.mode === "ranked") parts.push(`<span>win <b>${pct(t.winProb, 1)}</b></span>`);
  $("#holo-read").innerHTML = parts.join("");
  if (!S.archUser) {
    const src = liveRuns()[0]?.title || curModel();
    const a = archOf(src);
    if (a !== "other" && a !== S.arch) setArch(a, false);
  }
  if (S.hero) S.hero.setTelemetry(t);
}
function setArch(a, user) {
  S.arch = a;
  if (user) S.archUser = true;
  document.querySelectorAll("#arch-seg button").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.arch === a)));
  if (S.hero) S.hero.setArch(a);
}
$("#arch-seg")?.addEventListener("click", (e) => { const b = e.target.closest("button[data-arch]"); if (b) setArch(b.dataset.arch, true); });

async function mountHero() {
  if (!$("#holo")) return;
  try {
    const mod = await import("/tracker/js/stage3d.js");
    S.hero = mod.createTracker3DHero($("#holo"), {
      arch: S.arch, vfLossScale: 0.15, fitPadding: 0.9,
      reducedMotion: reducedParam ? true : undefined,
      telemetry: heroTelemetry(),
      onFallback: (err) => console.info("hologram: 2d fallback", err && err.message),
    });
    S.hero.setTelemetry(heroTelemetry());
  } catch (e) {
    console.info("hologram unavailable", e && e.message);
  }
}

// ---------- svg helpers ----------
function svgOpen(W, H) { return `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" xmlns="${SVGNS}">`; }
const f1 = (n) => n.toFixed(1);
function mark(cls, cx, cy, r, extra = "") {
  if (cls === "large") return `<rect class="mk large" x="${f1(cx - r)}" y="${f1(cy - r)}" width="${f1(2 * r)}" height="${f1(2 * r)}"${extra}/>`;
  if (cls === "med") return `<circle class="mk med" cx="${f1(cx)}" cy="${f1(cy)}" r="${f1(r)}"${extra}/>`;
  return `<path class="mk other" d="M${f1(cx)},${f1(cy - r * 1.15)}L${f1(cx + r * 1.1)},${f1(cy + r * 0.85)}L${f1(cx - r * 1.1)},${f1(cy + r * 0.85)}Z"${extra}/>`;
}
// crosshair interaction shared by all charts: pointer + keyboard over an ordered list of x positions.
function bindCrosshair(el, xs, onPick, onReset) {
  const svg = el.querySelector("svg");
  if (!svg || !xs.length) return;
  let idx = -1;
  const pick = (i) => { idx = Math.max(0, Math.min(xs.length - 1, i)); onPick(idx); };
  const fromEvent = (ev) => {
    const rect = svg.getBoundingClientRect();
    const px = ((ev.clientX - rect.left) / rect.width) * svg.viewBox.baseVal.width;
    let best = 0, bd = Infinity;
    xs.forEach((x, i) => { const d = Math.abs(x - px); if (d < bd) { bd = d; best = i; } });
    pick(best);
  };
  svg.addEventListener("pointermove", fromEvent);
  svg.addEventListener("pointerdown", fromEvent);
  svg.addEventListener("pointerleave", () => { if (document.activeElement !== el) { idx = -1; onReset(); } });
  el.onkeydown = (e) => {
    const k = e.key;
    if (k === "ArrowRight" || k === "ArrowLeft" || k === "Home" || k === "End") {
      e.preventDefault();
      if (k === "Home") pick(0);
      else if (k === "End") pick(xs.length - 1);
      else pick((idx < 0 ? xs.length - 1 : idx) + (k === "ArrowRight" ? 1 : -1));
    } else if (k === "Escape") { idx = -1; onReset(); }
  };
  el.onblur = () => { idx = -1; onReset(); };
}

// ---------- tab 1 · training ----------
function trackHtml(r) {
  const tgt = r.target_updates || 0, u = r.update || 0;
  const p = tgt ? Math.min(1, u / tgt) : 0;
  const a = archOf(r.title);
  const ticks = [0.25, 0.5, 0.75].map((t) => `<i class="tick" style="left:${t * 100}%"></i>`).join("");
  return `<div class="track" role="progressbar" aria-valuemin="0" aria-valuemax="${tgt}" aria-valuenow="${u}" aria-label="${esc(r.title)} updates">
      <i class="rail"></i>${ticks}<i class="fill ${a === "large" ? "large" : ""}" style="width:${(p * 100).toFixed(1)}%"></i><i class="head ${a === "large" ? "sq" : ""}" style="left:${(p * 100).toFixed(1)}%"></i></div>
    <div class="track-l num"><span>u${u} / ${tgt} · ${(p * 100).toFixed(1)}%</span><span>${r.decisions ? kfmt(r.decisions) + " decisions" : ""}</span></div>`;
}
function etaTxt(epoch) {
  if (!isNum(epoch)) return "—";
  const m = Math.round((epoch - nowS()) / 60);
  if (m <= 0) return "any minute";
  return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m`;
}
function runCard(r) {
  const a = archOf(r.title);
  return `<article class="card">
    <div class="run-h">
      <div class="run-title">${a === "large" ? '<i class="sw-sq" aria-hidden="true"></i>' : a === "med" ? '<i class="sw-ci" aria-hidden="true"></i>' : ""}${esc(r.title)}
        <span class="badge">${esc(r.hardware || "?")}</span></div>
      <span class="badge live"><i class="dot on"></i>live · ${ago(r.mtime)}</span>
    </div>
    ${trackHtml(r)}
    <div class="kpis num">
      <div class="kpi"><div class="k">anchor win rate</div><div class="v">${pct(r.anc, 1)}</div><div class="s">${isNum(r.anc_delta_pp) ? signed(r.anc_delta_pp, 1, " pp") + " vs u1" : "—"}</div></div>
      <div class="kpi"><div class="k">vf loss</div><div class="v">${fmt(r.vf, 3)}</div><div class="s">col ${fmt(r.col_s, 0)}s · opt ${fmt(r.opt_s, 0)}s</div></div>
      <div class="kpi"><div class="k">throughput</div><div class="v">${fmtInt(r.dps)}<small>dec/s</small></div><div class="s">${isNum(r.sec_per_u) ? fmt(r.sec_per_u, 0) + " s/update" : "—"}</div></div>
      <div class="kpi"><div class="k">approx kl</div><div class="v">${fmt(r.kl, 4)}</div><div class="s">lr ${isNum(r.lr) ? r.lr.toExponential(1) : "—"}</div></div>
      <div class="kpi"><div class="k">entropy</div><div class="v">${fmt(r.ent, 3)}</div><div class="s">${isNum(r.ent) ? "~" + Math.exp(r.ent).toFixed(1) + " eff. choices" : "—"}</div></div>
      <div class="kpi"><div class="k">eta</div><div class="v">${etaTxt(r.eta_epoch)}</div><div class="s">${r.ckpts ?? 0} ckpts synced</div></div>
    </div>
  </article>`;
}
function renderRuns() {
  const box = $("#runs"), meta = $("#runs-meta");
  if (!S.nightly) {
    box.innerHTML = standby(S.err.nightly ? "nightly.json unreachable" : "connecting to nightly.json…", S.err.nightly ? " retrying every 20 s. nothing is shown until a fresh heartbeat lands." : " live runs appear here automatically.");
    meta.textContent = "—";
    return;
  }
  const runs = liveRuns(), stalled = stalledRuns();
  const nf = nightlyFresh();
  meta.innerHTML = `${runs.length} live · ${stalled.length} stalled · <span class="${nf ? "" : "stale"}">${nf ? "heartbeat" : "feed stale ·"} ${ago(nightlyT())}</span>`;
  let html = runs.length ? runs.map(runCard).join("")
    : standby(nf ? "no live training run" : "training feed is stale", nf
      ? " the trainers are idle right now. the next Colab L4 / RTX 3080 run shows up here automatically, with no manual edits."
      : ` last nightly heartbeat ${ago(nightlyT())}. numbers are withheld until a fresh heartbeat arrives.`);
  if (stalled.length) {
    html += `<div class="tscroll"><table class="tbl num"><thead><tr><th>stalled run (no heartbeat)</th><th>hw</th><th class="r">last update</th><th class="r">progress</th><th class="r">silent for</th></tr></thead><tbody>${stalled.map((r) => `
      <tr><td><span class="badge stalled">◌ stalled</span> ${esc(r.title)}</td><td>${esc(r.hardware || "?")}</td><td class="r">u${r.update ?? "?"}</td>
      <td class="r">${r.update ?? "?"}/${r.target_updates ?? "?"}</td><td class="r">${isNum(r.age_sec) ? ago(nowS() - r.age_sec) : ago(r.mtime)}</td></tr>`).join("")}</tbody></table></div>`;
  }
  box.innerHTML = html;
}

const CURVE_M = {
  anc: { label: "anchor win rate", get: (p) => p.anc, fmt: (v) => pct(v, 1), ax: (v) => Math.round(v * 100) + "%" },
  vf: { label: "vf loss", get: (p) => p.vf, fmt: (v) => fmt(v, 4), ax: (v) => +v.toPrecision(3) },
  dps: { label: "dec/s", get: (p) => p.dps ?? p.dec_s, fmt: (v) => fmtInt(v), ax: (v) => kfmt(v) },
  ent: { label: "entropy", get: (p) => p.ent, fmt: (v) => fmt(v, 3), ax: (v) => +v.toPrecision(3) },
};
function curveSources() {
  const src = [];
  for (const r of liveRuns()) src.push({ label: r.title, cls: archOf(r.title), pts: arr(r.series), tag: "live" });
  if (S.curveStalled) for (const r of stalledRuns()) src.push({ label: r.title, cls: archOf(r.title), pts: arr(r.series), tag: "stalled" });
  const X = scratchLive();
  if (X) for (const a of arr(X.arms)) src.push({ label: `autoresearch · ${a.arm}`, cls: "other", pts: arr(a.series), tag: "live" });
  return src;
}
function renderCurveScope() {
  const n = stalledRuns().filter((r) => arr(r.series).length).length;
  $("#curve-scope").innerHTML = n ? `<button class="chip" type="button" data-st="1" aria-pressed="${S.curveStalled}">${S.curveStalled ? "hide" : "show"} stalled (${n})</button>` : "";
}
$("#curve-scope").addEventListener("click", (e) => { if (e.target.closest("[data-st]")) { S.curveStalled = !S.curveStalled; renderCurveScope(); renderCurves(); } });
$("#curve-metric").addEventListener("click", (e) => {
  const b = e.target.closest("[data-m]"); if (!b) return;
  S.curveMetric = b.dataset.m;
  document.querySelectorAll("#curve-metric .chip").forEach((c) => c.setAttribute("aria-pressed", String(c.dataset.m === S.curveMetric)));
  renderCurves();
});
function renderCurves() {
  const el = $("#curve-chart"), ro = $("#curve-ro");
  const M = CURVE_M[S.curveMetric];
  const ser = curveSources().map((s) => ({ ...s, pts: s.pts.filter((p) => p && isNum(p.u) && isNum(M.get(p))).sort((a, b) => a.u - b.u) })).filter((s) => s.pts.length);
  $("#curve-meta").textContent = ser.length ? `${ser.length} curve${ser.length > 1 ? "s" : ""} · ${M.label}` : "—";
  el.classList.toggle("is-empty", !ser.length);
  if (!ser.length) {
    ro.innerHTML = "";
    el.innerHTML = standby("no live curve", S.curveStalled ? " stalled runs have no curve points for this metric." : " curves draw here the moment a live run publishes its first updates. stalled runs stay hidden unless you ask for them.");
    return;
  }
  const W = Math.max(280, el.clientWidth), H = Math.max(200, el.clientHeight);
  const m = { l: 50, r: 16, t: 14, b: 28 };
  const iw = W - m.l - m.r, ih = H - m.t - m.b;
  const allPts = ser.flatMap((s) => s.pts);
  const u0 = Math.min(...allPts.map((p) => p.u)), u1 = Math.max(...allPts.map((p) => p.u), u0 + 1);
  let lo = Math.min(...allPts.map(M.get)), hi = Math.max(...allPts.map(M.get));
  if (S.curveMetric === "anc") { lo = Math.min(lo, 0.5); hi = Math.max(hi, 0.5); }
  const pad = (hi - lo) * 0.12 || Math.abs(hi) * 0.1 || 0.01;
  lo -= pad; hi += pad;
  const x = (u) => m.l + ((u - u0) / (u1 - u0)) * iw;
  const y = (v) => m.t + ih - ((v - lo) / (hi - lo)) * ih;
  let s = svgOpen(W, H);
  const step = niceStep(hi - lo, H < 260 ? 3 : 5);
  for (let i = Math.ceil(lo / step); i * step <= hi + 1e-12; i++) {
    const v = i * step;
    s += `<line class="gridl" x1="${m.l}" x2="${W - m.r}" y1="${f1(y(v))}" y2="${f1(y(v))}"/><text class="ax" x="${m.l - 8}" y="${f1(y(v) + 4)}" text-anchor="end">${esc(M.ax(+v.toPrecision(6)))}</text>`;
  }
  if (S.curveMetric === "anc") s += `<line class="zerol" x1="${m.l}" x2="${W - m.r}" y1="${f1(y(0.5))}" y2="${f1(y(0.5))}"/><text class="ax-t" x="${W - m.r}" y="${f1(y(0.5) - 6)}" text-anchor="end">50% parity</text>`;
  const xs = niceStep(u1 - u0, W < 480 ? 4 : 8);
  for (let u = Math.ceil(u0 / xs) * xs; u <= u1; u += xs) s += `<text class="ax" x="${f1(x(u))}" y="${H - 8}" text-anchor="middle">u${u}</text>`;
  for (const o of ser) {
    if (o.pts.length > 1) s += `<path class="ser ${o.cls}" d="${o.pts.map((p, i) => (i ? "L" : "M") + f1(x(p.u)) + "," + f1(y(M.get(p)))).join("")}"${o.tag === "stalled" ? ' opacity="0.55"' : ""}/>`;
    const lp = o.pts[o.pts.length - 1];
    s += mark(o.cls, x(lp.u), y(M.get(lp)), 4.5);
  }
  s += `<line class="xh" id="cv-xh" y1="${m.t}" y2="${m.t + ih}" visibility="hidden"/>`;
  s += ser.map((o, i) => `<g id="cv-hl${i}" visibility="hidden">${mark(o.cls, 0, 0, 5.5, ' stroke="#070A0F" stroke-width="1.5"')}</g>`).join("");
  s += `<rect x="${m.l}" y="0" width="${iw}" height="${H}" fill="transparent"/></svg>`;
  el.innerHTML = s;
  const us = [...new Set(allPts.map((p) => p.u))].sort((a, b) => a - b);
  const at = (o, u) => { let b = null; for (const p of o.pts) { if (p.u <= u) b = p; else break; } return b; };
  const read = (u) => {
    ro.innerHTML = `<span><b>${u == null ? "latest" : "u" + u}</b></span>` + ser.map((o) => {
      const p = u == null ? o.pts[o.pts.length - 1] : at(o, u);
      return `<span class="ro-i"><svg width="12" height="12" aria-hidden="true">${mark(o.cls, 6, 6, 4.5)}</svg>${esc(o.label)}${o.tag === "stalled" ? " (stalled)" : ""} <b>${p ? M.fmt(M.get(p)) : "—"}</b>${u == null && p ? ` <span>u${p.u}</span>` : ""}</span>`;
    }).join("");
  };
  read(null);
  bindCrosshair(el, us.map(x), (i) => {
    const u = us[i], xh = el.querySelector("#cv-xh");
    xh.setAttribute("x1", x(u)); xh.setAttribute("x2", x(u)); xh.setAttribute("visibility", "visible");
    ser.forEach((o, k) => {
      const g = el.querySelector("#cv-hl" + k), p = at(o, u);
      if (p) { g.setAttribute("transform", `translate(${f1(x(p.u))},${f1(y(M.get(p)))})`); g.setAttribute("visibility", "visible"); } else g.setAttribute("visibility", "hidden");
    });
    read(u);
  }, () => {
    el.querySelector("#cv-xh")?.setAttribute("visibility", "hidden");
    ser.forEach((o, k) => el.querySelector("#cv-hl" + k)?.setAttribute("visibility", "hidden"));
    read(null);
  });
}

function renderDone() {
  const t = $("#done-tbl");
  const done = arr(obj(S.nightly).recent_done).slice().sort((a, b) => (b.mtime || 0) - (a.mtime || 0));
  $("#done-meta").textContent = done.length ? `${done.length} runs · newest first` : "—";
  if (!done.length) { t.innerHTML = `<tbody><tr><td class="muted">${S.nightly ? "no finished runs published." : S.err.nightly ? "nightly.json unreachable — retrying." : "loading…"}</td></tr></tbody>`; return; }
  t.innerHTML = `<thead><tr><th>run</th><th>hw</th><th class="r">updates</th><th class="r">anc</th><th class="r">Δ vs u1</th><th class="r">vf</th><th class="r">dec/s</th><th class="r">finished</th></tr></thead><tbody>${done.map((r) => {
    const a = archOf(r.title);
    const d = r.anc_delta_pp;
    return `<tr><td>${a === "large" ? '<i class="sw-sq" aria-hidden="true"></i> ' : a === "med" ? '<i class="sw-ci" aria-hidden="true"></i> ' : ""}${esc(r.title)}</td><td>${esc(r.hardware || "?")}</td>
      <td class="r">${r.update ?? "?"}/${r.target_updates ?? "?"}</td><td class="r">${pct(r.anc, 1)}</td>
      <td class="r">${isNum(d) ? `${d > 0 ? "▲" : d < 0 ? "▽" : "◆"} ${signed(d, 1, " pp")}` : "—"}</td><td class="r">${fmt(r.vf, 3)}</td><td class="r">${fmtInt(r.dps)}</td><td class="r muted">${ago(r.mtime)}</td></tr>`;
  }).join("")}</tbody>`;
}

function renderAr() {
  const box = $("#ar-box"), meta = $("#ar-meta");
  if (!S.ar) { box.innerHTML = standby(S.err.ar ? "autoresearch.json unreachable" : "loading autoresearch…", S.err.ar ? " retrying every 20 s." : ""); meta.textContent = "—"; return; }
  const A = obj(S.ar), X = obj(A.scratch), R = obj(A.active_run);
  const af = arFresh();
  meta.innerHTML = `<span class="${af ? "" : "stale"}">${af ? "" : "stale · "}${ago(arT())}</span>`;
  const XL = scratchLive();
  let html = "";
  if (XL) {
    const act = arr(XL.arms).find((a) => a.arm === XL.active_arm) || null, lt = obj(act && act.latest);
    html += `<div class="card" style="margin-bottom:10px"><div class="run-h"><div class="run-title">${esc(XL.run_slug || XL.task_name)}</div><span class="badge live"><i class="dot on"></i>${esc(XL.phase || "running")}</span></div>
      <div class="kpis num" style="grid-template-columns:repeat(3,minmax(0,1fr))"><div class="kpi"><div class="k">arm</div><div class="v">${esc(XL.active_arm || "—")}</div><div class="s">u${lt.u ?? 0}</div></div>
      <div class="kpi"><div class="k">entropy</div><div class="v">${fmt(lt.ent, 3)}</div><div class="s">kl ${fmt(lt.kl, 4)}</div></div><div class="kpi"><div class="k">throughput</div><div class="v">${fmtInt(lt.dec_s)}<small>dec/s</small></div><div class="s">${kfmt(lt.dec)} dec</div></div></div></div>`;
  } else if (R.task_state === "Running" && af) {
    html += standby(`${esc(R.task_name || "autoresearch")} · ${esc(R.phase || "running")}`, ` arm ${esc(R.arm || "—")}.`);
  } else {
    html += standby("autoresearch idle", ` task ${esc(String(X.task_state || R.task_state || "idle").toLowerCase())}${X.run_slug ? ` · last scratch run <span class="mono">${esc(X.run_slug)}</span>` : ""}. multi-arm curves join the chart when a run is live.`);
  }
  const G = obj(A.gates), items = arr(G.items);
  if (items.length) {
    const norm = (s) => { s = String(s || "pending").toLowerCase(); return s.startsWith("pass") ? "pass" : s.startsWith("fail") ? "fail" : "pending"; };
    const passed = items.filter((i) => norm(i.status) === "pass").length;
    html += `<div class="card" style="margin-top:10px"><div class="sec-h" style="margin-bottom:6px"><b style="font-weight:600">live-ranked promotion gates</b><span class="meta">${passed}/${items.length} passed${isNum(G.target_elo) ? ` · target ${fmtInt(G.target_elo)}+ Elo` : ""}</span></div>
      <ul class="feed">${items.map((i) => { const s = norm(i.status); const g = s === "pass" ? "●" : s === "fail" ? "✕" : "○"; return `<li style="grid-template-columns:20px minmax(0,1fr) auto"><span aria-hidden="true">${g}</span><span class="lb" title="${esc(i.target || "")}">${esc(i.label || i.id)} <span class="muted">· ${esc(i.target || "")}</span></span><span class="pr">${s}</span></li>`; }).join("")}</ul></div>`;
  }
  box.innerHTML = html;
}
function renderTraining() { safe(renderRuns); safe(renderCurveScope); safe(renderCurves); safe(renderDone); safe(renderAr); }

// ---------- tab 2 · ranked ----------
function renderRkKpis() {
  const box = $("#rk-kpis");
  if (!S.live) { box.innerHTML = `<div class="pcard idle"><div class="k">ranked</div><div class="v">${S.err.live ? "offline" : "loading…"}</div><div class="s">${S.err.live ? "live.json unreachable · retrying" : "—"}</div></div>`; return; }
  const L = obj(S.live), E = obj(L.elo_tracker), MT = obj(L.model_totals), T = obj(L.totals);
  const lf = liveFresh();
  const cur = isNum(E.current_elo) ? E.current_elo : obj(L.progression).ladder2_elo;
  const cw = obj(MT.clean).wins || 0, cl = obj(MT.clean).losses || 0;
  const tw = obj(T.clean).wins || 0, tl = obj(T.clean).losses || 0;
  const m = curModel();
  box.innerHTML = `
    <div class="pcard"><div class="k">Arceus Elo</div><div class="v">${fmtInt(cur)}</div><div class="s">${lf ? "live" : "as of " + ago(liveT())} · ${fmtInt(E.arceus_games)} Arceus games</div></div>
    <div class="pcard"><div class="k">all-time peak</div><div class="v">${fmtInt(E.peak_elo)}</div><div class="s">${esc(prettyModel(E.peak_elo_model))}${E.peak_elo_model && !isD6(E.peak_elo_model) ? " · legacy" : ""}</div></div>
    <div class="pcard"><div class="k">${m ? esc(prettyModel(m)) : "current model"} · clean</div><div class="v">${cw}–${cl}${cw + cl ? ` <span class="muted" style="font-size:.75em;font-weight:400">${pct(cw / (cw + cl), 1)}</span>` : ""}</div><div class="s">${cw + cl ? "clean ranked games" : "no clean games yet"}${obj(L.active_model).checkpoint_sha256 ? ` · ckpt ${esc(String(obj(L.active_model).checkpoint_sha256).slice(0, 8))}` : ""}</div></div>
    <div class="pcard"><div class="k">all models · clean</div><div class="v">${tw}–${tl}</div><div class="s">${tw + tl ? pct(tw / (tw + tl), 1) + " win rate" : "—"}</div></div>`;
}

// live search telemetry (live.json `search`, mirrored from the HUD); nothing when unreported or stale
function searchBadge() {
  const L = obj(S.live);
  const sc = obj(L.search || L.search_config);
  if (!liveFresh() || !Object.keys(sc).length) return "";
  const last = obj(sc.last);
  const why = [sc.deadline_ms != null ? `deadline ${sc.deadline_ms} ms` : "", sc.margin != null ? `margin ${sc.margin}` : "", sc.fast_model ? "fast model" : "", last.reason ? `last ${last.reason}` : ""].filter(Boolean).join(" · ");
  if (sc.enabled === false) return `<span class="badge search off" title="${esc(why || "search disabled")}">⌕ greedy · search off</span>`;
  const be = String(sc.backend || "search").replace(/_/g, "-");
  const parts = [`⌕ ${esc(be)}`];
  if (isNum(sc.worlds)) parts.push(`W=${sc.worlds}`);
  if (isNum(sc.top_k)) parts.push(`k=${sc.top_k}`);
  if (isNum(sc.max_rollout_steps)) parts.push(`${sc.max_rollout_steps} steps`);
  if (sc.allow_step_cap_override) parts.push("cap override");
  if (last.hit_step_cap) parts.push("hit cap");
  return `<span class="badge search" title="${esc(why || "live search config")}">${parts.join(" · ")}</span>`;
}

// Wilson score interval for a binomial proportion (z = 1.96 → 95%)
function wilson(k, n, z = 1.959963984540054) {
  if (!n) return null;
  const p = k / n, z2 = z * z, den = 1 + z2 / n;
  const c = (p + z2 / (2 * n)) / den, h = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / den;
  return [Math.max(0, c - h), Math.min(1, c + h)];
}
function d6Stats() {
  const L = obj(S.live), E = obj(L.elo_tracker), latest = latestIteration();
  const hasLatest = Boolean(latest.label || latest.sha8);
  const games = arr(L.games).filter((g) => g && g.mode === "ranked" && (hasLatest ? matchesLatestModel(g.model_label, g.checkpoint_sha256) : isD6Game(g)));
  const clean = games.filter((g) => obj(g.bridge_quality).status === "clean" && (g.winner === "you" || g.winner === "opponent" || g.winner === "draw"));
  const w = clean.filter((g) => g.winner === "you").length, l = clean.filter((g) => g.winner === "opponent").length, d = clean.length - w - l;
  const hist = arr(E.history).filter((h) => (hasLatest ? matchesLatestModel(h.model, h.checkpoint_sha256) : isD6(h.model)) && h.status === "completed" && isNum(h.elo) && isNum(h.elo_after));
  const first = hist[0], lastH = hist[hist.length - 1];
  const MT = obj(L.model_totals);
  const ctrl = (hasLatest ? matchesLatestModel(MT.model_label, MT.checkpoint_sha256) : isD6(MT.model_label)) ? obj(MT.clean) : null;
  const lbl = latest.label || [obj(L.active_model).model_label, obj(L.queued_model).model_label, MT.model_label].find(isD6) || "Ditto 6";
  const sha = latest.sha8 || D6_CKPT;
  return {
    lbl, shortBtn: latest.shortBtn, sha: String(sha).slice(0, 8), w, l, d, n: w + l, ci: wilson(w, w + l), ctrl,
    eloStart: first ? first.elo : null, eloNow: lastH ? lastH.elo_after : null, eloGames: hist.length,
    delta: first && lastH ? lastH.elo_after - first.elo : null,
  };
}
function progressSvg(W, cur, peak, peakModel, start) {
  const H = 104, m = { l: 8, r: 8 }, barY = 40, barH = 12;
  const vals = [cur, peak, start].filter(isNum);
  const lo = Math.min(1400, Math.floor((Math.min(...vals, 1400) - 25) / 100) * 100), hi = ARCEUS_TARGET[1];
  const x = (v) => m.l + ((Math.max(lo, Math.min(hi, v)) - lo) / (hi - lo)) * (W - m.l - m.r);
  const anchor = (px, w) => (px - w / 2 < 2 ? "start" : px + w / 2 > W - 2 ? "end" : "middle");
  let s = `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" xmlns="${SVGNS}" role="img" aria-label="Arceus Elo ${isNum(cur) ? fmtInt(cur) : "unknown"} against the ${ARCEUS_TARGET[0]}–${ARCEUS_TARGET[1]} target band">
    <defs><pattern id="d6p-hatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="6" height="6" fill="rgba(245,208,76,0.10)"/><line x1="0" y1="0" x2="0" y2="6" stroke="rgba(245,208,76,0.45)" stroke-width="2"/></pattern></defs>
    <rect class="rail" x="${m.l}" y="${barY}" width="${W - m.l - m.r}" height="${barH}" rx="3"/>`;
  s += `<rect class="tgt" x="${f1(x(ARCEUS_TARGET[0]))}" y="${barY - 6}" width="${f1(x(ARCEUS_TARGET[1]) - x(ARCEUS_TARGET[0]))}" height="${barH + 12}" rx="2"/>`;
  const tl = `target ${fmtInt(ARCEUS_TARGET[0])}–${fmtInt(ARCEUS_TARGET[1])}`;
  const crowded = isNum(cur) && x(ARCEUS_TARGET[1]) - x(cur) < tl.length * 6.2 + 60;
  s += `<text class="lb gold" x="${f1(x(ARCEUS_TARGET[1]))}" y="${crowded ? 12 : barY - 12}" text-anchor="end">${tl}</text>`;
  if (isNum(cur)) s += `<rect class="fill" x="${m.l}" y="${barY + 3}" width="${f1(Math.max(0, x(cur) - m.l))}" height="${barH - 6}" rx="2"/>`;
  for (let v = Math.ceil(lo / 100) * 100; v <= hi; v += 100) {
    if (v === lo || W < 420 && v % 200) continue;
    s += `<text class="ax" x="${f1(x(v))}" y="${H - 2}" text-anchor="middle">${fmtInt(v)}</text>`;
  }
  // below-bar labels: peak (gold hollow diamond) and Ditto 6 flight start (slate tick), anchored away from each other
  const below = [];
  if (isNum(peak)) {
    const px = x(peak);
    s += `<line class="pkl" x1="${f1(px)}" x2="${f1(px)}" y1="${barY - 4}" y2="${barY + barH + 6}"/><path class="pk" d="M${f1(px)},${barY + barH - 1}l5,5l-5,5l-5,-5z"/>`;
    below.push({ v: peak, px, t: `peak ${fmtInt(peak)}${peakModel ? " · " + String(peakModel) : ""}`, cls: "lb gold" });
  }
  if (isNum(start)) {
    const px = x(start);
    s += `<line class="st" x1="${f1(px)}" x2="${f1(px)}" y1="${barY - 2}" y2="${barY + barH + 4}"/>`;
    below.push({ v: start, px, t: `D6 start ${fmtInt(start)}`, cls: "lb dim" });
  }
  below.sort((a, b) => a.v - b.v).forEach((b, i, all) => {
    const w = b.t.length * 6.2;
    const a = all.length === 2 ? (i === 0 ? "end" : "start") : anchor(b.px, w);
    const dx = a === "end" ? -7 : a === "start" ? 7 : 0;
    // no room on its side: drop to a second row, clamped inside the svg
    const fits = a === "end" ? b.px + dx - w >= 2 : a === "start" ? b.px + dx + w <= W - 2 : true;
    const fa = fits ? a : anchor(b.px, w);
    s += `<text class="${b.cls}" x="${f1(fits ? b.px + dx : b.px)}" y="${barY + barH + (fits ? 18 : 31)}" text-anchor="${fa}">${esc(b.t)}</text>`;
  });
  if (isNum(cur)) {
    const cx = x(cur), t = `now ${fmtInt(cur)}`;
    s += `<line class="nowl" x1="${f1(cx)}" x2="${f1(cx)}" y1="${barY - 6}" y2="${barY + barH + 2}"/><path class="now" d="M${f1(cx - 6)},${barY - 15}h12l-6,9z"/>`;
    s += `<text class="lb" x="${f1(cx)}" y="${barY - 19}" text-anchor="${anchor(cx, t.length * 6.6)}">${t}</text>`;
  }
  return s + "</svg>";
}
function renderD6() {
  const box = $("#d6-card");
  if (!box) return;
  if (!S.live) { box.innerHTML = standby(S.err.live ? "live.json unreachable" : "connecting to live.json…", S.err.live ? " Ditto 6 ranked progress is withheld until a heartbeat lands." : ""); return; }
  const L = obj(S.live), E = obj(L.elo_tracker), F = obj(L.flight_110), st = d6Stats(), lf = liveFresh();
  const cur = isNum(E.current_elo) ? E.current_elo : obj(L.progression).ladder2_elo;
  const name = prettyModel(st.lbl).replace(/^Ditto 6 · /, "");
  const ctrlNote = st.ctrl ? ((st.ctrl.wins || 0) === st.w && (st.ctrl.losses || 0) === st.l ? "✓ matches controller totals" : `controller totals ${st.ctrl.wins || 0}–${st.ctrl.losses || 0}`) : "";
  const ci = st.ci ? `95% Wilson [${(st.ci[0] * 100).toFixed(1)}, ${(st.ci[1] * 100).toFixed(1)}]` : "95% Wilson —";
  const power = st.n && st.n < 30 ? `<span class="tag">n = ${st.n} · underpowered · ±${(((st.ci[1] - st.ci[0]) / 2) * 100).toFixed(0)} pp</span>` : "";
  const dl = isNum(st.delta)
    ? `<span><b>${signed(st.delta, 0)} Elo</b> over the Ditto 6 flight</span><span>${fmtInt(st.eloStart)} → ${fmtInt(st.eloNow)} · ${st.eloGames} rated game${st.eloGames === 1 ? "" : "s"}</span>`
    : `<span class="calm">no Ditto 6 ranked Elo delta recorded yet — the first rated result lands here.</span>`;
  const gap = isNum(cur) ? ARCEUS_TARGET[0] - cur : null;
  const fl = isD6(F.model_label) && isNum(F.target)
    ? (() => {
      const done = F.clean_completed || 0, tgt = F.target;
      const ticks = arr(F.checkpoints).filter((c) => c < tgt).map((c) => `<b style="left:${((c / tgt) * 100).toFixed(1)}%" title="checkpoint n = ${c}"></b>`).join("");
      return `<div class="d6p-flight num"><span>flight <b>#${esc(F.issue ?? "?")}</b> · <b>${done}/${tgt}</b> clean games</span>
        <span class="fl-track" role="progressbar" aria-label="Ditto 6 confirmatory flight" aria-valuemin="0" aria-valuemax="${tgt}" aria-valuenow="${done}"><i style="width:${Math.min(100, (done / tgt) * 100).toFixed(1)}%"></i>${ticks}</span>
        <span>checkpoints ${arr(F.checkpoints).map((c) => "n = " + c).join(" · ")}${isNum(F.target_wins_1600) ? ` · ${F.target_wins_1600}/${tgt} wins rejects 1,500` : ""}${F.dirty ? ` · ${F.dirty} dirty excluded` : ""}</span></div>`;
    })()
    : "";
  box.innerHTML = `<article class="card d6p" aria-label="Ditto 6 ranked progress">
    <div class="d6p-h">
      <div><p class="d6p-k">Ditto 6 ranked progress · measurement · clean ranked games only</p>
        <h3><i class="sq" aria-hidden="true"></i>${esc(name)} <span class="badge d6">ckpt ${esc(st.sha)}</span></h3></div>
      <div class="badges">${searchBadge()}<span class="badge ${lf ? "live" : "stalled"}">${lf ? '<i class="dot on"></i>live' : "◌ feed stale · " + ago(liveT())}</span></div>
    </div>
    <div class="d6p-grid">
      <div class="d6p-rec num">
        <div class="k">clean ranked W–L · ${esc(st.shortBtn || "current iteration")} only</div>
        <div class="v">${st.w}–${st.l}${st.d ? `–${st.d}` : ""}${st.n ? `<span class="wr">${pct(st.w / st.n, 1)}</span>` : ""}</div>
        <div class="ci">${st.n ? ci : `no clean ${esc(st.shortBtn || "current")} games yet`}</div>
        <div class="s">previous iterations &amp; legacy excluded${ctrlNote ? " · " + ctrlNote : ""}</div>
        ${power}
      </div>
      <div class="d6p-prog">
        <div class="k">progress to Arceus target · ${fmtInt(ARCEUS_TARGET[0])}–${fmtInt(ARCEUS_TARGET[1])} Elo${isNum(gap) ? ` · ${gap > 0 ? fmtInt(gap) + " Elo to target floor" : "inside target band"}` : ""}</div>
        <div class="d6p-bar" id="d6p-bar"></div>
        <div class="d6p-delta num">${dl}</div>
      </div>
    </div>
    ${fl}
  </article>`;
  const bar = $("#d6p-bar");
  bar.innerHTML = progressSvg(Math.max(240, Math.round(bar.clientWidth) || 560), cur, E.peak_elo, E.peak_elo_model, isNum(st.delta) ? st.eloStart : null);
}

function gaugeSvg(p) {
  const W = 220, H = 128, cx = 110, cy = 112, R = 92;
  const pt = (t, r = R) => { const a = Math.PI * (1 - t); return [cx + r * Math.cos(a), cy - r * Math.sin(a)]; };
  const arc = (t0, t1) => { const [x0, y0] = pt(t0), [x1, y1] = pt(t1); return `M${f1(x0)},${f1(y0)} A${R},${R} 0 0 1 ${f1(x1)},${f1(y1)}`; };
  const v = isNum(p) ? Math.max(0, Math.min(1, p)) : null;
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((t) => { const [a, b] = pt(t, R - 14), [c, d] = pt(t, R + 6); return `<line x1="${f1(a)}" y1="${f1(b)}" x2="${f1(c)}" y2="${f1(d)}" stroke="rgba(237,242,248,${t === 0.5 ? 0.8 : 0.35})" stroke-width="${t === 0.5 ? 1.6 : 1}"/>`; }).join("");
  const needle = v == null ? "" : (() => { const [nx, ny] = pt(v, R - 22); return `<line x1="${cx}" y1="${cy}" x2="${f1(nx)}" y2="${f1(ny)}" stroke="#EDF2F8" stroke-width="2.4" stroke-linecap="round"/><circle cx="${cx}" cy="${cy}" r="5" fill="#EDF2F8"/>`; })();
  return `<svg viewBox="0 0 ${W} ${H + 18}" role="img" aria-label="Ditto win probability ${v == null ? "unknown" : pct(v, 1)}">
    <defs><linearGradient id="wpg" x1="0" x2="1" y1="0" y2="0"><stop offset="0" stop-color="#4F8BE8"/><stop offset="0.5" stop-color="#EDF2F8"/><stop offset="1" stop-color="#F5D04C"/></linearGradient></defs>
    <path d="${arc(0, 1)}" fill="none" stroke="rgba(148,163,184,0.2)" stroke-width="14" stroke-linecap="butt"/>
    ${v == null ? "" : `<path d="${arc(0, Math.max(0.002, v))}" fill="none" stroke="url(#wpg)" stroke-width="14"/>`}
    ${ticks}${needle}
    <text class="gv" x="${cx}" y="${cy - 30}" text-anchor="middle">${v == null ? "—" : (v * 100).toFixed(1) + "%"}</text>
    <text class="gk" x="12" y="${H + 14}">0%</text><text class="gk" x="${cx}" y="${H + 14}" text-anchor="middle">even</text><text class="gk" x="${W - 12}" y="${H + 14}" text-anchor="end">100%</text>
  </svg>`;
}
function sideHtml(side, label) {
  const s = obj(side), a = obj(s.active);
  const prizes = isNum(s.prizes) ? s.prizes : null;
  const pips = prizes == null ? "" : `<span class="pips" aria-hidden="true">${Array.from({ length: 6 }, (_, i) => `<i class="${i < prizes ? "on" : ""}"></i>`).join("")}</span>`;
  const left = isNum(a.hp) ? Math.max(0, a.hp - (a.damage || 0)) : null;
  return `<div class="side"><div class="side-h"><b>${label}</b><span class="cnt"><span>prizes left <b>${prizes ?? "—"}</b>${pips}</span><span>hand <b>${s.handCount ?? "—"}</b></span><span>deck <b>${s.deckCount ?? "—"}</b></span></span></div>
    <div class="act">${a.name ? `<span>active <b style="color:var(--chalk)">${esc(a.name)}</b></span>${left != null ? `<span class="hp" title="${left}/${a.hp} hp"><i style="width:${((left / a.hp) * 100).toFixed(0)}%"></i></span><span class="muted">${left}/${a.hp} hp</span>` : ""}` : '<span class="muted">no active Pokémon</span>'}
    <span class="muted">· bench ${arr(s.bench).length}/5</span></div></div>`;
}
function renderBoard() {
  const box = $("#board"), meta = $("#board-meta");
  const L = obj(S.live);
  if (!S.live) { box.innerHTML = standby(S.err.live ? "live.json unreachable" : "connecting…", S.err.live ? " retrying every 20 s." : ""); meta.textContent = "—"; return; }
  if (!inGame()) {
    const lf = liveFresh();
    box.innerHTML = standby(lf ? "between games" : "ranked feed is stale",
      lf ? ` controller state <span class="mono">${esc(L.state || "—")}</span>${curModel() ? ` · next match on <b style="display:inline">${esc(prettyModel(curModel()))}</b>` : ""}. the tabletop fills in when the next ranked match starts.`
        : ` last heartbeat ${ago(liveT())}. no board is shown until the controller reports again.`);
    meta.textContent = lf ? String(L.state || "idle") : "stale";
    return;
  }
  const M = obj(L.match);
  box.innerHTML = `
    <div class="turn-h"><h3>turn ${esc(M.turn ?? "?")} · ${M.my_turn ? "Ditto to act" : "opponent to act"}</h3><span class="badges">${searchBadge()}<span class="badge ${isD6(curModel()) ? "d6" : "legacy"}">${esc(prettyModel(curModel()))}</span></span></div>
    <div class="gauge-row">
      <div class="gauge">${gaugeSvg(L.win_prob)}</div>
      <div>
        <p class="move">${L.move_label ? `last move <span class="mono">${esc(L.move_label)}</span>` : "awaiting first move"}</p>
        <p class="move muted">controller <span class="mono">${esc(L.mode || "—")}</span> · deck <span class="mono">${esc(L.deck || "—")}</span> · vs <b style="color:var(--chalk)">${esc(L.opponent_archetype || "?")}</b></p>
      </div>
    </div>
    <div class="sides">${sideHtml(M.you, "Ditto")}${sideHtml(M.opponent, `opponent · ${esc(L.opponent_archetype || "?")}`)}</div>`;
  meta.textContent = `${obj(L.phase).model_decisions ?? "—"} decisions · ${ago(liveT())}`;
}
function renderFeed() {
  const ul = $("#feed");
  const f = inGame() ? arr(obj(S.live).feed) : [];
  if (!f.length) { ul.innerHTML = `<li style="display:block" class="muted">${inGame() ? "no decisions yet this game." : "no live match — the feed clears between games."}</li>`; return; }
  const sorted = f.slice().sort((a, b) => (b.decision_index ?? 0) - (a.decision_index ?? 0)).slice(0, 12);
  ul.innerHTML = sorted.map((d, i) => {
    const prev = sorted[i + 1];
    const dl = prev && isNum(d.win_prob) && isNum(prev.win_prob) ? (d.win_prob - prev.win_prob) * 100 : null;
    return `<li><span class="di">#${esc(d.decision_index ?? "?")}</span><span class="lb" title="${esc(d.label)}">${esc(d.label || "—")}</span>
      <span class="pr">${pct(d.win_prob, 1)}${dl != null && Math.abs(dl) >= 0.05 ? `<span class="dl ${dl > 0 ? "pos" : ""}">${dl > 0 ? "▲" : "▽"}${signed(dl, 1)}</span>` : ""}</span><span class="ms">${isNum(d.inference_ms) ? Math.round(d.inference_ms) + "ms" : "—"}</span></li>`;
  }).join("");
}

$("#elo-scope").addEventListener("click", (e) => {
  const b = e.target.closest("[data-s]"); if (!b) return;
  S.eloScope = b.dataset.s;
  document.querySelectorAll("#elo-scope .chip").forEach((c) => c.setAttribute("aria-pressed", String(c.dataset.s === S.eloScope)));
  renderElo();
});
function renderElo() {
  const el = $("#elo-chart"), ro = $("#elo-ro");
  const latest = latestIteration();
  const latestBtn = $("#elo-scope-latest");
  if (latestBtn) latestBtn.textContent = latest.label ? `${latest.shortBtn} only` : "latest iteration";
  const E = obj(obj(S.live).elo_tracker);
  const hist = arr(E.history).filter((h) => S.eloScope === "all" || (S.eloScope === "d6" ? isD6(h.model) : matchesLatestModel(h.model, h.checkpoint_sha256)));
  const pts = hist.filter((h) => (h.winner === "you" || h.winner === "opponent") && isNum(h.elo_after)).map((h) => ({ n: h.n, y: h.elo_after, h }));
  const nowH = liveFresh() ? hist.filter((h) => (h.status === "running" || h.status === "current") && isNum(h.elo)).pop() : null;
  el.classList.toggle("is-empty", !S.live || !pts.length);
  if (!S.live || !pts.length) {
    ro.innerHTML = "";
    const emptyTitle = S.eloScope === "latest"
      ? `no completed ${esc(latest.shortBtn || "latest")} ranked games yet`
      : S.eloScope === "d6" ? "no completed Ditto 6 ranked games yet" : "no Arceus ladder history yet";
    const emptyBody = S.eloScope !== "all" ? ` ${esc(prettyModel(curModel() || "Ditto 6"))} is deployed; its first clean result lands here.` : "";
    el.innerHTML = standby(emptyTitle, emptyBody);
    $("#elo-meta").textContent = "—";
    return;
  }
  const W = Math.max(280, el.clientWidth), H = Math.max(220, el.clientHeight);
  const m = { l: 48, r: 16, t: 26, b: 28 };
  const iw = W - m.l - m.r, ih = H - m.t - m.b;
  const all = pts.concat(nowH ? [{ n: nowH.n, y: nowH.elo, h: nowH, now: true }] : []);
  let lo = Math.min(...all.map((p) => p.y)), hi = Math.max(...all.map((p) => p.y));
  if (isNum(E.peak_elo) && S.eloScope === "all") hi = Math.max(hi, E.peak_elo);
  const step = niceStep(Math.max(20, hi - lo), H < 300 ? 4 : 6);
  lo = Math.floor((lo - 6) / step) * step; hi = Math.ceil((hi + 6) / step) * step;
  const n0 = Math.min(...all.map((p) => p.n)), n1 = Math.max(...all.map((p) => p.n), n0 + 1);
  const x = (n) => m.l + ((n - n0) / (n1 - n0)) * iw;
  const y = (v) => m.t + ih - ((v - lo) / (hi - lo)) * ih;
  let s = svgOpen(W, H);
  // deployment bands
  const runs = [];
  for (const p of all) { const r = runs[runs.length - 1]; if (r && r.model === p.h.model) r.n1 = p.n; else runs.push({ model: p.h.model, n0: p.n, n1: p.n }); }
  const half = iw / Math.max(1, n1 - n0) / 2;
  runs.forEach((r, i) => {
    const d6 = isD6(r.model);
    const xa = Math.max(m.l, x(r.n0) - half), xb = Math.min(W - m.r, x(r.n1) + half);
    if (d6 || i % 2 === 0) s += `<rect class="band${d6 ? " d6" : ""}" x="${f1(xa)}" y="${m.t - 20}" width="${f1(Math.max(0, xb - xa))}" height="${ih + 20}"/>`;
    const lab = shortModel(r.model), maxC = Math.floor((xb - xa - 6) / 6.2);
    if (maxC >= 2) s += `<text class="band-l${d6 ? " d6" : ""}" x="${f1(xa + 4)}" y="${m.t - 8}">${esc(lab.length <= maxC ? lab : lab.slice(0, Math.max(1, maxC - 1)) + "…")}<title>${esc(r.model)}</title></text>`;
  });
  for (let v = lo; v <= hi + 1e-6; v += step) s += `<line class="gridl" x1="${m.l}" x2="${W - m.r}" y1="${f1(y(v))}" y2="${f1(y(v))}"/><text class="ax" x="${m.l - 8}" y="${f1(y(v) + 4)}" text-anchor="end">${fmtInt(v)}</text>`;
  const xs = niceStep(n1 - n0, W < 520 ? 4 : 8);
  for (let n = Math.ceil(n0 / xs) * xs; n <= n1; n += xs) s += `<text class="ax" x="${f1(x(n))}" y="${H - 8}" text-anchor="middle">#${n}</text>`;
  if (isNum(E.peak_elo) && E.peak_elo >= lo && E.peak_elo <= hi) s += `<line class="peakl" x1="${m.l}" x2="${W - m.r}" y1="${f1(y(E.peak_elo))}" y2="${f1(y(E.peak_elo))}"/><text class="peak-t" x="${W - m.r}" y="${f1(y(E.peak_elo) - 5)}" text-anchor="end">peak ${fmtInt(E.peak_elo)} · ${esc(shortModel(E.peak_elo_model))}</text>`;
  // line segments per model
  let seg = [];
  const flush = () => { if (seg.length > 1) s += `<path class="eloline${isD6(seg[0].h.model) ? " d6" : ""}" d="${seg.map((p, i) => (i ? "L" : "M") + f1(x(p.n)) + "," + f1(y(p.y))).join("")}"/>`; seg = []; };
  for (const p of pts) { if (seg.length && seg[0].h.model !== p.h.model) flush(); seg.push(p); }
  flush();
  const r = pts.length > 200 ? 2.4 : pts.length > 80 ? 3 : 3.8;
  for (const p of pts) {
    const win = p.h.winner === "you", d6 = isD6(p.h.model) ? " d6" : "";
    s += `<circle class="${win ? "w" : "l"}${d6}" cx="${f1(x(p.n))}" cy="${f1(y(p.y))}" r="${win ? r : r - 0.4}"/>`;
  }
  if (nowH) s += `<circle class="nowpt" cx="${f1(x(nowH.n))}" cy="${f1(y(nowH.elo))}" r="${r + 2.5}"/>`;
  s += `<line class="xh" id="el-xh" y1="${m.t}" y2="${m.t + ih}" visibility="hidden"/><circle class="hl" id="el-hl" r="6" visibility="hidden"/><rect x="${m.l}" y="0" width="${iw}" height="${H}" fill="transparent"/></svg>`;
  el.innerHTML = s;
  const wins = pts.filter((p) => p.h.winner === "you").length;
  $("#elo-meta").textContent = `${pts.length} games · ${wins}–${pts.length - wins}${liveFresh() ? "" : " · feed stale " + ago(liveT())}`;
  const read = (p) => {
    if (!p) { ro.innerHTML = `<span>hover or focus the chart and use ← / → to step through games</span>`; return; }
    const h = p.h;
    const res = p.now ? "in progress" : h.winner === "you" ? "● win" : "○ loss";
    ro.innerHTML = `<span><b>#${esc(h.n)}</b> ${fmtDate(h.at)}</span><span><b>${res}</b></span><span>${esc(prettyModel(h.model))}${isD6(h.model) ? "" : " · legacy"}</span><span>vs ${esc(h.opp || "?")} (${fmtInt(h.opp_elo)})</span><span>Elo ${fmtInt(h.elo)} → <b>${p.now ? "…" : fmtInt(h.elo_after)}</b> <b>${signed(h.delta, 0)}</b></span>`;
  };
  read(null);
  bindCrosshair(el, all.map((p) => x(p.n)), (i) => {
    const p = all[i];
    const xh = el.querySelector("#el-xh"), hl = el.querySelector("#el-hl");
    xh.setAttribute("x1", x(p.n)); xh.setAttribute("x2", x(p.n)); xh.setAttribute("visibility", "visible");
    hl.setAttribute("cx", x(p.n)); hl.setAttribute("cy", y(p.y)); hl.setAttribute("visibility", "visible");
    read(p);
  }, () => { el.querySelector("#el-xh")?.setAttribute("visibility", "hidden"); el.querySelector("#el-hl")?.setAttribute("visibility", "hidden"); read(null); });
}

const G_FILTERS = [
  { id: "latest", label: () => latestIteration().shortBtn || "latest", fn: (g) => matchesLatestModel(g.model_label, g.checkpoint_sha256) },
  { id: "d6", label: () => "all Ditto 6", fn: (g) => isD6(g.model_label) },
  { id: "all", label: () => "all", fn: () => true },
  { id: "legacy", label: () => "legacy models", fn: (g) => !isD6(g.model_label) },
  { id: "w", label: () => "● wins", fn: (g) => g.winner === "you" },
  { id: "l", label: () => "○ losses", fn: (g) => g.winner === "opponent" },
];
$("#games-filter").addEventListener("click", (e) => {
  const b = e.target.closest("[data-f]"); if (!b) return;
  S.gFilter = b.dataset.f; S.gLimit = 25; renderGames();
});
$("#games-more").addEventListener("click", () => { S.gLimit += 50; renderGames(); });
function resMark(g) {
  if (g.status === "running" || g.status === "preparing") return liveFresh() ? `<span class="res now"><i></i>live</span>` : `<span class="res d"><i></i>unknown</span>`;
  if (g.winner === "you") return `<span class="res w"><i></i>win +</span>`;
  if (g.winner === "opponent") return `<span class="res l"><i></i>loss −</span>`;
  return `<span class="res d"><i></i>draw</span>`;
}
function renderGames() {
  const f = G_FILTERS.find((x) => x.id === S.gFilter) || G_FILTERS[0];
  $("#games-filter").innerHTML = G_FILTERS.map((x) => `<button class="chip" type="button" data-f="${x.id}" aria-pressed="${x.id === S.gFilter}">${esc(x.label())}</button>`).join("");
  const t = $("#games-tbl");
  const games = arr(obj(S.live).games).filter((g) => g.status === "completed" || g.status === "running" || g.status === "preparing").filter(f.fn);
  const list = games.slice(0, S.gLimit);
  $("#games-meta").textContent = `${list.length} of ${games.length}`;
  $("#games-more").hidden = games.length <= S.gLimit;
  if (!list.length) { t.innerHTML = `<tbody><tr><td class="muted">${S.live ? "no matches for this filter." : S.err.live ? "live.json unreachable — retrying." : "loading…"}</td></tr></tbody>`; return; }
  t.innerHTML = `<thead><tr><th>result</th><th>opponent</th><th>model</th><th class="r">Δ Elo</th><th class="r">Elo</th><th class="r">turns</th><th class="r">decisions</th><th class="r">duration</th><th>bridge</th><th class="r">started</th></tr></thead><tbody>${list.map((g) => {
    const after = isNum(g.elo_before) && isNum(g.elo_delta) ? g.elo_before + g.elo_delta : g.elo;
    const q = obj(g.bridge_quality).status;
    const d6 = isD6(g.model_label);
    return `<tr class="${g.status === "running" ? "live" : ""}"><td>${resMark(g)}</td><td>${esc(g.opponent_archetype || "?")}</td>
      <td><span class="badge ${d6 ? "d6" : "legacy"}">${d6 ? "■ " : ""}${esc(shortModel(g.model_label))}</span></td>
      <td class="r">${signed(g.elo_delta, 0)}</td><td class="r">${fmtInt(after)}</td><td class="r">${g.turns ?? "—"}</td><td class="r">${fmtInt(g.model_decisions)}</td>
      <td class="r">${dur(g.elapsed_seconds)}</td><td class="${q === "dirty" ? "q-dirty" : "q-clean"}">${q === "dirty" ? "◌ dirty" : q ? "● " + esc(q) : "—"}</td><td class="r muted">${fmtDate(g.started_at)}</td></tr>`;
  }).join("")}</tbody>`;
}
function renderRanked() { safe(renderD6); safe(renderRkKpis); safe(renderBoard); safe(renderFeed); safe(renderGames); if (S.tab === "ranked") safe(renderElo); }

// ---------- tab 3 · lineage ----------
$("#ladder-metric").addEventListener("click", (e) => {
  const b = e.target.closest("[data-m]"); if (!b) return;
  S.ladderMetric = b.dataset.m;
  document.querySelectorAll("#ladder-metric .chip").forEach((c) => c.setAttribute("aria-pressed", String(c.dataset.m === S.ladderMetric)));
  renderLadder();
});
function ladderMark(r, cx, cy, rad) {
  if (r.reported) return `<rect x="${f1(cx - rad)}" y="${f1(cy - rad)}" width="${f1(2 * rad)}" height="${f1(2 * rad)}" fill="#070A0F" stroke="#F5D04C" stroke-width="2" stroke-dasharray="3 2"/>`;
  if (r.arch === "large") return `<rect class="mk large" x="${f1(cx - rad)}" y="${f1(cy - rad)}" width="${f1(2 * rad)}" height="${f1(2 * rad)}"/>`;
  if (r.arch === "med") return `<circle class="mk med" cx="${f1(cx)}" cy="${f1(cy)}" r="${f1(rad)}"/>`;
  return `<path class="mk other" d="M${f1(cx)},${f1(cy - rad * 1.3)}L${f1(cx + rad * 1.3)},${f1(cy)}L${f1(cx)},${f1(cy + rad * 1.3)}L${f1(cx - rad * 1.3)},${f1(cy)}Z"/>`;
}
function renderLadder() {
  const el = $("#ladder-chart"), ro = $("#ladder-ro");
  const key = S.ladderMetric === "field" ? "f52" : "m52";
  const rows = LADDER.filter((r) => r[key]);
  const W = Math.max(280, el.clientWidth), H = Math.max(220, el.clientHeight);
  const narrow = W < 560;
  const m = { l: 46, r: 16, t: 16, b: narrow ? 34 : 46 };
  const iw = W - m.l - m.r, ih = H - m.t - m.b;
  const lo = S.ladderMetric === "field" ? 40 : 0, hi = S.ladderMetric === "field" ? 85 : 70;
  const x = (i) => m.l + (rows.length === 1 ? iw / 2 : (i + 0.5) * (iw / rows.length));
  const y = (v) => m.t + ih - ((v - lo) / (hi - lo)) * ih;
  let s = svgOpen(W, H);
  for (let v = lo; v <= hi; v += 10) s += `<line class="gridl" x1="${m.l}" x2="${W - m.r}" y1="${f1(y(v))}" y2="${f1(y(v))}"/><text class="ax" x="${m.l - 8}" y="${f1(y(v) + 4)}" text-anchor="end">${v}%</text>`;
  s += `<line class="zerol" x1="${m.l}" x2="${W - m.r}" y1="${f1(y(50))}" y2="${f1(y(50))}"/><text class="ax-t" x="${m.l + 6}" y="${f1(y(50) - 6)}">50% · parity with Ditto 5.2 (eval-only)</text>`;
  // staircase connector through point estimates
  s += `<path d="${rows.map((r, i) => (i ? "L" : "M") + f1(x(i)) + "," + f1(y(r[key][0]))).join("")}" fill="none" stroke="rgba(237,242,248,0.28)" stroke-width="1.2" stroke-dasharray="${S.ladderMetric === "field" ? "5 4" : "0"}"/>`;
  rows.forEach((r, i) => {
    const [v, a, b] = r[key];
    const cx = x(i);
    if (isNum(a) && isNum(b)) {
      const st = r.arch === "large" ? "#F5D04C" : r.arch === "med" ? "#8FB4F0" : "#CFD7E3";
      s += `<line x1="${f1(cx)}" x2="${f1(cx)}" y1="${f1(y(a))}" y2="${f1(y(b))}" stroke="${st}" stroke-width="2"/><line x1="${f1(cx - 6)}" x2="${f1(cx + 6)}" y1="${f1(y(a))}" y2="${f1(y(a))}" stroke="${st}" stroke-width="2"/><line x1="${f1(cx - 6)}" x2="${f1(cx + 6)}" y1="${f1(y(b))}" y2="${f1(y(b))}" stroke="${st}" stroke-width="2"/>`;
    }
    s += ladderMark(r, cx, y(v), r.frontier ? 7 : 5.5);
    s += `<text class="ax-t" x="${f1(cx)}" y="${f1(y(isNum(b) ? b : v) - 10)}" text-anchor="middle" style="fill:#EDF2F8;font-weight:600">${v.toFixed(1)}%</text>`;
    const lab = narrow ? String(i + 1) : r.name.replace(" + CRN-PIMC W=8", " +PIMC").replace("Spec-D ", "D ").replace(" u240", "").replace(" u280", "").replace(" u200", "").replace(" u80", "");
    s += `<text class="ax" x="${f1(cx)}" y="${H - (narrow ? 12 : 26)}" text-anchor="middle">${esc(lab)}</text>`;
    if (!narrow) s += `<text class="ax" x="${f1(cx)}" y="${H - 10}" text-anchor="middle" style="fill:#8391A8">${r.date.slice(5)}</text>`;
  });
  s += `<line class="xh" id="ld-xh" y1="${m.t}" y2="${m.t + ih}" visibility="hidden"/><rect x="${m.l}" y="0" width="${iw}" height="${H}" fill="transparent"/></svg>`;
  el.innerHTML = s;
  const read = (i) => {
    if (i == null) { ro.innerHTML = `<span>${S.ladderMetric === "field" ? "70/30 field" : "direct mirror"} win rate vs Ditto 5.2 with 95% CI · ← / → to step rungs</span>`; return; }
    const r = rows[i], [v, a, b] = r[key];
    ro.innerHTML = `<span><b>${i + 1}. ${esc(r.name)}</b> ${r.date}</span><span><b>${v.toFixed(2)}%</b> ${isNum(a) ? `[${a.toFixed(2)}, ${b.toFixed(2)}]` : "no CI · receipt pending"}</span><span>${esc(r.sub)}</span>`;
  };
  read(null);
  bindCrosshair(el, rows.map((_, i) => x(i)), (i) => {
    const xh = el.querySelector("#ld-xh"); xh.setAttribute("x1", x(i)); xh.setAttribute("x2", x(i)); xh.setAttribute("visibility", "visible"); read(i);
  }, () => { el.querySelector("#ld-xh")?.setAttribute("visibility", "hidden"); read(null); });
}
function renderRungs() {
  const vd = { promoted: "✓ promoted", pass: "✓ pass", fail: "✕ fail", recorded: "○ recorded", reported: "◌ reported" };
  $("#rungs").innerHTML = LADDER.map((r, i) => {
    const sw = r.arch === "large" ? '<i class="sw-sq" aria-hidden="true"></i>' : r.arch === "med" ? '<i class="sw-ci" aria-hidden="true"></i>' : '<i aria-hidden="true" style="width:9px;height:9px;transform:rotate(45deg);background:#CFD7E3;display:inline-block"></i>';
    const ci = (t) => (t && isNum(t[1]) ? `[${t[1].toFixed(2)}, ${t[2].toFixed(2)}]` : "");
    return `<div class="rung${r.frontier ? " frontier-row" : ""}">
      <span class="ix">${String(i + 1).padStart(2, "0")}</span>
      <div class="nm">${sw}${esc(r.name)} <span class="sub">${esc(r.sub)} · ${r.date}${r.receipt ? ` · <a href="${RECEIPTS}${r.receipt}" target="_blank" rel="noopener">receipt ↗</a>` : ""}</span></div>
      <div class="cell"><div class="k">${r.incLabel || "mirror vs incumbent"}</div><div class="v">${r.inc ? r.inc[0].toFixed(2) + "%" : "—"}</div><div class="c">${r.inc ? `${ci(r.inc)} · ${r.inc[3]} Elo` : r.stepB ? "held-out step B " + r.stepB : "eval-time search · no gate run"}</div></div>
      <div class="cell"><div class="k">vs Ditto 5.2 (eval-only)</div><div class="v">${r.m52[0].toFixed(2)}% <span class="muted" style="font-weight:400;font-size:12px">mirror</span></div><div class="c">${r.m52[1] != null ? ci(r.m52) : "receipt pending"}${r.f52 ? ` · field ${r.f52[0].toFixed(2)}%` : ""}</div></div>
      <span class="vd ${r.verdict}">${vd[r.verdict]}</span>
    </div>`;
  }).join("");
}

// ---------- footer ----------
function renderFoot() {
  const errs = Object.entries(S.err).filter(([, v]) => v).map(([k]) => k);
  $("#foot-fetch").textContent = S.lastFetch ? `last fetch ${ago(S.lastFetch / 1000)}${errs.length ? ` · unreachable: ${errs.join(", ")}` : ""}` : "—";
}

// ---------- orchestration ----------
function renderCharts() {
  if (S.tab === "training") safe(renderCurves);
  else if (S.tab === "ranked") { safe(renderD6); safe(renderElo); }
  else if (S.tab === "lineage") safe(renderLadder);
}
function renderAll() {
  safe(renderPills); safe(renderPulse); safe(renderHolo);
  renderTraining(); renderRanked(); safe(renderFoot);
  renderCharts();
}
async function getJson(url) {
  const res = await fetch(url + "?t=" + Date.now(), { cache: "no-store" });
  if (!res.ok) throw new Error("HTTP " + res.status);
  const txt = await res.text();
  if (!txt || !txt.trim()) throw new Error("empty");
  const j = JSON.parse(txt);
  if (!j || typeof j !== "object") throw new Error("not an object");
  return j;
}
async function refresh() {
  if (S.fetching) return;
  S.fetching = true;
  const btn = $("#refresh");
  btn.disabled = true;
  const [l, n, a] = await Promise.allSettled([getJson(LIVE_URL), getJson(NIGHTLY_URL), getJson(AUTORESEARCH_URL)]);
  if (l.status === "fulfilled") { S.live = l.value; S.err.live = null; } else S.err.live = String(l.reason?.message || l.reason);
  if (n.status === "fulfilled") { S.nightly = n.value; S.err.nightly = null; } else S.err.nightly = String(n.reason?.message || n.reason);
  if (a.status === "fulfilled") { S.ar = a.value; S.err.ar = null; } else S.err.ar = String(a.reason?.message || a.reason);
  S.lastFetch = Date.now();
  S.fetching = false;
  btn.disabled = false;
  renderAll();
  document.documentElement.dataset.ready = "1";
}

// ---------- tabs ----------
const TABS = ["training", "ranked", "lineage"];
function setTab(t, push) {
  if (!TABS.includes(t)) t = TABS.includes(DEFAULT_TAB) ? DEFAULT_TAB : "training";
  S.tab = t;
  for (const id of TABS) {
    const on = id === t, b = $("#tab-" + id);
    b.setAttribute("aria-selected", String(on)); b.tabIndex = on ? 0 : -1;
    $("#panel-" + id).hidden = !on;
  }
  if (push && location.hash !== "#" + t) history.replaceState(null, "", location.pathname + location.search + "#" + t);
  renderCharts();
}
document.querySelector(".tabs").addEventListener("click", (e) => { const b = e.target.closest("[data-tab]"); if (b) setTab(b.dataset.tab, true); });
document.querySelector(".tabs").addEventListener("keydown", (e) => {
  if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
  const i = TABS.indexOf(S.tab) + (e.key === "ArrowRight" ? 1 : -1);
  const t = TABS[(i + TABS.length) % TABS.length];
  setTab(t, true); $("#tab-" + t).focus();
});
window.addEventListener("hashchange", () => setTab(location.hash.slice(1), false));
document.addEventListener("keydown", (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const tg = e.target;
  if (tg && (tg.tagName === "INPUT" || tg.tagName === "TEXTAREA" || tg.isContentEditable)) return;
  if (e.key === "1" || e.key === "2" || e.key === "3") setTab(TABS[+e.key - 1], true);
  else if (e.key === "r") refresh();
});
$("#refresh").addEventListener("click", refresh);

// ---------- resize / clocks ----------
let rz = 0, lastW = window.innerWidth;
window.addEventListener("resize", () => {
  if (window.innerWidth === lastW) return;
  lastW = window.innerWidth;
  clearTimeout(rz); rz = setTimeout(renderCharts, 140);
});
setInterval(() => { safe(renderPills); safe(renderFoot); }, 5000);
document.addEventListener("visibilitychange", () => { if (!document.hidden) refresh(); });

renderRungs();
setTab(location.hash.slice(1) || DEFAULT_TAB, false);
mountHero();
refresh();
setInterval(() => { if (!document.hidden) refresh(); }, POLL_MS);
