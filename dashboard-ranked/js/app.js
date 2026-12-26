// ditto court · standalone Ditto 7.0 / 6.0 Ranked Arceus tracker & live tabletop board.
// polls live.json every 15s; blank/standby beats stale.
"use strict";

const GIST_LIVE_URL = "https://gist.githubusercontent.com/zarnab222-dev/5ed601b0816b7f3a5fa5ff536b476f75/raw/live.json";
const SPRITE_BASE = "https://r2.limitlesstcg.net/pokemon/gen9/";
const EXPORT_SPRITE_PROXY = "/api/sprite?slug=";
const POLL_MS = 15000;
const STALE_S = 300;
const ARCEUS_TARGET = [1850, 2000];
const SVGNS = "http://www.w3.org/2000/svg";

const S = {
  live: null,
  err: null,
  scope: "latest", // latest | d7 | d6
  scopeAutoPicked: false,
  resFilter: "all", // all | win | loss
  showDirty: false,
  archFilter: null,
  sortKey: "games",
  sortDir: -1,
  logLimit: 30,
  eloHoverIdx: null,
};

// ---------- helpers ----------
const $ = (sel) => document.querySelector(sel);
const isNum = (v) => typeof v === "number" && Number.isFinite(v);
const arr = (v) => (Array.isArray(v) ? v : []);
const obj = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : {});
const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmtInt = (n) => (isNum(n) ? Math.round(n).toLocaleString("en-US") : "—");
const pct = (p, d = 1) => (isNum(p) ? (p * 100).toFixed(d) + "%" : "—");
const signed = (n, d = 0) => (isNum(n) ? (n > 0 ? "+" : "") + n.toFixed(d) : "—");

function parseUtc(val) {
  if (val == null || val === "") return null;
  if (isNum(val)) return val > 1e12 ? val : val * 1000;
  const num = Number(val);
  if (Number.isFinite(num) && /^\d+(\.\d+)?$/.test(String(val).trim())) {
    return num > 1e12 ? num : num * 1000;
  }
  const t = Date.parse(String(val));
  return Number.isFinite(t) ? t : null;
}

function ago(ts) {
  if (!isNum(ts)) return "unknown";
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 45) return s + "s ago";
  if (s < 3600) return Math.round(s / 60) + "m ago";
  if (s < 86400) return (s / 3600).toFixed(1) + "h ago";
  return Math.round(s / 86400) + "d ago";
}

function liveTimestamp() {
  const L = obj(S.live);
  return parseUtc(L.updated_utc || L.updated_at);
}

function liveFresh() {
  const t = liveTimestamp();
  return isNum(t) && (Date.now() - t) / 1000 <= STALE_S;
}

function inLiveGame() {
  const L = obj(S.live);
  return liveFresh() && L.state === "playing" && !!L.match;
}

function isDitto7(label, sha) {
  const s = String(label || "");
  const h = String(sha || "").toLowerCase();
  return /ditto\s*7/i.test(s) || h.startsWith("8dc01b74");
}

function isDitto6(label, sha) {
  const s = String(label || "");
  const h = String(sha || "").toLowerCase();
  return /ditto\s*6/i.test(s) || /spec-[a-z]/i.test(s) || h.startsWith("42f545cc") || h.startsWith("1463a870") || h.startsWith("6c185879") || h.startsWith("9d5ab9cb") || h.startsWith("08eaa9a4");
}

function isModernDitto(label, sha) {
  return isDitto7(label, sha) || isDitto6(label, sha);
}

function sideDisplayName(label) {
  const m = String(label || "").match(/ditto\s*(\d+(?:\.\d+)?)/i);
  return m ? `Ditto ${m[1]}` : "Ditto 7.0";
}

function latestModelInfo(live = S.live) {
  const L = obj(live);
  const am = obj(L.active_model);
  const qm = obj(L.queued_model);
  const mt = obj(L.model_totals);
  const rankedGames = arr(L.games).filter((g) => g && g.mode === "ranked" && isModernDitto(g.model_label || g.model, g.checkpoint_sha256));
  const newestGame = rankedGames[0] || {};
  const byModel = arr(obj(L.elo_tracker).by_model).filter((b) => isModernDitto(b.model_label || b.model, b.checkpoint_sha256));
  const newestBm = byModel[byModel.length - 1] || {};
  const activeOk = isModernDitto(am.model_label, am.checkpoint_sha256);
  const queuedOk = isModernDitto(qm.model_label, qm.checkpoint_sha256);
  const mtOk = isModernDitto(mt.model_label, mt.checkpoint_sha256);
  const label = String((activeOk ? am.model_label : "") || (queuedOk ? qm.model_label : "") || (mtOk ? mt.model_label : "") || newestGame.model_label || newestGame.model || newestBm.model_label || "").trim();
  const sha = String((activeOk ? am.checkpoint_sha256 : "") || (queuedOk ? qm.checkpoint_sha256 : "") || (mtOk ? mt.checkpoint_sha256 : "") || newestGame.checkpoint_sha256 || "").trim().toLowerCase();
  const verMatch = label.match(/^Ditto\s*(\d+(?:\.\d+)?)/i);
  const verTag = verMatch ? verMatch[1] : "";
  const stripped = label
    .replace(/^Ditto\s*\d+(?:\.\d+)?\s*[-–·]\s*/i, "")
    .replace(/\s*\((?:cb5160f|139546b)\)/i, "")
    .trim();
  const pretty = label
    ? (verTag ? `Ditto ${verTag} · ${stripped || "latest"}` : stripped || label)
    : "Latest iteration";
  const specMatch = label.match(/\b(spec-[a-z0-9*]+)/i);
  const pufferMatch = stripped.match(/^(v\d+\s+[0-9.]+[bmk]?)/i);
  const shortBtn = specMatch
    ? specMatch[1]
    : pufferMatch
      ? (verTag ? `${verTag} ${pufferMatch[1]}` : pufferMatch[1])
      : (label ? shortModel(label).slice(0, 16) : "Latest");
  const slug = shortBtn.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "latest";
  return { label, sha, sha8: sha.slice(0, 8), pretty, shortBtn, slug };
}

function matchesLatest(label, sha, live = S.live) {
  const info = latestModelInfo(live);
  const s = String(label || "").trim().toLowerCase();
  const h = String(sha || "").trim().toLowerCase();
  if (info.sha8 && h && h.startsWith(info.sha8)) return true;
  if (info.label && s && s === info.label.toLowerCase()) return true;
  return false;
}

function matchesScope(g, scope) {
  const lbl = g.model_label || g.model || "";
  const sha = g.checkpoint_sha256 || "";
  if (scope === "d7") return isDitto7(lbl, sha);
  if (scope === "d6") return isDitto6(lbl, sha);
  if (!isModernDitto(lbl, sha)) return false;
  return matchesLatest(lbl, sha);
}

function syncScopeButton() {
  const btn = $("#scope-latest-btn");
  if (!btn) return;
  const info = latestModelInfo();
  btn.textContent = info.shortBtn;
  btn.title = info.label || "Most recent iteration";
}

function isCleanGame(g) {
  const q = obj(g.bridge_quality).status;
  if (q && q !== "clean") return false;
  if (g.status && g.status !== "completed") return false;
  return g.winner === "you" || g.winner === "opponent" || g.winner === "draw";
}

function shortModel(label) {
  if (!label) return "unknown";
  const m = String(label).match(/^Ditto\s*(\d+(?:\.\d+)?)\s*[-–·]\s*(.+)$/i);
  let s = m ? `${m[1]} · ${m[2]}` : String(label);
  s = s.replace(/\s*\((?:cb5160f|139546b)\)/i, "").replace(/\s*\+\s*W=(\d+)\s+CRN-PIMC/i, " + W=$1");
  return s.length > 24 ? s.slice(0, 23) + "…" : s;
}

function wilsonCI(w, n, z = 1.959964) {
  if (!n) return null;
  const p = w / n;
  const d = 1 + (z * z) / n;
  const c = (p + (z * z) / (2 * n)) / d;
  const m = (z * Math.sqrt((p * (1 - p) + (z * z) / (4 * n)) / n)) / d;
  return [Math.max(0, c - m), Math.min(1, c + m)];
}

function initials(name) {
  const parts = String(name || "?").replace(/[^A-Za-z0-9 ]/g, "").trim().split(/\s+/);
  return (parts[0]?.[0] || "?") + (parts[1]?.[0] || parts[0]?.[1] || "");
}

function spriteImg(slug, alt, cls = "mon-sprite") {
  if (!slug) {
    return `<span class="mon-fallback" aria-hidden="true">${esc(initials(alt).toUpperCase())}</span>`;
  }
  const safeSlug = encodeURIComponent(String(slug).toLowerCase());
  const fb = esc(initials(alt).toUpperCase());
  return `<img class="${cls}" src="${SPRITE_BASE}${safeSlug}.png" alt="${esc(alt || slug)}" loading="eager" decoding="async" onerror="this.outerHTML='<span class=\\'mon-fallback\\' aria-hidden=\\'true\\'>${fb}</span>'" />`;
}

function energyPipsHtml(mon) {
  const tokens = arr(mon.energy);
  const names = arr(mon.energy_names);
  const items = [];
  if (tokens.length) {
    for (const tok of tokens) {
      const t = String(tok).toUpperCase();
      items.push(`<span class="energy-pip e-${esc(t)}" title="${esc(t)} energy">${esc(t)}</span>`);
    }
  } else if (names.length) {
    for (const nm of names) {
      const m = String(nm).match(/\{([A-Z])\}/);
      const t = m ? m[1] : "C";
      items.push(`<span class="energy-pip e-${esc(t)}" title="${esc(nm)}">${esc(t)}</span>`);
    }
  }
  const specials = names.filter((n) => !/^Basic\b/i.test(n));
  if (specials.length) {
    items.push(`<span class="attach-txt">${esc(specials.join(", "))}</span>`);
  }
  for (const tool of arr(mon.tools)) {
    items.push(`<span class="attach-txt">tool: ${esc(tool)}</span>`);
  }
  for (const cond of arr(mon.conditions)) {
    items.push(`<span class="cond-txt">${esc(cond)}</span>`);
  }
  return items.join("");
}

function prizeGridHtml(prizes, sideCls) {
  const rem = isNum(prizes) ? Math.max(0, Math.min(6, prizes)) : null;
  const cells = [];
  for (let i = 0; i < 6; i++) {
    const isRem = rem != null && i < rem;
    cells.push(`<div class="prize-card ${isRem ? "rem " + sideCls : "taken"}" title="${isRem ? "prize remaining" : "prize taken"}">${isRem ? "★" : "×"}</div>`);
  }
  return `<div class="prizes-block">
    <div class="zone-label"><span>prizes left</span><b class="num">${rem != null ? rem + "/6" : "—"}</b></div>
    <div class="prize-grid" aria-label="${rem != null ? rem + " of 6 prizes remaining" : "prizes unknown"}">${cells.join("")}</div>
  </div>`;
}

function activeCardHtml(mon, sideCls) {
  const m = obj(mon);
  if (!m.name) {
    return `<div class="active-slot"><div class="mon-sprite-box"><span class="mon-fallback">—</span></div><div class="mon-info"><div class="mon-name">no active Pokemon</div></div></div>`;
  }
  const hp = isNum(m.hp) ? m.hp : null;
  const dmg = isNum(m.damage) ? m.damage : 0;
  const rem = hp != null ? Math.max(0, hp - dmg) : null;
  const pctHp = hp ? Math.max(0, Math.min(100, (rem / hp) * 100)) : 100;
  const lowCls = pctHp <= 35 ? " low" : "";
  const attach = energyPipsHtml(m);
  return `<div class="active-slot">
    <div class="mon-sprite-box">${spriteImg(m.slug, m.name, "mon-sprite")}</div>
    <div class="mon-info">
      <div class="mon-top">
        <span class="mon-name" title="${esc(m.name)}">${esc(m.name)}</span>
        <span class="hp-text">${rem != null ? `${rem}/${hp} hp` : "—"}${dmg > 0 ? `<span class="dmg-num">-${dmg}</span>` : ""}</span>
      </div>
      ${hp != null ? `<div class="hp-track"><div class="hp-fill${lowCls}" style="width:${pctHp.toFixed(1)}%"></div></div>` : ""}
      ${attach ? `<div class="mon-attach">${attach}</div>` : `<div class="mon-attach"><span class="attach-txt">${isNum(m.retreat) ? "retreat " + m.retreat : "no attachments"}</span></div>`}
    </div>
  </div>`;
}

function benchRowHtml(benchList) {
  const list = arr(benchList).slice(0, 5);
  const slots = [];
  for (let i = 0; i < 5; i++) {
    const m = list[i];
    if (!m || !m.name) {
      slots.push(`<div class="bench-slot empty">bench</div>`);
      continue;
    }
    const hp = isNum(m.hp) ? m.hp : null;
    const dmg = isNum(m.damage) ? m.damage : 0;
    const rem = hp != null ? Math.max(0, hp - dmg) : null;
    const pctHp = hp ? Math.max(0, Math.min(100, (rem / hp) * 100)) : 100;
    const pips = energyPipsHtml(m);
    slots.push(`<div class="bench-slot">
      <div class="bench-head">
        ${spriteImg(m.slug, m.name, "bench-sprite")}
        <span class="bench-name" title="${esc(m.name)}">${esc(m.name)}</span>
      </div>
      <div class="bench-hp num">
        <span>${rem != null ? `${rem}/${hp}` : "—"}</span>
        ${dmg > 0 ? `<span style="color:var(--loss)">-${dmg}</span>` : ""}
      </div>
      ${hp != null ? `<div class="hp-track" style="height:4px"><div class="hp-fill${pctHp <= 35 ? " low" : ""}" style="width:${pctHp.toFixed(0)}%"></div></div>` : ""}
      ${pips ? `<div class="mon-attach" style="margin-top:2px">${pips}</div>` : ""}
    </div>`);
  }
  return `<div class="bench-row">${slots.join("")}</div>`;
}

function formatSearchKey(key) {
  if (Array.isArray(key)) return key.join(" ");
  if (key == null) return "action";
  return String(key);
}

// ---------- RENDER: HEADER ----------
function renderHeader() {
  const hb = $("#heartbeat");
  const L = obj(S.live);
  if (!S.live) {
    hb.textContent = S.err ? "feed error · retrying..." : "connecting...";
    hb.className = "heartbeat" + (S.err ? " is-stale" : "");
    return;
  }
  const fresh = liveFresh();
  const M = obj(L.match);
  if (inLiveGame()) {
    const turn = isNum(M.turn) ? "T" + M.turn : "starting";
    const opp = L.opponent_archetype || "opponent pending";
    hb.textContent = `playing ${turn} vs ${opp} · ${ago(liveTimestamp())}`;
    hb.className = "heartbeat is-live";
  } else if (fresh) {
    hb.textContent = `standby (${L.state || "idle"}) · updated ${ago(liveTimestamp())}`;
    hb.className = "heartbeat";
  } else {
    hb.textContent = `feed stale · last update ${ago(liveTimestamp())}`;
    hb.className = "heartbeat is-stale";
  }
}

// ---------- RENDER: LIVE POKEMON TCG PLAYMAT ----------
function renderBoard() {
  const mat = $("#playmat");
  const title = $("#board-title");
  const meta = $("#board-meta");
  const L = obj(S.live);

  if (!S.live) {
    mat.innerHTML = `<div class="standby-box"><div class="standby-title">${S.err ? "unable to reach live.json" : "connecting to live feed..."}</div><div>${S.err ? esc(S.err) + " · retrying every 15s." : "fetching latest Ranked state from GitHub Gist."}</div></div>`;
    return;
  }

  if (!inLiveGame()) {
    const fresh = liveFresh();
    const curModel = obj(L.active_model).model_label || obj(L.queued_model).model_label || obj(L.model_totals).model_label || "Ditto 7.0";
    const lastG = arr(L.games).find((g) => g.mode === "ranked" && g.status === "completed" && isModernDitto(g.model_label || g.model, g.checkpoint_sha256));
    const lastNote = lastG
      ? `last completed game: ${lastG.winner === "you" ? "Win" : lastG.winner === "opponent" ? "Loss" : "Draw"} vs ${esc(lastG.opponent_archetype || "Unknown")} (${ago(parseUtc(lastG.started_at))})`
      : "no completed ranked games yet";
    title.textContent = "live tabletop";
    meta.textContent = fresh ? `standby · ${L.state || "idle"} · ${ago(liveTimestamp())}` : `stale · ${ago(liveTimestamp())}`;
    mat.innerHTML = `<div class="standby-box">
      <div class="standby-title">${fresh ? "between games" : "live feed is stale"}</div>
      <div>${fresh ? `controller is in ${esc(L.state || "idle")} on ${esc(shortModel(curModel))}. the full Pokemon TCG board appears automatically once the next match starts.` : `last heartbeat was ${ago(liveTimestamp())}. blank beats stale — board resumes when the publisher pushes again.`}</div>
      <div style="margin-top:4px;color:var(--ink-dim)">${lastNote}</div>
    </div>`;
    return;
  }

  const M = obj(L.match);
  const you = obj(M.you);
  const opp = obj(M.opponent);
  const ratings = obj(L.ratings);
  const youElo = obj(ratings.you).ladder2_elo;
  const oppElo = obj(ratings.opponent).ladder2_elo;
  const oppArch = L.opponent_archetype || "identifying deck...";
  const curModel = obj(L.active_model).model_label || "Ditto 7.0";
  const wp = isNum(L.win_prob) ? Math.max(0, Math.min(1, L.win_prob)) : null;
  const wpPct = wp != null ? (wp * 100).toFixed(1) : null;
  const oppWpPct = wp != null ? ((1 - wp) * 100).toFixed(1) : null;
  const stadium = M.stadium || you.stadium || opp.stadium || null;
  const search = obj(L.search);
  const sLast = obj(search.last);
  const decCount = obj(L.phase).model_decisions;

  title.textContent = `live game · vs ${oppArch}`;
  meta.textContent = `${shortModel(curModel)} · ${isNum(decCount) ? decCount + " decisions · " : ""}${ago(liveTimestamp())}`;

  // Opponent Discard peek
  const oppDiscTop = arr(opp.discard_top);
  const youDiscTop = arr(you.discard_top);

  // Hand cards
  const handList = arr(you.hand);
  const handHtml = handList.length
    ? handList.map((c) => {
        const cat = String(c.category || "").toLowerCase();
        const catCls = cat === "pokemon" ? "cat-pokemon" : cat === "trainer" ? "cat-trainer" : cat === "energy" ? "cat-energy" : "";
        return `<span class="hand-card ${catCls}">${esc(c.name)}</span>`;
      }).join("")
    : `<span style="color:var(--ink-dim);font-size:var(--text-sm)">${isNum(you.handCount) ? you.handCount + " cards in hand (details sync on next publisher tick)" : "hand count pending"}</span>`;

  // Live CRN-PIMC search panel
  const cands = arr(sLast.candidate_qs);
  let searchHtml = "";
  if (cands.length) {
    const rows = cands.slice(0, 4).map((c) => {
      const chosen = c.live_index === sLast.chosen_index;
      const qPct = isNum(c.q) ? (c.q * 100).toFixed(1) + "%" : "—";
      const pPct = isNum(c.prior) ? (c.prior * 100).toFixed(0) + "%" : "—";
      const w = isNum(c.q) ? Math.max(2, Math.min(100, c.q * 100)) : 0;
      return `<div class="cand-row${chosen ? " chosen" : ""}">
        <span class="cand-name">${chosen ? "▸ " : ""}${esc(formatSearchKey(c.key))}</span>
        <span class="cand-bar"><i style="width:${w.toFixed(1)}%"></i></span>
        <span class="cand-q num">Q ${qPct} · p ${pPct}</span>
      </div>`;
    }).join("");
    searchHtml = `<div class="search-cands">${rows}</div>`;
  } else if (search.enabled) {
    const reason = sLast.reason ? `last decision: ${esc(sLast.reason)}` : "waiting for non-forced search decision";
    searchHtml = `<div style="color:var(--ink-dim);font-size:var(--text-sm)">CRN-PIMC W=${esc(search.worlds ?? 8)} active · ${reason}${isNum(sLast.elapsed_ms) ? " (" + Math.round(sLast.elapsed_ms) + " ms)" : ""}</div>`;
  } else {
    const feed = arr(L.feed).slice(0, 4);
    searchHtml = feed.length
      ? feed.map((d) => `<div style="font-size:var(--text-sm);color:var(--ink-muted)">#${esc(d.decision_index)} <b style="color:var(--ink)">${esc(d.label || "—")}</b> · ${pct(d.win_prob, 1)}</div>`).join("")
      : `<div style="color:var(--ink-dim);font-size:var(--text-sm)">awaiting decision telemetry...</div>`;
  }

  const searchHeadRight = search.enabled
    ? `W=${esc(search.worlds ?? 8)}${isNum(sLast.elapsed_ms) && sLast.used_search ? " · " + Math.round(sLast.elapsed_ms) + " ms" : ""}${sLast.overrode ? " · override" : ""}`
    : "greedy";

  mat.innerHTML = `
    <!-- OPPONENT HALF -->
    <div class="mat-half opp-half">
      <div class="zone-col">
        <div class="side-id">
          <div class="side-name opp"><span>◆</span><span>${esc(oppArch)}</span></div>
          <div class="side-sub num">${isNum(oppElo) ? "Elo " + fmtInt(oppElo) : "Ranked opponent"}${M.went ? " · went " + (M.went === "1st" ? "2nd" : "1st") : ""}</div>
        </div>
        ${prizeGridHtml(opp.prizes, "opp")}
      </div>

      <div class="field-col">
        ${activeCardHtml(opp.active, "opp")}
        ${benchRowHtml(opp.bench)}
      </div>

      <div class="zone-col">
        <div class="zone-stats">
          <div class="zone-stat"><span>hand</span><b>${opp.handCount ?? "—"}</b></div>
          <div class="zone-stat"><span>deck</span><b>${opp.deckCount ?? "—"}</b></div>
          <div class="zone-stat"><span>discard</span><b>${opp.discard_count ?? "—"}</b></div>
        </div>
        ${oppDiscTop.length ? `<div class="discard-peek" title="recent discards">${esc(oppDiscTop.slice(0, 2).join(", "))}</div>` : ""}
      </div>
    </div>

    <!-- CENTER ARENA RIBBON -->
    <div class="arena-ribbon">
      <div class="turn-col">
        <div class="turn-main num">Turn ${esc(M.turn ?? "?")} · ${M.my_turn ? "Ditto to act" : "Opponent to act"}</div>
        <div class="turn-sub">${stadium ? "Stadium: " + esc(stadium) : "No stadium in play"} · deck ${esc(L.deck || "hammers")}</div>
      </div>

      <div class="wp-col">
        <div class="wp-labels">
          <span class="you-wp wp-pct">Ditto ${wpPct != null ? wpPct + "%" : "—"}</span>
          <span class="opp-wp wp-pct">Opp ${oppWpPct != null ? oppWpPct + "%" : "—"}</span>
        </div>
        <div class="wp-bar" role="img" aria-label="Ditto win probability ${wpPct ?? "unknown"} percent">
          <div class="wp-bar-fill" style="width:${wpPct ?? 50}%"></div>
          <div class="wp-midline"></div>
        </div>
      </div>

      <div class="move-col">
        <div>last move: <b>${esc(L.move_label || "awaiting action")}</b></div>
        <div>run ${esc(L.active_run_id || "—")}</div>
      </div>
    </div>

    <!-- DITTO HALF -->
    <div class="mat-half you-half">
      <div class="zone-col">
        <div class="side-id">
          <div class="side-name you"><span>●</span><span>${esc(sideDisplayName(curModel))}</span></div>
          <div class="side-sub num">${isNum(youElo) ? "Elo " + fmtInt(youElo) : shortModel(curModel)}${M.went ? " · went " + esc(M.went) : ""}</div>
        </div>
        ${prizeGridHtml(you.prizes, "you")}
      </div>

      <div class="field-col">
        ${activeCardHtml(you.active, "you")}
        ${benchRowHtml(you.bench)}
      </div>

      <div class="zone-col">
        <div class="zone-stats">
          <div class="zone-stat"><span>hand</span><b>${you.handCount ?? "—"}</b></div>
          <div class="zone-stat"><span>deck</span><b>${you.deckCount ?? "—"}</b></div>
          <div class="zone-stat"><span>discard</span><b>${you.discard_count ?? "—"}</b></div>
        </div>
        ${youDiscTop.length ? `<div class="discard-peek" title="recent discards">${esc(youDiscTop.slice(0, 2).join(", "))}</div>` : ""}
      </div>
    </div>

    <!-- HAND + LIVE CRN-PIMC SEARCH TRAY -->
    <div class="mat-footer">
      <div>
        <div class="subtray-title">
          <span>Ditto's hand (${you.handCount ?? handList.length})</span>
          <span style="font-weight:400;color:var(--ink-dim)">blue = Pokemon · violet = Trainer · amber = Energy</span>
        </div>
        <div class="hand-cards">${handHtml}</div>
      </div>
      <div>
        <div class="subtray-title">
          <span>CRN-PIMC search</span>
          <span class="num" style="color:var(--tie)">${searchHeadRight}</span>
        </div>
        ${searchHtml}
      </div>
    </div>
  `;
}

// ---------- FILTERED GAMES FOR CURRENT SCOPE ----------
function scopedRankedGames() {
  const games = arr(obj(S.live).games).filter((g) => g.mode === "ranked");
  return games.filter((g) => matchesScope(g, S.scope));
}

function scopeLabel(scope) {
  if (scope === "latest") return latestModelInfo().pretty;
  if (scope === "d7") return "All Ditto 7.0";
  return "All Ditto 6.0";
}

// ---------- SCOPED SUMMARY STATS (shared by strip + exports) ----------
function computeSummary() {
  const allScoped = scopedRankedGames();
  const clean = allScoped.filter(isCleanGame);
  const dirtyN = allScoped.length - clean.length;

  let w = 0, l = 0, t = 0;
  let f1W = 0, f1L = 0, f2W = 0, f2L = 0;
  for (const g of clean) {
    if (g.winner === "you") {
      w++;
      if (g.went === "1st") f1W++;
      else if (g.went === "2nd") f2W++;
    } else if (g.winner === "opponent") {
      l++;
      if (g.went === "1st") f1L++;
      else if (g.went === "2nd") f2L++;
    } else {
      t++;
    }
  }
  const n = w + l + t;
  const wr = n ? w / n : null;
  const ci = wilsonCI(w, n);
  const f1N = f1W + f1L;
  const f2N = f2W + f2L;

  // Elo stats in scope
  const E = obj(obj(S.live).elo_tracker);
  const liveElo = obj(obj(obj(S.live).ratings).you).ladder2_elo;
  const ratedScoped = clean.filter((g) => isNum(g.elo) || isNum(g.elo_before));
  const curElo = isNum(liveElo) ? liveElo : (ratedScoped[0]?.elo ?? E.current_elo ?? null);
  const oldest = ratedScoped[ratedScoped.length - 1];
  const startElo = oldest ? (isNum(oldest.elo_before) ? oldest.elo_before : oldest.elo) : null;
  const deltaElo = isNum(curElo) && isNum(startElo) ? curElo - startElo : null;
  const gap = isNum(curElo) ? ARCEUS_TARGET[0] - curElo : null;

  return { clean, dirtyN, w, l, t, n, wr, ci, f1W, f1L, f2W, f2L, f1N, f2N, curElo, deltaElo, gap, scopeName: scopeLabel(S.scope) };
}

// ---------- RENDER: TRAINING COURT SUMMARY STRIP ----------
function renderSummary() {
  const box = $("#kpi-strip");
  const meta = $("#summary-meta");
  const { clean, dirtyN, w, l, t, n, wr, ci, f1W, f1L, f2W, f2L, f1N, f2N, curElo, deltaElo, gap, scopeName } = computeSummary();

  // Streak & Last 10
  const last10 = clean.slice(0, 10);
  let streakChar = "";
  let streakLen = 0;
  for (const g of clean) {
    const ch = g.winner === "you" ? "W" : g.winner === "opponent" ? "L" : "T";
    if (!streakChar) { streakChar = ch; streakLen = 1; }
    else if (ch === streakChar) streakLen++;
    else break;
  }

  meta.textContent = `${scopeName} · ${n} clean games${dirtyN ? " (" + dirtyN + " dirty excluded)" : ""}`;

  const pips = last10.length
    ? last10.slice().reverse().map((g) => {
        const cls = g.winner === "you" ? "w" : g.winner === "opponent" ? "l" : "t";
        const ch = g.winner === "you" ? "W" : g.winner === "opponent" ? "L" : "T";
        return `<span class="pip ${cls}" title="${ch} vs ${esc(g.opponent_archetype || "Unknown")}">${ch}</span>`;
      }).join("")
    : `<span style="color:var(--ink-dim);font-size:var(--text-sm)">no completed games in scope</span>`;

  box.innerHTML = `
    <div class="kpi-cell">
      <div class="kpi-k">clean record (W-L${t ? "-T" : ""})</div>
      <div class="kpi-val">
        <span>${w}-${l}${t ? "-" + t : ""}</span>
        ${wr != null ? `<span class="wr-accent${wr < 0.5 ? " down" : ""}">${pct(wr, 1)}</span>` : ""}
      </div>
      <div class="kpi-sub num">${ci ? `95% Wilson [${(ci[0] * 100).toFixed(1)}%, ${(ci[1] * 100).toFixed(1)}%]` : "awaiting first clean result"}</div>
    </div>

    <div class="kpi-cell">
      <div class="kpi-k">going 1st vs going 2nd</div>
      <div class="kpi-val" style="font-size:1.1875rem">
        <span>1st: ${f1W}-${f1L}${f1N ? " (" + pct(f1W / f1N, 0) + ")" : ""}</span>
      </div>
      <div class="kpi-sub num">2nd: ${f2W}-${f2L}${f2N ? " (" + pct(f2W / f2N, 0) + ")" : ""}</div>
    </div>

    <div class="kpi-cell">
      <div class="kpi-k">Arceus Elo</div>
      <div class="kpi-val">
        <span>${fmtInt(curElo)}</span>
        ${isNum(deltaElo) ? `<span class="wr-accent${deltaElo < 0 ? " down" : ""}">${signed(deltaElo, 0)}</span>` : ""}
      </div>
      <div class="kpi-sub num">${isNum(gap) ? (gap > 0 ? fmtInt(gap) + " Elo to 1,850 target" : "inside 1,850-2,000 target") : "unrated"}</div>
    </div>

    <div class="kpi-cell">
      <div class="kpi-k">recent form · streak ${streakLen ? streakChar + streakLen : "—"}</div>
      <div class="form-pips">${pips}</div>
    </div>
  `;
}

// ---------- MATCHUP ROWS IN CURRENT SCOPE + SORT (shared by table + exports) ----------
function computeMatchupRows() {
  const clean = scopedRankedGames().filter(isCleanGame);

  const byArch = new Map();
  for (const g of clean) {
    const key = g.opponent_archetype || "Unknown";
    if (!byArch.has(key)) {
      byArch.set(key, {
        archetype: key,
        sprites: arr(g.opponent_sprites),
        w: 0, l: 0, t: 0,
        f1W: 0, f1L: 0, f2W: 0, f2L: 0,
        turnsSum: 0, turnsN: 0,
      });
    }
    const row = byArch.get(key);
    if (!row.sprites.length && arr(g.opponent_sprites).length) row.sprites = arr(g.opponent_sprites);
    if (g.winner === "you") {
      row.w++;
      if (g.went === "1st") row.f1W++;
      else if (g.went === "2nd") row.f2W++;
    } else if (g.winner === "opponent") {
      row.l++;
      if (g.went === "1st") row.f1L++;
      else if (g.went === "2nd") row.f2L++;
    } else {
      row.t++;
    }
    if (isNum(g.turns)) { row.turnsSum += g.turns; row.turnsN++; }
  }

  const rows = Array.from(byArch.values()).map((r) => ({
    ...r,
    games: r.w + r.l + r.t,
    wr: r.w / Math.max(1, r.w + r.l + r.t),
    avgTurns: r.turnsN ? r.turnsSum / r.turnsN : null,
  }));

  rows.sort((a, b) => {
    let cmp = 0;
    if (S.sortKey === "archetype") cmp = a.archetype.localeCompare(b.archetype);
    else if (S.sortKey === "wr") cmp = a.wr - b.wr || a.games - b.games;
    else cmp = a.games - b.games || a.wr - b.wr;
    return cmp * S.sortDir;
  });
  return rows;
}

// ---------- RENDER: TRAINING COURT MATCHUP MATRIX ----------
function renderMatchups() {
  const tbody = $("#matchup-body");
  const meta = $("#matchup-meta");
  const rows = computeMatchupRows();
  syncExportAvailability(rows.length);

  document.querySelectorAll("#matchup-table th.sortable").forEach((th) => {
    th.classList.toggle("sorted", th.dataset.sort === S.sortKey);
  });

  meta.textContent = `${rows.length} opponent archetype${rows.length === 1 ? "" : "s"} · click a row to filter match log`;

  if (!rows.length) {
    tbody.innerHTML = `<tr><td colspan="7" class="empty-state">no clean games in this scope yet. switch scope above or wait for the current game to finish.</td></tr>`;
    return;
  }

  tbody.innerHTML = rows.map((r) => {
    const selected = S.archFilter === r.archetype;
    const sp = r.sprites.slice(0, 2).map((slug) => spriteImg(slug, r.archetype, "")).join("");
    const wPct = (r.w / r.games) * 100;
    const tPct = (r.t / r.games) * 100;
    const wrCls = r.wr > 0.501 ? "wr-pos" : r.wr < 0.499 ? "wr-neg" : "wr-even";
    const f1N = r.f1W + r.f1L;
    const f2N = r.f2W + r.f2L;
    return `<tr class="${selected ? "selected" : ""}" data-arch="${esc(r.archetype)}">
      <td><div class="arch-cell"><span class="sprite-pair">${sp || spriteImg(null, r.archetype, "")}</span><span>${esc(r.archetype)}</span></div></td>
      <td class="num">${r.w}-${r.l}${r.t ? "-" + r.t : ""} <span style="color:var(--ink-dim)">(${r.games})</span></td>
      <td class="num ${wrCls}">${pct(r.wr, 1)}</td>
      <td><div class="ratio-bar" title="${r.w}W ${r.l}L ${r.t}T"><div class="ratio-w" style="width:${wPct.toFixed(1)}%"></div><div class="ratio-t" style="width:${tPct.toFixed(1)}%"></div></div></td>
      <td class="num hide-sm" style="color:var(--ink-muted)">${f1N ? `${r.f1W}-${r.f1L}` : "—"}</td>
      <td class="num hide-sm" style="color:var(--ink-muted)">${f2N ? `${r.f2W}-${r.f2L}` : "—"}</td>
      <td class="num hide-xs" style="color:var(--ink-muted)">${r.avgTurns != null ? r.avgTurns.toFixed(1) : "—"}</td>
    </tr>`;
  }).join("");
}

// ---------- RENDER: ELO TRAJECTORY CHART ----------
function renderEloChart() {
  const wrap = $("#elo-chart");
  const ro = $("#elo-readout");
  const meta = $("#elo-meta");
  const E = obj(obj(S.live).elo_tracker);
  const rawHist = arr(E.history);
  const gameById = new Map(arr(obj(S.live).games).map((g) => [g.id, g]));

  const pts = rawHist
    .filter((h) => (h.winner === "you" || h.winner === "opponent") && isNum(h.elo_after) && matchesScope({ model_label: h.model, checkpoint_sha256: h.checkpoint_sha256 }, S.scope))
    .map((h, idx) => {
      const g = gameById.get(h.id) || {};
      return { idx, n: h.n ?? idx + 1, elo: h.elo_after, delta: h.delta, winner: h.winner, model: h.model || g.model_label || "", opp: h.opp || h.opponent_archetype || g.opponent_archetype || "Unknown" };
    });

  // Also include live current Elo point if live game matches current scope and is newer than history
  const activeModel = obj(obj(S.live).active_model);
  const liveElo = obj(obj(obj(S.live).ratings).you).ladder2_elo;
  if (liveFresh() && isNum(liveElo) && matchesScope({ model_label: activeModel.model_label, checkpoint_sha256: activeModel.checkpoint_sha256 }, S.scope) && (!pts.length || pts[pts.length - 1].elo !== liveElo)) {
    pts.push({ idx: pts.length, n: pts.length + 1, elo: liveElo, delta: null, winner: "live", model: activeModel.model_label || "", opp: obj(S.live).opponent_archetype || "live match" });
  }

  if (!pts.length) {
    wrap.innerHTML = `<div class="empty-state" style="padding-top:76px">no rated games in this scope yet.</div>`;
    ro.textContent = "awaiting first rated Elo reading";
    return;
  }

  const W = Math.max(320, Math.round(wrap.clientWidth) || 900);
  const H = 220;
  const L = 52, R = 20, T = 16, B = 28;
  const pw = W - L - R, ph = H - T - B;

  const elos = pts.map((p) => p.elo);
  const minE = Math.floor((Math.min(...elos) - 25) / 25) * 25;
  const maxE = Math.ceil((Math.max(...elos, minE + 100) + 25) / 25) * 25;
  const xFn = (i) => L + (pts.length === 1 ? pw * 0.5 : (i / (pts.length - 1)) * pw);
  const yFn = (v) => T + (1 - (v - minE) / Math.max(1, maxE - minE)) * ph;

  const ticks = [];
  const step = Math.max(25, Math.ceil((maxE - minE) / 4 / 25) * 25);
  for (let v = minE; v <= maxE; v += step) ticks.push(v);

  let svg = `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" xmlns="${SVGNS}">`;
  for (const v of ticks) {
    const yy = yFn(v).toFixed(1);
    svg += `<line x1="${L}" y1="${yy}" x2="${W - R}" y2="${yy}" stroke="rgba(148,163,184,0.16)" stroke-dasharray="2 3"/>`;
    svg += `<text x="${L - 8}" y="${(yFn(v) + 4).toFixed(1)}" text-anchor="end" fill="#9fb2c9" font-size="11">${v}</text>`;
  }

  // Target band line if visible in Y range
  if (ARCEUS_TARGET[0] >= minE && ARCEUS_TARGET[0] <= maxE) {
    const yT = yFn(ARCEUS_TARGET[0]).toFixed(1);
    svg += `<line x1="${L}" y1="${yT}" x2="${W - R}" y2="${yT}" stroke="#38bdf8" stroke-dasharray="5 4" opacity="0.65"/>`;
  }

  // Path
  if (pts.length > 1) {
    const d = pts.map((p, i) => `${i === 0 ? "M" : "L"}${xFn(i).toFixed(1)},${yFn(p.elo).toFixed(1)}`).join(" ");
    svg += `<path d="${d}" fill="none" stroke="#38bdf8" stroke-width="2.2"/>`;
  }

  // Points (circle = Win/live, diamond = Loss)
  pts.forEach((p, i) => {
    const cx = xFn(i), cy = yFn(p.elo);
    const active = S.eloHoverIdx === i;
    if (p.winner === "opponent") {
      const sz = active ? 6 : 4;
      svg += `<polygon points="${cx.toFixed(1)},${(cy - sz).toFixed(1)} ${(cx + sz).toFixed(1)},${cy.toFixed(1)} ${cx.toFixed(1)},${(cy + sz).toFixed(1)} ${(cx - sz).toFixed(1)},${cy.toFixed(1)}" fill="#fb923c" stroke="#0b1017" stroke-width="1"/>`;
    } else {
      const r = active ? 5.5 : 3.8;
      const fill = p.winner === "live" ? "#a78bfa" : "#38bdf8";
      svg += `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${r}" fill="${fill}" stroke="#0b1017" stroke-width="1"/>`;
    }
  });

  svg += `<text x="${L}" y="${H - 8}" fill="#7c91ac" font-size="11">game 1</text>`;
  if (pts.length > 1) {
    svg += `<text x="${W - R}" y="${H - 8}" text-anchor="end" fill="#7c91ac" font-size="11">game ${pts.length}</text>`;
  }
  svg += `</svg>`;
  wrap.innerHTML = svg;

  const focus = pts[S.eloHoverIdx != null && S.eloHoverIdx < pts.length ? S.eloHoverIdx : pts.length - 1];
  const resTxt = focus.winner === "you" ? "Win" : focus.winner === "opponent" ? "Loss" : "Live";
  ro.textContent = `game #${focus.idx + 1} · Elo ${fmtInt(focus.elo)}${isNum(focus.delta) ? " (" + signed(focus.delta, 0) + ")" : ""} · ${resTxt} vs ${focus.opp}${focus.model ? " · " + shortModel(focus.model) : ""}`;
  meta.textContent = `${pts.length} rated point${pts.length === 1 ? "" : "s"} · peak ${fmtInt(Math.max(...elos))} · target 1,850 to 2,000`;

  wrap._pts = pts;
  wrap._xFn = xFn;
}

// ---------- RENDER: TRAINING COURT MATCH LOG ----------
function renderMatchLog() {
  const list = $("#match-list");
  const moreWrap = $("#log-more-wrap");
  const pill = $("#arch-filter-pill");

  if (S.archFilter) {
    pill.hidden = false;
    pill.textContent = `archetype: ${S.archFilter} ×`;
  } else {
    pill.hidden = true;
  }

  let games = scopedRankedGames();
  if (!S.showDirty) games = games.filter(isCleanGame);
  if (S.archFilter) games = games.filter((g) => (g.opponent_archetype || "Unknown") === S.archFilter);
  if (S.resFilter === "win") games = games.filter((g) => g.winner === "you");
  else if (S.resFilter === "loss") games = games.filter((g) => g.winner === "opponent");

  if (!games.length) {
    list.innerHTML = `<div class="empty-state">no games match the current filters.</div>`;
    moreWrap.hidden = true;
    return;
  }

  const shown = games.slice(0, S.logLimit);
  list.innerHTML = shown.map((g) => {
    const clean = isCleanGame(g);
    const q = obj(g.bridge_quality).status;
    let resCls = "dirty", resTxt = q === "degraded" ? "Degraded" : "Dirty";
    if (clean) {
      if (g.winner === "you") { resCls = "w"; resTxt = "● W"; }
      else if (g.winner === "opponent") { resCls = "l"; resTxt = "◆ L"; }
      else { resCls = "t"; resTxt = "■ T"; }
    }
    const arch = g.opponent_archetype || "Unknown";
    const sp = arr(g.opponent_sprites).slice(0, 2).map((slug) => spriteImg(slug, arch, "")).join("");
    const fp = obj(g.final_prizes);
    const prizeTxt = isNum(fp.you) && isNum(fp.opponent) ? `${6 - fp.you}-${6 - fp.opponent} prizes` : "—";
    const eloTxt = isNum(g.elo)
      ? `${fmtInt(g.elo)}${isNum(g.elo_delta) ? ` <span class="${g.elo_delta >= 0 ? "pos" : "neg"}">${signed(g.elo_delta, 0)}</span>` : ""}`
      : (isNum(g.elo_before) ? fmtInt(g.elo_before) : "—");
    const wentTxt = g.went ? `went ${g.went}` : "—";
    const turnsTxt = isNum(g.turns) ? `${g.turns}T` : "—";

    return `<div class="match-row${clean ? "" : " is-dirty"}">
      <div><span class="res-cell ${resCls}">${resTxt}</span></div>
      <div class="m-opp">
        <span class="sprite-pair">${sp || spriteImg(null, arch, "")}</span>
        <span class="m-opp-name" title="${esc(arch)}">${esc(arch)}</span>
      </div>
      <div class="m-meta hide-md">${esc(wentTxt)}</div>
      <div class="m-meta num hide-sm">${esc(prizeTxt)}</div>
      <div class="m-meta num hide-md">${esc(turnsTxt)}</div>
      <div class="m-elo num">${eloTxt}</div>
      <div class="m-model hide-md" title="${esc(g.model_label || "")}">${esc(shortModel(g.model_label))}</div>
      <div class="m-time hide-sm">${ago(parseUtc(g.started_at))}</div>
    </div>`;
  }).join("");

  moreWrap.hidden = games.length <= S.logLimit;
  $("#log-more-btn").textContent = `show more (${games.length - S.logLimit} remaining)`;
}

function renderAll() {
  renderHeader();
  renderBoard();
  renderSummary();
  renderMatchups();
  renderEloChart();
  renderMatchLog();
}

// ---------- EXPORT SPREAD (png · csv · markdown) ----------
const EXPORT_SCOPE_SLUG = { d7: "ditto-7-0", d6: "ditto-6-0" };
const PNG_W = 1200;
const PNG_PAD = 40;
const PNG_ROW_H = 48;
const PNG_MAX_ROWS = 48;
const PNG_MAX_AREA = 16e6; // stay under Safari's ~16.7M px canvas cap
const PNG_FONT_DISPLAY = '"Space Grotesk", system-ui, -apple-system, sans-serif';
const PNG_FONT_BODY = 'Inter, system-ui, -apple-system, sans-serif';
const PC = {
  bg: "#0b1017",
  surface: "#121923",
  surface2: "#172130",
  border: "#253347",
  borderSoft: "rgba(148, 163, 184, 0.16)",
  ink: "#f1f5f9",
  muted: "#9fb2c9",
  dim: "#7c91ac",
  win: "#38bdf8",
  winBg: "rgba(56, 189, 248, 0.14)",
  winEdge: "rgba(56, 189, 248, 0.55)",
  loss: "#fb923c",
  tie: "#a78bfa",
};

const pad2 = (n) => String(n).padStart(2, "0");
const localDateStamp = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
const utcStamp = (ts) => {
  const d = new Date(ts);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())} UTC`;
};
const recTxt = (w, l, t) => `${w}-${l}${t ? "-" + t : ""}`;
const sideTxt = (w, l) => (w + l ? `${w}-${l}` : "—");
const ciTxt = (ci) => (ci ? `${(ci[0] * 100).toFixed(1)}–${(ci[1] * 100).toFixed(1)}%` : "—");
const wrKind = (wr) => (wr > 0.501 ? "win" : wr < 0.499 ? "loss" : "even");

function sortLabel() {
  if (S.sortKey === "archetype") return `archetype ${S.sortDir > 0 ? "a→z" : "z→a"}`;
  return `${S.sortKey === "wr" ? "win rate" : "games"} ${S.sortDir < 0 ? "high→low" : "low→high"}`;
}

function eloGapTxt(gap) {
  if (!isNum(gap)) return "unrated";
  return gap > 0 ? `${fmtInt(gap)} Elo to 1,850 target` : "inside 1,850-2,000 target";
}

function buildExportData() {
  const now = new Date();
  const feedTs = liveTimestamp();
  const sum = computeSummary();
  return {
    rows: computeMatchupRows(),
    sum,
    scopeName: sum.scopeName,
    scopeSlug: S.scope === "latest" ? latestModelInfo().slug : (EXPORT_SCOPE_SLUG[S.scope] || S.scope),
    date: localDateStamp(now),
    generatedUtc: utcStamp(now.getTime()),
    feedUtc: isNum(feedTs) ? utcStamp(feedTs) : null,
    sortLabel: sortLabel(),
  };
}

// RFC 4180: quote fields containing comma, quote, CR/LF (or edge whitespace); double inner quotes; CRLF records.
function csvField(v) {
  const s = v == null ? "" : String(v);
  return /[",\r\n]|^\s|\s$/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function buildSpreadCsv(data) {
  const { sum } = data;
  const header = ["opponent_archetype", "games", "wins", "losses", "ties", "win_rate_pct", "wilson95_lo_pct", "wilson95_hi_pct", "going1st_w", "going1st_l", "going2nd_w", "going2nd_l", "avg_turns"];
  const width = header.length;
  const fix = (v, d) => (isNum(v) ? v.toFixed(d) : "");
  // pad every record to the same field count so the file stays rectangular
  const rec = (fields) => {
    const f = fields.slice();
    while (f.length < width) f.push("");
    return f.map(csvField).join(",");
  };
  const lines = [
    rec(["ditto court matchup spread", "measurement · clean ranked games"]),
    rec(["scope", data.scopeName]),
    rec(["generated_utc", data.generatedUtc]),
    rec(["feed_updated_utc", data.feedUtc || ""]),
    rec(["sort", data.sortLabel]),
    rec(["clean_games", sum.n]),
    rec(["dirty_excluded", sum.dirtyN]),
    rec(["wins", sum.w]),
    rec(["losses", sum.l]),
    rec(["ties", sum.t]),
    rec(["win_rate_pct", fix(sum.wr != null ? sum.wr * 100 : null, 1)]),
    rec(["wilson95_lo_pct", fix(sum.ci ? sum.ci[0] * 100 : null, 1)]),
    rec(["wilson95_hi_pct", fix(sum.ci ? sum.ci[1] * 100 : null, 1)]),
    rec(["arceus_elo_latest", fix(sum.curElo, 0)]),
    rec(["arceus_elo_delta_in_scope", fix(sum.deltaElo, 0)]),
    rec(["going1st_w", sum.f1W]),
    rec(["going1st_l", sum.f1L]),
    rec(["going2nd_w", sum.f2W]),
    rec(["going2nd_l", sum.f2L]),
    rec([]),
    rec(header),
  ];
  for (const r of data.rows) {
    const ci = wilsonCI(r.w, r.games);
    lines.push(rec([
      r.archetype, r.games, r.w, r.l, r.t,
      fix(r.wr * 100, 1), fix(ci ? ci[0] * 100 : null, 1), fix(ci ? ci[1] * 100 : null, 1),
      r.f1W, r.f1L, r.f2W, r.f2L, fix(r.avgTurns, 1),
    ]));
  }
  return lines.join("\r\n") + "\r\n";
}

function mdCell(s) {
  return String(s == null ? "" : s).replace(/\r\n|\r|\n/g, " ").replace(/([\\`*_~|<>[\]])/g, "\\$1");
}

function buildSpreadMarkdown(data) {
  const { sum } = data;
  const head = ["opponent archetype", "record", "win rate", "95% ci", "going 1st", "going 2nd", "avg turns"];
  const align = ["l", "r", "r", "r", "r", "r", "r"];
  const body = data.rows.map((r) => [
    mdCell(r.archetype),
    `${recTxt(r.w, r.l, r.t)} (${r.games})`,
    pct(r.wr, 1),
    ciTxt(wilsonCI(r.w, r.games)),
    sideTxt(r.f1W, r.f1L),
    sideTxt(r.f2W, r.f2L),
    r.avgTurns != null ? r.avgTurns.toFixed(1) : "—",
  ]);
  // pad columns so the raw text stays legible where tables don't render (e.g. Discord)
  const widths = head.map((h, i) => Math.max(h.length, 4, ...body.map((row) => row[i].length)));
  const cell = (s, i) => (align[i] === "r" ? s.padStart(widths[i]) : s.padEnd(widths[i]));
  const line = (cells) => `| ${cells.map(cell).join(" | ")} |`;
  const sep = `| ${widths.map((w, i) => (align[i] === "r" ? "-".repeat(w - 1) + ":" : ":" + "-".repeat(w - 1))).join(" | ")} |`;
  const side = (w, l, n) => `${w}-${l}${n ? " (" + pct(w / n, 0) + ")" : ""}`;
  const out = [
    `### ditto court · matchup spread`,
    `**${mdCell(data.scopeName)}** · ${data.date} · measurement · clean ranked games`,
    "",
    `record **${sum.w}-${sum.l}-${sum.t}** (W-L-T) · win rate **${pct(sum.wr, 1)}** · 95% Wilson ${sum.ci ? `[${(sum.ci[0] * 100).toFixed(1)}%, ${(sum.ci[1] * 100).toFixed(1)}%]` : "—"} · Arceus Elo **${fmtInt(sum.curElo)}**${isNum(sum.deltaElo) ? ` (${signed(sum.deltaElo, 0)})` : ""} · going 1st ${side(sum.f1W, sum.f1L, sum.f1N)} · going 2nd ${side(sum.f2W, sum.f2L, sum.f2N)}`,
    "",
    line(head),
    sep,
    ...body.map(line),
    "",
    `_sorted by ${data.sortLabel} · n = ${sum.n} clean games${sum.dirtyN ? ` · ${sum.dirtyN} dirty excluded` : ""} · generated ${data.generatedUtc}_`,
  ];
  return out.join("\n") + "\n";
}

async function copyText(text) {
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (_) { /* fall through to execCommand */ }
  }
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.setAttribute("readonly", "");
  ta.style.cssText = "position:fixed;top:-1000px;left:0;opacity:0;";
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try { ok = document.execCommand("copy"); } catch (_) { ok = false; }
  ta.remove();
  return ok;
}

// ---- png: sprites must be CORS-clean or they are skipped (text pill), so toBlob never throws on taint ----
const exportSpriteCache = new Map();

function imageIsCanvasSafe(img) {
  try {
    const c = document.createElement("canvas");
    c.width = 1;
    c.height = 1;
    const x = c.getContext("2d");
    x.drawImage(img, 0, 0, 1, 1);
    x.getImageData(0, 0, 1, 1); // throws SecurityError if this image would taint
    return true;
  } catch (_) {
    return false;
  }
}

function loadExportSprite(slug, timeoutMs = 4500) {
  if (exportSpriteCache.has(slug)) return Promise.resolve(exportSpriteCache.get(slug));
  if (typeof location !== "undefined" && location.protocol === "file:") return Promise.resolve(null);
  return new Promise((resolve) => {
    const img = new Image();
    let done = false;
    const finish = (loaded) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      img.onload = img.onerror = null;
      const ok = loaded && img.naturalWidth > 0 && imageIsCanvasSafe(img);
      exportSpriteCache.set(slug, ok ? img : null);
      resolve(ok ? img : null);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    img.crossOrigin = "anonymous";
    img.onload = () => finish(true);
    img.onerror = () => finish(false);
    // same-origin Vercel proxy adds CORS + CDN caching so canvas.toBlob never taints
    img.src = `${EXPORT_SPRITE_PROXY}${encodeURIComponent(slug)}`;
  });
}

async function loadExportSprites(slugs) {
  const out = new Map();
  const pending = [];
  for (const s of slugs) {
    if (exportSpriteCache.has(s)) {
      const cached = exportSpriteCache.get(s);
      if (cached) out.set(s, cached);
    } else {
      pending.push(s);
    }
  }
  if (!pending.length) return out;
  const loaded = await Promise.all(pending.map(async (s) => [s, await loadExportSprite(s)]));
  for (const [s, img] of loaded) if (img) out.set(s, img);
  return out;
}

async function ensureExportFonts() {
  if (!document.fonts || typeof document.fonts.load !== "function") return;
  const specs = ['700 32px "Space Grotesk"', '600 18px "Space Grotesk"', "400 13px Inter", "500 14px Inter", "600 15px Inter", "700 13px Inter"];
  await Promise.race([
    Promise.all(specs.map((f) => document.fonts.load(f).catch(() => null))),
    new Promise((r) => setTimeout(r, 2500)),
  ]);
}

function pngFont(ctx, weight, size, family = PNG_FONT_BODY) {
  ctx.font = `${weight} ${size}px ${family}`;
}

function fitText(ctx, text, maxW) {
  const s0 = String(text);
  if (ctx.measureText(s0).width <= maxW) return s0;
  let s = s0;
  while (s.length > 1 && ctx.measureText(s + "…").width > maxW) s = s.slice(0, -1);
  return s.trimEnd() + "…";
}

function roundRectPath(ctx, x, y, w, h, r) {
  const rr = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

// circle = win / Ditto-favored, diamond = loss / opponent-favored, square = tie / even
function drawMarker(ctx, kind, cx, cy, s, color) {
  ctx.fillStyle = color;
  ctx.beginPath();
  if (kind === "win") ctx.arc(cx, cy, s, 0, Math.PI * 2);
  else if (kind === "loss") {
    const d = s * 1.25;
    ctx.moveTo(cx, cy - d);
    ctx.lineTo(cx + d, cy);
    ctx.lineTo(cx, cy + d);
    ctx.lineTo(cx - d, cy);
    ctx.closePath();
  } else ctx.rect(cx - s * 0.9, cy - s * 0.9, s * 1.8, s * 1.8);
  ctx.fill();
}

// W | T | L segments, left → right, with background-colored gaps as a position cue
function drawSplitBar(ctx, x, y, w, h, nw, nt, nl) {
  const n = nw + nt + nl;
  ctx.save();
  roundRectPath(ctx, x, y, w, h, h / 2);
  ctx.clip();
  ctx.fillStyle = PC.loss;
  ctx.fillRect(x, y, w, h);
  if (n) {
    const ww = (nw / n) * w;
    const tw = (nt / n) * w;
    ctx.fillStyle = PC.win;
    ctx.fillRect(x, y, ww, h);
    ctx.fillStyle = PC.tie;
    ctx.fillRect(x + ww, y, tw, h);
    ctx.fillStyle = PC.surface;
    if (nw && nt + nl) ctx.fillRect(x + ww - 1, y, 2, h);
    if (nt && nl) ctx.fillRect(x + ww + tw - 1, y, 2, h);
  }
  ctx.restore();
}

function drawSpreadCanvas(data, rows, sprites, hiddenN) {
  const { sum } = data;
  const X0 = PNG_PAD;
  const X1 = PNG_W - PNG_PAD;
  const kpiY = 124;
  const kpiH = 92;
  const tableY = kpiY + kpiH + 20;
  const theadH = 42;
  const tableH = theadH + rows.length * PNG_ROW_H;
  const footY = tableY + tableH + 28;
  const H = footY + 26 + (hiddenN ? 22 : 0) + 36;

  const scale = Math.max(1, Math.min(2, Math.sqrt(PNG_MAX_AREA / (PNG_W * H))));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(PNG_W * scale);
  canvas.height = Math.round(H * scale);
  const ctx = canvas.getContext("2d");
  ctx.scale(scale, scale);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";

  ctx.fillStyle = PC.bg;
  ctx.fillRect(0, 0, PNG_W, H);

  // header
  ctx.textBaseline = "alphabetic";
  ctx.textAlign = "left";
  pngFont(ctx, 700, 32, PNG_FONT_DISPLAY);
  ctx.fillStyle = PC.ink;
  ctx.fillText("ditto court", X0, 72);
  const wm = ctx.measureText("ditto court").width;
  pngFont(ctx, 600, 18, PNG_FONT_DISPLAY);
  ctx.fillStyle = PC.muted;
  ctx.fillText("matchup spread", X0 + wm + 14, 72);
  pngFont(ctx, 700, 18, PNG_FONT_DISPLAY);
  ctx.fillStyle = PC.ink;
  ctx.textAlign = "right";
  ctx.fillText(data.date, X1, 72);

  ctx.textBaseline = "middle";
  ctx.textAlign = "left";
  pngFont(ctx, 600, 13);
  const chipW = ctx.measureText(data.scopeName).width + 20;
  roundRectPath(ctx, X0, 86, chipW, 24, 6);
  ctx.fillStyle = PC.winBg;
  ctx.fill();
  ctx.strokeStyle = PC.winEdge;
  ctx.lineWidth = 1;
  ctx.stroke();
  ctx.fillStyle = PC.win;
  ctx.fillText(data.scopeName, X0 + 10, 98);
  pngFont(ctx, 400, 13);
  ctx.fillStyle = PC.muted;
  ctx.fillText(`sorted by ${data.sortLabel} · measurement · clean ranked games`, X0 + chipW + 12, 98);
  pngFont(ctx, 400, 12);
  ctx.fillStyle = PC.dim;
  ctx.textAlign = "right";
  ctx.fillText(data.feedUtc ? `feed updated ${data.feedUtc}` : "feed time unknown", X1, 98);

  // kpi strip
  roundRectPath(ctx, X0, kpiY, X1 - X0, kpiH, 10);
  ctx.fillStyle = PC.surface;
  ctx.fill();
  ctx.strokeStyle = PC.border;
  ctx.stroke();
  const cellW = (X1 - X0) / 4;
  ctx.fillStyle = PC.border;
  for (let i = 1; i < 4; i++) ctx.fillRect(Math.round(X0 + i * cellW), kpiY + 1, 1, kpiH - 2);
  const accCol = (v, cut) => (isNum(v) && v < cut ? PC.loss : PC.win);
  const cells = [
    { k: "clean record (W-L-T)", v: `${sum.w}-${sum.l}-${sum.t}`, acc: sum.wr != null ? pct(sum.wr, 1) : null, col: accCol(sum.wr, 0.5),
      sub: sum.ci ? `95% Wilson [${(sum.ci[0] * 100).toFixed(1)}%, ${(sum.ci[1] * 100).toFixed(1)}%]` : "awaiting first clean result" },
    { k: "latest Arceus Elo", v: fmtInt(sum.curElo), acc: isNum(sum.deltaElo) ? signed(sum.deltaElo, 0) : null, col: accCol(sum.deltaElo, 0), sub: eloGapTxt(sum.gap) },
    { k: "going 1st", v: `${sum.f1W}-${sum.f1L}`, acc: sum.f1N ? pct(sum.f1W / sum.f1N, 0) : null, col: accCol(sum.f1N ? sum.f1W / sum.f1N : null, 0.5),
      sub: sum.f1N ? `${sum.f1N} decided game${sum.f1N === 1 ? "" : "s"}` : "no games going 1st" },
    { k: "going 2nd", v: `${sum.f2W}-${sum.f2L}`, acc: sum.f2N ? pct(sum.f2W / sum.f2N, 0) : null, col: accCol(sum.f2N ? sum.f2W / sum.f2N : null, 0.5),
      sub: sum.f2N ? `${sum.f2N} decided game${sum.f2N === 1 ? "" : "s"}` : "no games going 2nd" },
  ];
  ctx.textAlign = "left";
  ctx.textBaseline = "alphabetic";
  cells.forEach((c, i) => {
    const x = X0 + i * cellW + 18;
    const maxW = cellW - 36;
    pngFont(ctx, 400, 13);
    ctx.fillStyle = PC.muted;
    ctx.fillText(fitText(ctx, c.k, maxW), x, kpiY + 28);
    pngFont(ctx, 700, 26, PNG_FONT_DISPLAY);
    ctx.fillStyle = PC.ink;
    ctx.fillText(c.v, x, kpiY + 60);
    if (c.acc) {
      const vw = ctx.measureText(c.v).width;
      pngFont(ctx, 700, 17, PNG_FONT_DISPLAY);
      ctx.fillStyle = c.col;
      ctx.fillText(c.acc, x + vw + 8, kpiY + 60);
    }
    pngFont(ctx, 400, 13);
    ctx.fillStyle = PC.muted;
    ctx.fillText(fitText(ctx, c.sub, maxW), x, kpiY + 80);
  });

  // table
  roundRectPath(ctx, X0, tableY, X1 - X0, tableH, 10);
  ctx.fillStyle = PC.surface;
  ctx.fill();
  ctx.strokeStyle = PC.border;
  ctx.stroke();
  const COL = { sprite: X0 + 18, name: X0 + 82, record: 590, wr: 700, barL: 732, barR: 900, f1: 990, f2: 1070, turns: X1 - 18 };
  const arrow = S.sortDir < 0 ? " ↓" : " ↑";
  const heads = [
    { t: "opponent archetype", x: COL.sprite, a: "left", key: "archetype" },
    { t: "record", x: COL.record, a: "right", key: "games" },
    { t: "win rate", x: COL.wr, a: "right", key: "wr" },
    { t: "w / l split", x: COL.barL, a: "left" },
    { t: "going 1st", x: COL.f1, a: "right" },
    { t: "going 2nd", x: COL.f2, a: "right" },
    { t: "avg turns", x: COL.turns, a: "right" },
  ];
  ctx.textBaseline = "middle";
  pngFont(ctx, 600, 13);
  for (const h of heads) {
    const sorted = h.key && h.key === S.sortKey;
    ctx.fillStyle = sorted ? PC.win : PC.muted;
    ctx.textAlign = h.a;
    ctx.fillText(h.t + (sorted ? arrow : ""), h.x, tableY + theadH / 2);
  }
  ctx.fillStyle = PC.border;
  ctx.fillRect(X0 + 1, tableY + theadH, X1 - X0 - 2, 1);

  rows.forEach((r, i) => {
    const y = tableY + theadH + i * PNG_ROW_H;
    const mid = y + PNG_ROW_H / 2;
    if (i > 0) {
      ctx.fillStyle = PC.borderSoft;
      ctx.fillRect(X0 + 1, y, X1 - X0 - 2, 1);
    }

    // sprites, or a text pill when none are CORS-clean
    const imgs = r.sprites.slice(0, 2).map((s) => sprites.get(String(s).toLowerCase())).filter(Boolean);
    if (imgs.length) {
      imgs.forEach((img, j) => {
        const box = 24;
        const k = Math.min(box / img.naturalWidth, box / img.naturalHeight);
        const dw = img.naturalWidth * k;
        const dh = img.naturalHeight * k;
        ctx.drawImage(img, COL.sprite + j * 26 + (box - dw) / 2, mid - dh / 2, dw, dh);
      });
    } else {
      roundRectPath(ctx, COL.sprite, mid - 12, 50, 24, 12);
      ctx.fillStyle = PC.surface2;
      ctx.fill();
      ctx.strokeStyle = PC.border;
      ctx.stroke();
      pngFont(ctx, 700, 11, PNG_FONT_DISPLAY);
      ctx.fillStyle = PC.muted;
      ctx.textAlign = "center";
      ctx.fillText(initials(r.archetype).toUpperCase(), COL.sprite + 25, mid + 0.5);
    }

    pngFont(ctx, 600, 15);
    ctx.fillStyle = PC.ink;
    ctx.textAlign = "left";
    ctx.fillText(fitText(ctx, r.archetype, COL.record - 112 - COL.name), COL.name, mid);

    ctx.textAlign = "right";
    pngFont(ctx, 400, 14);
    const gTxt = ` (${r.games})`;
    ctx.fillStyle = PC.dim;
    ctx.fillText(gTxt, COL.record, mid);
    const gW = ctx.measureText(gTxt).width;
    pngFont(ctx, 500, 15);
    ctx.fillStyle = PC.ink;
    ctx.fillText(recTxt(r.w, r.l, r.t), COL.record - gW, mid);

    const kind = wrKind(r.wr);
    const wrCol = kind === "win" ? PC.win : kind === "loss" ? PC.loss : PC.ink;
    const wrS = pct(r.wr, 1);
    pngFont(ctx, 600, 15);
    ctx.fillStyle = wrCol;
    ctx.fillText(wrS, COL.wr, mid - 7);
    drawMarker(ctx, kind, COL.wr - ctx.measureText(wrS).width - 10, mid - 7, 4, kind === "even" ? PC.muted : wrCol);
    pngFont(ctx, 400, 11);
    ctx.fillStyle = PC.dim;
    ctx.fillText(ciTxt(wilsonCI(r.w, r.games)), COL.wr, mid + 11);

    drawSplitBar(ctx, COL.barL, mid - 5, COL.barR - COL.barL, 10, r.w, r.t, r.l);

    pngFont(ctx, 500, 14);
    ctx.fillStyle = PC.muted;
    ctx.textAlign = "right";
    ctx.fillText(sideTxt(r.f1W, r.f1L), COL.f1, mid);
    ctx.fillText(sideTxt(r.f2W, r.f2L), COL.f2, mid);
    ctx.fillText(r.avgTurns != null ? r.avgTurns.toFixed(1) : "—", COL.turns, mid);
  });

  // footer legend
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  pngFont(ctx, 400, 12.5);
  let lx = X0;
  const legend = (kind, color, txt) => {
    drawMarker(ctx, kind, lx + 5, footY, 4.5, color);
    ctx.fillStyle = PC.muted;
    ctx.fillText(txt, lx + 16, footY);
    lx += 16 + ctx.measureText(txt).width + 22;
  };
  legend("win", PC.win, "W · win / Ditto-favored (cerulean)");
  legend("loss", PC.loss, "L · loss / opponent-favored (amber-orange)");
  legend("tie", PC.tie, "T · tie (violet)");
  drawSplitBar(ctx, lx, footY - 4, 46, 8, 3, 1, 2);
  ctx.fillStyle = PC.muted;
  ctx.fillText("split bar reads W | T | L, left → right", lx + 56, footY);

  pngFont(ctx, 400, 12);
  ctx.fillStyle = PC.dim;
  ctx.fillText(
    `measurement · ${sum.n} clean ranked game${sum.n === 1 ? "" : "s"}${sum.dirtyN ? ` · ${sum.dirtyN} dirty excluded` : ""} · small figure under win rate = 95% Wilson interval · generated ${data.generatedUtc}`,
    X0, footY + 26,
  );
  pngFont(ctx, 600, 13, PNG_FONT_DISPLAY);
  ctx.textAlign = "right";
  ctx.fillText("ditto court", X1, footY + 26);
  if (hiddenN) {
    pngFont(ctx, 400, 12);
    ctx.textAlign = "left";
    ctx.fillStyle = PC.muted;
    ctx.fillText(`+${hiddenN} more archetype${hiddenN === 1 ? "" : "s"} not shown · copy csv for the full spread`, X0, footY + 48);
  }
  return canvas;
}

function canvasToBlob(canvas) {
  return new Promise((resolve, reject) => {
    try {
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("canvas produced no image"))), "image/png");
    } catch (err) {
      reject(err); // SecurityError on a tainted canvas lands here
    }
  });
}

function triggerDownload(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.rel = "noopener";
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

async function exportSpreadPng(data) {
  await ensureExportFonts();
  const shown = data.rows.slice(0, PNG_MAX_ROWS);
  const hiddenN = data.rows.length - shown.length;
  const slugs = [...new Set(shown.flatMap((r) => r.sprites.slice(0, 2)).filter(Boolean).map((s) => String(s).toLowerCase()))];
  const sprites = await loadExportSprites(slugs);
  let blob;
  try {
    blob = await canvasToBlob(drawSpreadCanvas(data, shown, sprites, hiddenN));
  } catch (err) {
    // belt and braces: if anything still tainted the canvas, redraw with text pills only
    if (!sprites.size) throw err;
    blob = await canvasToBlob(drawSpreadCanvas(data, shown, new Map(), hiddenN));
  }
  const name = `ditto-court-spread-${data.scopeSlug}-${data.date}.png`;
  triggerDownload(blob, name);
  return name;
}

// ---- popover menu ----
const exportUi = {
  btn: $("#export-btn"),
  menu: $("#export-menu"),
  wrap: $("#export-wrap"),
  status: $("#export-status"),
  busy: false,
  statusTimer: null,
};

const exportItems = () => Array.from(exportUi.menu.querySelectorAll('[role="menuitem"]'));

function setExportStatus(text, kind = "ok", holdMs = 2200) {
  clearTimeout(exportUi.statusTimer);
  exportUi.status.textContent = text;
  exportUi.status.className = "export-status" + (kind === "err" ? " is-err" : kind === "pending" ? " is-pending" : "");
  if (holdMs) exportUi.statusTimer = setTimeout(() => { exportUi.status.textContent = ""; }, holdMs);
}

function openExportMenu(focusIdx = 0) {
  if (exportUi.btn.disabled) return;
  exportUi.menu.hidden = false;
  exportUi.btn.setAttribute("aria-expanded", "true");
  const items = exportItems();
  const idx = focusIdx < 0 ? items.length - 1 : Math.min(focusIdx, items.length - 1);
  items[idx]?.focus();
}

function closeExportMenu(returnFocus) {
  if (exportUi.menu.hidden) return;
  exportUi.menu.hidden = true;
  exportUi.btn.setAttribute("aria-expanded", "false");
  if (returnFocus && !exportUi.btn.disabled) exportUi.btn.focus();
}

function syncExportAvailability(n) {
  const empty = !n;
  exportUi.btn.disabled = empty;
  exportUi.btn.title = empty ? "no clean games in this scope to export" : "export the current matchup spread";
  if (empty) closeExportMenu(false);
}

async function runExport(kind) {
  if (exportUi.busy) return;
  const data = buildExportData();
  if (!data.rows.length) {
    closeExportMenu(false);
    setExportStatus("× nothing to export in this scope", "err");
    return;
  }
  exportUi.busy = true;
  exportUi.btn.setAttribute("aria-busy", "true");
  try {
    if (kind === "png") {
      closeExportMenu(true);
      setExportStatus("rendering png…", "pending", 0);
      await exportSpreadPng(data);
      setExportStatus("✓ png downloaded", "ok");
    } else {
      const ok = await copyText(kind === "csv" ? buildSpreadCsv(data) : buildSpreadMarkdown(data));
      closeExportMenu(true);
      setExportStatus(ok ? `✓ ${kind === "csv" ? "csv" : "markdown"} copied!` : "× clipboard blocked by browser", ok ? "ok" : "err");
    }
  } catch (err) {
    console.error("ditto court export failed:", err);
    closeExportMenu(true);
    setExportStatus("× export failed", "err", 3200);
  } finally {
    exportUi.busy = false;
    exportUi.btn.removeAttribute("aria-busy");
  }
}

exportUi.btn.addEventListener("click", () => {
  if (exportUi.menu.hidden) openExportMenu(0);
  else closeExportMenu(true);
});

exportUi.btn.addEventListener("keydown", (e) => {
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    openExportMenu(e.key === "ArrowUp" ? -1 : 0);
  }
});

exportUi.menu.addEventListener("click", (e) => {
  const item = e.target.closest("[data-export]");
  if (item) runExport(item.dataset.export);
});

exportUi.menu.addEventListener("keydown", (e) => {
  const items = exportItems();
  const cur = items.indexOf(document.activeElement);
  if (e.key === "ArrowDown") { e.preventDefault(); items[(cur + 1) % items.length].focus(); }
  else if (e.key === "ArrowUp") { e.preventDefault(); items[(cur - 1 + items.length) % items.length].focus(); }
  else if (e.key === "Home") { e.preventDefault(); items[0].focus(); }
  else if (e.key === "End") { e.preventDefault(); items[items.length - 1].focus(); }
  else if (e.key === "Escape") { e.preventDefault(); closeExportMenu(true); }
  else if (e.key === "Tab") closeExportMenu(false);
});

document.addEventListener("pointerdown", (e) => {
  if (!exportUi.menu.hidden && !exportUi.wrap.contains(e.target)) closeExportMenu(false);
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !exportUi.menu.hidden) closeExportMenu(true);
});

// ---------- DATA POLLING ----------
async function fetchLive() {
  try {
    const res = await fetch(`${GIST_LIVE_URL}?t=${Date.now()}`, { cache: "no-store" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    S.live = data;
    S.err = null;
    syncScopeButton();
    // Default to the most recent iteration whenever active or present in ranked history; else All Ditto 7.0
    if (!S.scopeAutoPicked) {
      S.scopeAutoPicked = true;
      const info = latestModelInfo(data);
      if (!info.label && !info.sha8) setScope("d7", false);
    }
  } catch (err) {
    S.err = String(err.message || err);
  }
  renderAll();
}

function setScope(scope, rerender = true) {
  if (scope !== "latest" && scope !== "d7" && scope !== "d6") scope = "d7";
  S.scope = scope;
  S.archFilter = null;
  S.logLimit = 30;
  S.eloHoverIdx = null;
  document.querySelectorAll("#scope-seg button").forEach((b) => {
    b.setAttribute("aria-checked", String(b.dataset.scope === scope));
  });
  if (rerender) renderAll();
}

// ---------- EVENTS ----------
$("#scope-seg").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-scope]");
  if (!b) return;
  setScope(b.dataset.scope);
});

$("#res-seg").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-res]");
  if (!b) return;
  S.resFilter = b.dataset.res;
  S.logLimit = 30;
  document.querySelectorAll("#res-seg button").forEach((x) => {
    x.setAttribute("aria-checked", String(x.dataset.res === S.resFilter));
  });
  renderMatchLog();
});

$("#show-dirty").addEventListener("change", (e) => {
  S.showDirty = !!e.target.checked;
  renderMatchLog();
});

$("#arch-filter-pill").addEventListener("click", () => {
  S.archFilter = null;
  renderMatchups();
  renderMatchLog();
});

$("#matchup-table thead").addEventListener("click", (e) => {
  const th = e.target.closest("th.sortable");
  if (!th) return;
  const k = th.dataset.sort;
  if (S.sortKey === k) S.sortDir *= -1;
  else { S.sortKey = k; S.sortDir = k === "archetype" ? 1 : -1; }
  renderMatchups();
});

$("#matchup-body").addEventListener("click", (e) => {
  const tr = e.target.closest("tr[data-arch]");
  if (!tr) return;
  const arch = tr.dataset.arch;
  S.archFilter = S.archFilter === arch ? null : arch;
  S.logLimit = 30;
  renderMatchups();
  renderMatchLog();
});

$("#log-more-btn").addEventListener("click", () => {
  S.logLimit += 40;
  renderMatchLog();
});

$("#elo-chart").addEventListener("mousemove", (e) => {
  const wrap = $("#elo-chart");
  if (!wrap._pts || !wrap._pts.length) return;
  const rect = wrap.getBoundingClientRect();
  const mx = e.clientX - rect.left;
  let best = 0, bestD = Infinity;
  wrap._pts.forEach((_, i) => {
    const d = Math.abs(wrap._xFn(i) - mx);
    if (d < bestD) { bestD = d; best = i; }
  });
  if (S.eloHoverIdx !== best) {
    S.eloHoverIdx = best;
    renderEloChart();
  }
});

$("#elo-chart").addEventListener("keydown", (e) => {
  const wrap = $("#elo-chart");
  if (!wrap._pts || !wrap._pts.length) return;
  const cur = S.eloHoverIdx == null ? wrap._pts.length - 1 : S.eloHoverIdx;
  if (e.key === "ArrowLeft") { S.eloHoverIdx = Math.max(0, cur - 1); renderEloChart(); e.preventDefault(); }
  else if (e.key === "ArrowRight") { S.eloHoverIdx = Math.min(wrap._pts.length - 1, cur + 1); renderEloChart(); e.preventDefault(); }
});

window.addEventListener("resize", () => {
  if (S.live) renderEloChart();
});

// Boot
fetchLive();
setInterval(fetchLive, POLL_MS);
