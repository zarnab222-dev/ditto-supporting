(() => {
  'use strict';

  // `?feed=/path.json` swaps in a same-origin snapshot (local preview of an unpublished payload); anything else is ignored
  const FEED_OVERRIDE = (() => { try { const f = new URLSearchParams(location.search).get('feed') || ''; return /^\/[\w./-]+\.json$/.test(f) && f.indexOf('..') < 0 ? f : ''; } catch (e) { return ''; } })();
  const FEED = FEED_OVERRIDE || 'https://gist.githubusercontent.com/zarnab222-dev/5ed601b0816b7f3a5fa5ff536b476f75/raw/ditto6.json';
  const REPO = 'https://github.com/zarnab222-dev/ditto/issues/';
  const REFRESH_MS = 30000;
  const STALE_MS = 5 * 60 * 1000;
  const FETCH_TIMEOUT_MS = 15000;
  const meta = (n) => (document.querySelector(`meta[name="${n}"]`) || {}).content || '';
  const BUILD = { hash: meta('build-hash'), utc: meta('build-utc') };

  /* ---------- archive: verified lab-notebook receipts only (issues #36–#41) ---------- */
  const ARCHIVE = [
    {
      key: 'stage 2d', issue: 41, verdict: 'promoted', when: 'pfsp-fixed new-seed replication',
      recipe: 'seed 20261205 · 2D_drain_4x vs 2D_drain · eval 512c / 1,024g',
      elo: 69.4, ci: [52.7, 86.6], vs: '2D_drain_4x_u775 vs 2D_drain_u1000', wr: '59.86% [57.52, 62.21] · 613/1,024',
      brier: '0.1389', brierSub: 'A states · vs 0.1626', cu: '0',
      details: [
        ['vs M50_u700', '+47.8 [+27.2, +70.2]'],
        ['2D_drain vs M50_u700', '−1.4 [−24.5, +21.7]'],
        ['shared-state brier · A states', '0.1389 vs 0.1626'],
        ['shared-state brier · B states', '0.1518 vs 0.1689'],
        ['eval', 'fresh seed 202612052 · 512c / 1,024g · 0 censored · 0 aborts · Astra-verified'],
      ],
    },
    {
      key: 'stage 2c', issue: 40, verdict: 'promoted', when: 'overnight 4-arm ablation',
      recipe: '+9.83M dec per arm · winner 131k / 1ep / accum=4 / --cohort-drain',
      elo: 56.1, ci: [32.7, 80.1], vs: '2C_drain_4x_u775 vs M50_u700', wr: '58.01%',
      brier: '0.1574', cu: '4.94', cuSub: 'winner 0',
      details: [
        ['vs 2C_lowLR', '+43.7'],
        ['vs 2C_drain', '+27.9'],
        ['vs S25_u700', '+24.5'],
        ['sweep', 'won all 5 comparators'],
        ['eval', 'fresh seed 202612042 · 256c / 512g · 0 censored'],
      ],
    },
    {
      key: 'stage 2b', issue: 39, verdict: 'negative', when: 'high-lr restart',
      recipe: 'lr 5e-5 → 1.5e-5 · 32k / 2ep · early-stopped u1436',
      elo: -21.7, ci: [-45.0, 1.4], vs: 'u1400', wr: '',
      brier: '', cu: '11.07',
      details: [
        ['u1400 on fresh seed 202612042', '−25.8 [−50.6, −1.4]'],
      ],
    },
    {
      key: 'phase 2', issue: 38, verdict: 'promoted', when: '2×2 factorial',
      recipe: 'small 1.3M / med 3.2M × PFSP 25% / 50% · 22.94M dec · cosine 1e-4 → 3e-5',
      elo: null, ci: null, vs: '', headline: 'incumbent M50_u700',
      brier: '0.1606', brierSub: 'M50_u700', cu: '',
      feed: 'phase2',
    },
    {
      key: 'phase 1', issue: 37, verdict: 'promoted', when: 'pure self-play scale-up',
      recipe: '6.55M → 22.94M dec · PFSP 25 / 50',
      elo: null, ci: null, vs: '', headline: 'PFSP 25/50 validated',
      brier: '', cu: '0',
      feed: 'phase1',
    },
    {
      key: 'phase 0', issue: 36, verdict: 'promoted', when: 'batch-size isolation',
      recipe: 'P0_8k (200 × 8k) vs P0_32k (50 × 32k) · equal 1.64M dec',
      elo: 110.1, ci: null, vs: 'P0_32k vs P0_8k', wr: '65.33%',
      brier: '0.1660', cu: '0',
      details: [
        ['P0_32k u200 vs u50', '+97.5'],
      ],
    },
  ];
  const RUN_STYLES = [
    { color: '#4F8BE8', dash: '', shape: 'circle' },
    { color: '#F5D04C', dash: '7 4', shape: 'square' },
    { color: '#CBD5E1', dash: '2 3', shape: 'diamond' },
  ];
  const pct = (v) => (v * 100).toFixed(1) + '%';
  const METRICS = [
    {
      key: 'anc', label: 'league win rate', sub: 'vs greedy frozen league · own pool', fmt: pct, wide: true, ref: { v: 0.5, label: 'even' },
      band: { lo: 0.45, hi: 0.75, label: 'productive 45–75%' },
      thr: [{ v: 0.75, label: 'saturation watch >75%', fmtD: (d) => `${(d * 100).toFixed(1)} pp` }],
    },
    {
      key: 'ent', label: 'policy entropy', sub: 'nats', fmt: (v) => v.toFixed(3),
      thr: [{ v: 0.25, label: 'collapse risk 0.25', fmtD: (d) => d.toFixed(3) }],
    },
    { key: 'vf', label: 'value loss', sub: 'vf_loss', fmt: (v) => v.toFixed(4) },
    { key: 'kl', label: 'approx kl', fmt: (v) => v.toFixed(4) },
    { key: 'clip', label: 'clip frac', fmt: (v) => v.toFixed(3) },
    { key: 'dec_s', label: 'throughput', sub: 'dec/s', fmt: (v) => Math.round(v).toLocaleString('en-US') },
    { key: 'lr', label: 'lr', sub: 'raw', fmt: (v) => v.toExponential(2), noEma: true },
  ];
  const PPO_KEY = '__ppo_table';
  const PPO_COLS = [
    ['cell', 'run'], ['u', 'u'], ['dec', 'dec'], ['dec_s', 'dec/s'], ['opt_s', 'opt_s'],
    ['lr', 'lr'], ['vf', 'vf'], ['ent', 'ent'], ['kl', 'kl'], ['clip', 'clip'], ['anc', 'league wr'], ['pfsp_opp', 'pfsp_opp'], ['pfsp_wr', 'pfsp_wr'],
  ];
  const QUICK_FILTERS = ['[ppo', 'anc=', 'crash|err|unavail|fail', 'done|complete'];

  /* ---------- state ---------- */
  const prefs = loadPrefs();
  const state = {
    data: null,
    lastOk: 0,
    lastTry: 0,
    err: null,
    paused: false,
    timer: null,
    nextAt: 0,
    inflight: null,
    ema: typeof prefs.ema === 'number' ? prefs.ema : 0.6,
    hoverX: null,
    hoverK: null,
    stream: typeof prefs.stream === 'string' ? prefs.stream : null,
    filter: '',
    wrap: !!prefs.wrap,
    follow: prefs.follow !== false,
    sort: { key: 'u', dir: -1 },
    newBuild: false,
    geoms: {},
    open: new Set(),
    xMode: prefs.xMode === 'dec' ? 'dec' : 'u',
    runId: null,
    focusRun: false,
    archiveSnapshot: null,
  };

  function loadPrefs() {
    try { return JSON.parse(localStorage.getItem('ditto6.prefs.v4') || '{}') || {}; } catch (e) { return {}; }
  }
  function savePrefs() {
    try {
      localStorage.setItem('ditto6.prefs.v4', JSON.stringify({ ema: state.ema, stream: state.stream, wrap: state.wrap, follow: state.follow, xMode: state.xMode }));
    } catch (e) { /* storage may be blocked; prefs are a convenience */ }
  }

  /* ---------- helpers ---------- */
  const $ = (s, r = document) => r.querySelector(s);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const num = (v) => (typeof v === 'number' && isFinite(v) ? v : null);
  const fmtInt = (v) => (num(v) == null ? '—' : Math.round(v).toLocaleString('en-US'));
  const fmtM = (v) => (num(v) == null ? '—' : (v / 1e6).toFixed(1) + 'M');
  const fx = (v, d) => (num(v) == null ? '—' : v.toFixed(d));
  const fexp = (v) => (num(v) == null ? '—' : v.toExponential(2).replace('e+', 'e'));
  const signed = (v, d = 1) => (num(v) == null ? '—' : (v > 0 ? '+' : v < 0 ? '−' : '±') + Math.abs(v).toFixed(d));
  const clamp01 = (x) => Math.max(0, Math.min(1, x));

  function ago(ms) {
    if (!isFinite(ms)) return '—';
    const s = Math.max(0, Math.round(ms / 1000));
    if (s < 60) return s + 's';
    const m = Math.floor(s / 60);
    if (m < 60) return m + 'm';
    const h = Math.floor(m / 60);
    if (h < 48) return h + 'h ' + (m % 60) + 'm';
    return Math.floor(h / 24) + 'd';
  }
  function parseUtc(s) { const t = Date.parse(s); return isFinite(t) ? t : NaN; }

  function shapeSvg(shape, color, cx, cy, r, opts = {}) {
    const fill = opts.hollow ? 'none' : color;
    const sw = opts.sw || (opts.hollow ? 1.6 : 0);
    const stroke = opts.stroke || color;
    const extra = ` fill="${fill}" stroke="${stroke}" stroke-width="${sw}"`;
    switch (shape) {
      case 'triangle': return `<path d="M${cx} ${cy - r * 1.2}L${cx + r * 1.1} ${cy + r * 0.85}L${cx - r * 1.1} ${cy + r * 0.85}Z"${extra}/>`;
      case 'square': return `<rect x="${cx - r * 0.85}" y="${cy - r * 0.85}" width="${r * 1.7}" height="${r * 1.7}"${extra}/>`;
      case 'diamond': return `<path d="M${cx} ${cy - r * 1.15}L${cx + r * 1.15} ${cy}L${cx} ${cy + r * 1.15}L${cx - r * 1.15} ${cy}Z"${extra}/>`;
      default: return `<circle cx="${cx}" cy="${cy}" r="${r}"${extra}/>`;
    }
  }
  const armGlyph = (st, size = 12) => `<svg class="glyph" viewBox="0 0 ${size} ${size}" width="${size}" height="${size}" aria-hidden="true">${shapeSvg(st.shape, st.color, size / 2, size / 2, size * 0.36)}</svg>`;

  function statusClass(raw) {
    const s = String(raw || '').toLowerCase();
    if (/await|queue|pending|wait/.test(s)) return 'st-queued';
    if (/run|train|active|live|lease|launch/.test(s)) return 'st-run';
    if (/done|complete|finish|success/.test(s)) return 'st-done';
    if (/err|fail|crash|abort|dead/.test(s)) return 'st-err';
    if (/warn|stall|stale|disabled|unavail|retry|paus/.test(s)) return 'st-warn';
    if (!s) return 'st-absent';
    return 'st-ready';
  }
  const pill = (raw, label) => `<span class="st ${statusClass(raw)}"><span class="g" aria-hidden="true"></span>${esc(String(label || raw || 'unknown').toLowerCase())}</span>`;

  /* ---------- fetch / refresh lifecycle ---------- */
  function schedule() {
    clearTimeout(state.timer);
    state.timer = null;
    state.nextAt = 0;
    if (state.paused || document.hidden) return;
    state.nextAt = Date.now() + REFRESH_MS;
    state.timer = setTimeout(() => load('timer'), REFRESH_MS);
  }

  function load() {
    if (state.inflight) return state.inflight;
    state.lastTry = Date.now();
    const btn = $('#btn-refresh');
    btn.classList.add('spin');
    const ctl = typeof AbortController === 'function' ? new AbortController() : null;
    const to = setTimeout(() => ctl && ctl.abort(), FETCH_TIMEOUT_MS);
    state.inflight = fetch(`${FEED}?t=${Date.now()}`, { cache: 'no-store', signal: ctl ? ctl.signal : undefined })
      .then((r) => { if (!r.ok) throw new Error('http ' + r.status); return r.json(); })
      .then((d) => {
        if (!d || typeof d !== 'object') throw new Error('empty payload');
        state.data = d;
        state.lastOk = Date.now();
        state.err = null;
        renderAll();
      })
      .catch((e) => {
        state.err = e && e.name === 'AbortError' ? 'timeout' : ((e && e.message) || 'fetch failed').toLowerCase();
        renderStatus();
        if (!state.data) renderAll();
      })
      .finally(() => {
        clearTimeout(to);
        state.inflight = null;
        btn.classList.remove('spin');
        schedule();
        checkBuild();
      });
    return state.inflight;
  }

  function checkBuild() {
    if (!BUILD.hash || BUILD.hash.indexOf('{{') === 0) return;
    fetch(`/build.json?t=${Date.now()}`, { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((b) => {
        if (b && b.hash && b.hash !== BUILD.hash) { state.newBuild = true; $('#newbuild').hidden = false; }
      })
      .catch(() => {});
  }

  function onResume() {
    if (document.hidden) { schedule(); return; }
    if (!state.paused && Date.now() - state.lastTry > 10000) load('resume');
    else schedule();
    renderStatus();
  }

  /* ---------- feed status ---------- */
  function feedState() {
    if (state.paused) return 'paused';
    if (state.err) return 'error';
    if (!state.data) return 'connecting';
    const up = parseUtc(state.data.updated_utc);
    if (isFinite(up) && Date.now() - up > STALE_MS) return 'stale';
    return 'live';
  }

  function renderStatus() {
    const live = $('#live');
    const st = feedState();
    live.dataset.state = st;
    const up = state.data ? parseUtc(state.data.updated_utc) : NaN;
    $('.live-label', live).textContent = { live: 'live', stale: 'stale', error: 'feed error', paused: 'paused', connecting: 'connecting' }[st];
    $('.live-age', live).textContent = isFinite(up) ? ago(Date.now() - up) : '';
    live.title = state.err ? `last fetch: ${state.err}` : '';
    $('#countdown').textContent = state.nextAt && !state.paused ? Math.max(0, Math.ceil((state.nextAt - Date.now()) / 1000)) + '' : '';
    const fs = $('#sys-feed');
    if (fs) fs.innerHTML = sysFeedHtml();
  }

  /* ---------- active run ---------- */

  const liveStatus = (status) => status === 'training' || status === 'launching';
  function activeRun() {
    const blk = (state.data && state.data.stage2b) || {};
    const arms = (blk.arms || []).filter((a) => /^tick[2-9]_/.test(a.id)).map((a, i) => {
      const cell = a.cell || {};
      const status = String(a.status || cell.status || '').toLowerCase();
      const short = String(a.short || a.label || a.id).toLowerCase();
      return {
        ...a, cell, status, short,
        host: String(a.host || cell.host || '').toLowerCase(),
        st: { ...RUN_STYLES[i % RUN_STYLES.length], short },
        ser: (cell.series || []).filter((p) => num(p.u) != null),
      };
    });
    const live = arms.filter((a) => liveStatus(a.status));
    const arm = live.find((a) => a.id === state.runId) || live[0] || arms[0];
    const rc = arm ? arm.recipe || blk.recipe || {} : {};
    return { arm, live, rc, diag: arm && (arm.pfsp_diagnostics || blk.pfsp_diagnostics) };
  }

  function milestonesFor(u0, u1) {
    if (!(u1 > u0)) return [];
    const t = niceTicks(u0, u1, 6).ticks.filter((m) => m > u0 && m < u1 - (u1 - u0) * 0.06);
    return t.concat([u1]);
  }
  const lrFmt = (v) => {
    const n = typeof v === 'string' ? parseFloat(v) : v;
    return num(n) == null ? String(v || '—') : n.toExponential(0).replace('e+', 'e');
  };
  function recipeLine(rc) {
    const bits = [];
    if (rc.parent) bits.push(`from ${String(rc.parent).replace(/_/g, ' ').replace(/^tick(\d)/, 'tick $1').replace(/^stage(\d)/, 'stage $1')}`);
    if (rc.role) bits.push(String(rc.role).replaceAll('_', ' '));
    if (rc.learner_stratum) bits.push(String(rc.learner_stratum).replaceAll('_', ' '));
    if (rc.backend) bits.push(String(rc.backend) + (rc.compile_fast ? ' compiled' : ''));
    if (num(rc.rollout_decisions)) bits.push(`${Math.round(rc.rollout_decisions / 1000)}k dec/u`);
    if (num(rc.games)) bits.push(`${rc.games} games`);
    if (num(rc.ppo_epochs)) bits.push(`${rc.ppo_epochs} ep`);
    if (num(rc.microbatch)) bits.push(`microbatch ${rc.microbatch}`);
    if (num(rc.grad_accum)) bits.push(`accum ${rc.grad_accum}`);
    if (rc.lr != null) bits.push(`lr ${lrFmt(rc.lr)} → ${lrFmt(rc.lr_min)}`);
    if (rc.ent_coef != null) bits.push(`ent_coef ${rc.ent_coef}`);
    if (rc.host) bits.push(String(rc.host).toLowerCase());
    return bits.join(' · ');
  }

  // The league uses labels and a luminance ramp to show the mix.
  const LEAGUE_FILL = ['#e7eaf0', '#aab4c3', '#727d8f', '#4a5363'];
  function leagueHtml(rc) {
    const lg = (rc && Array.isArray(rc.league) ? rc.league : []).filter((e) => e && num(e.weight) != null && e.weight > 0);
    if (!lg.length) return '';
    const tot = lg.reduce((s, e) => s + e.weight, 0) || 1;
    const segs = lg.map((e, i) => `<i style="flex:${(e.weight / tot).toFixed(4)};background:${LEAGUE_FILL[i % LEAGUE_FILL.length]}" title="${esc(String(e.name).toLowerCase())} ${Math.round((e.weight / tot) * 100)}%"></i>`).join('');
    const labels = lg.map((e, i) => {
      return `<span style="flex:${(e.weight / tot).toFixed(4)}"><b class="sw" style="background:${LEAGUE_FILL[i % LEAGUE_FILL.length]}" aria-hidden="true"></b><span class="mono">${esc(String(e.name).toLowerCase())}</span> <em>${Math.round((e.weight / tot) * 100)}%</em></span>`;
    }).join('');
    const legacy = num(rc.legacy_weights);
    return `
      <div class="league" role="group" aria-label="frozen opponent league mix">
        <div class="league-head">
          <span class="lh">league${rc.frozen_opponent_greedy ? ' · greedy frozen opponents' : ''}</span>
          ${legacy != null ? `<span class="chk${legacy === 0 ? ' ok' : ' bad'}"><span aria-hidden="true">${legacy === 0 ? '✓' : '▲'}</span>${legacy} legacy weights</span>` : ''}
        </div>
        <div class="league-bar" aria-hidden="true">${segs}</div>
        <div class="league-lbl">${labels}</div>
      </div>`;
  }


  function renderRun() {
    const R = activeRun();
    const { arm, rc } = R;
    state.runId = arm?.id || null;
    const switcher = $('#run-switch');
    switcher.hidden = R.live.length < 2;
    const pressed = document.activeElement?.dataset.run;
    switcher.innerHTML = switcher.hidden ? '' : R.live.map((a) =>
      `<button type="button" class="run-choice" data-run="${esc(a.id)}" aria-pressed="${a.id === arm.id}">
        ${armGlyph(a.st, 15)}<span class="run-choice-name"><b>${esc(a.short)}</b><small>${esc(a.host)}</small></span>
        <span class="mono">u${fmtInt(a.cell.updates)}/${fmtInt(a.cell.target_updates)}</span>${pill(a.status)}
      </button>`).join('');
    if (pressed) Array.from(switcher.children).find((b) => b.dataset.run === pressed)?.focus({ preventScroll: true });
    $('#run-stage').textContent = String(arm?.stage_label || 'current run').toLowerCase();
    $('#run-title').textContent = String(arm?.target_deck || rc.target_deck || '').toLowerCase();
    $('#run-recipe').textContent = recipeLine(rc).toLowerCase();
    const issue = $('#run-issue');
    const issueNumber = num(arm?.issue);
    issue.hidden = !issueNumber;
    if (issueNumber) { issue.textContent = '#' + issueNumber; issue.href = REPO + issueNumber; }

    const status = arm?.status || (state.data ? 'awaiting launch' : 'connecting');
    const rs = $('#run-state');
    const sync = parseUtc(arm?.synced_utc);
    rs.className = 'st ' + statusClass(status);
    rs.innerHTML = `<span class="g" aria-hidden="true"></span>${esc(status)}${isFinite(sync) ? `<span class="sync mono">synced ${ago(Date.now() - sync)} ago</span>` : ''}`;
    if (!arm) {
      $('#run-body').innerHTML = state.data ? '<p class="await">no tick 2+ run in the feed</p>' : '';
      return;
    }

    const L = arm.cell.latest || {};
    const u0 = num(arm.start_updates) ?? 0;
    const u = num(arm.cell.updates) ?? num(L.u) ?? u0;
    const u1 = num(arm.cell.target_updates) || null;
    const dec = num(arm.cell.total_decisions) ?? num(L.dec);
    const dec1 = num(arm.cell.target_decisions) || null;
    const frac = u1 > u0 ? clamp01((u - u0) / (u1 - u0)) : 0;
    const ticks = milestonesFor(u0, u1).map((m) => {
      const x = clamp01((m - u0) / (u1 - u0)) * 100;
      return `<span class="ms${u >= m ? ' hit' : ''}" style="left:${x.toFixed(2)}%"><i aria-hidden="true"></i><b>u${m}</b></span>`;
    }).join('');
    const etaH = L.dec_s > 0 && dec != null && dec1 > dec && status === 'training' ? (dec1 - dec) / L.dec_s / 3600 : null;
    const eta = etaH == null ? '—' : etaH < 1 ? `~${Math.round(etaH * 60)}m` : `~${etaH.toFixed(1)}h`;
    const budget = [];
    if (rc.max_minutes > 0) {
      budget.push(`wall budget ${(rc.max_minutes / 60).toFixed(1)}h`);
      if (rc.alloc_start_epoch > 0 && liveStatus(status)) {
        const remaining = (rc.alloc_start_epoch + rc.max_minutes * 60 - Date.now() / 1000) / 3600;
        budget.push(remaining <= 0 ? '▲ spent' : etaH > remaining ? `▲ eta exceeds ${remaining.toFixed(1)}h left` : `${remaining.toFixed(1)}h left`);
      }
    }
    if (rc.cu_cap > 0) budget.push(`${rc.cu_cap} cu cap`);
    const stat = (k, v, sub = '', cls = '') => `<div class="stat ${cls}"><dt>${k}</dt><dd>${v}${sub ? `<small>${sub}</small>` : ''}</dd></div>`;
    const target = (value) => `<span class="of">/ ${value}</span>`;
    $('#run-body').innerHTML = `
      <dl class="stats">
        ${stat('update', fmtInt(u) + (u1 ? target(fmtInt(u1)) : ''), u1 ? `${(frac * 100).toFixed(1)}%` : '')}
        ${stat('decisions', fmtM(dec) + (dec1 ? target(fmtM(dec1)) : ''))}
        ${stat('league wr', num(L.anc) != null ? pct(L.anc) : '—', 'own frozen pool', 'hi')}
        ${stat('entropy', fx(L.ent, 3), 'nats')}
        ${stat('dec/s', fmtInt(L.dec_s), num(L.lr) != null ? `lr ${fexp(L.lr)}` : '')}
        ${stat('eta', eta, ['<span class="tag">prediction</span>', ...budget].join(' · '))}
      </dl>
      ${u1 ? `<div class="track" role="img" aria-label="progress u${u} of u${u1}">
        <div class="bar"><i style="width:${(frac * 100).toFixed(2)}%"></i></div>
        <div class="ms-row"><span class="ms ms0" style="left:0"><i aria-hidden="true"></i><b>u${u0}</b></span>${ticks}</div>
      </div>` : ''}
      ${leagueHtml(rc)}${status === 'launching' ? '<p class="await">waiting for the first update</p>' : ''}`;
  }

  function sysFeedHtml() {
    const st = feedState();
    const up = state.data ? parseUtc(state.data.updated_utc) : NaN;
    const cls = { live: 'st-run', stale: 'st-warn', error: 'st-err', paused: 'st-ready', connecting: 'st-queued' }[st];
    const lbl = { live: 'fresh', stale: 'stale', error: state.err || 'error', paused: 'paused', connecting: 'connecting' }[st];
    return `<dt>feed</dt><dd><span class="st ${cls}"><span class="g" aria-hidden="true"></span>${esc(lbl)}</span> <span class="mono">${isFinite(up) ? ago(Date.now() - up) + ' ago' : '—'}</span></dd>`;
  }

  function renderSys(d) {
    const cu = (d && d.compute_units) || {};
    const g = (d && d.gpu) || {};
    const tasks = (d && Array.isArray(d.tasks)) ? d.tasks : [];
    const runs = activeRun().live;
    const active = num(cu.active_assignments);
    const rate = num(cu.rate_per_hour);
    const util = num(g.util_pct), used = num(g.mem_used_mb), tot = num(g.mem_total_mb), temp = num(g.temp_c);
    const gname = String(g.name || '').replace(/^NVIDIA\s+GeForce\s+/i, '').toLowerCase();
    const items = [
      `<div id="sys-feed">${sysFeedHtml()}</div>`,
      `<div><dt>colab</dt><dd>${active > 0 ? pill('running', `${active} active`) : active === 0 ? pill('idle', '0 active') : pill('', 'no data')} <span class="mono">${fx(num(cu.balance), 1)} cu left${rate ? ` · ${fx(rate, 2)}/h` : ''}${num(cu.active_run_used) ? ` · run ${fx(cu.active_run_used, 1)}` : ''}</span></dd></div>`,
      `<div><dt>local gpu</dt><dd>${gname ? `<span class="mono">${esc(gname)}</span> ` : ''}${util != null ? pill(util > 5 ? 'running' : 'idle', util > 5 ? 'busy' : 'idle') : pill('', 'no data')} <span class="mono">${fx(util, 0)}% · ${used != null ? (used / 1024).toFixed(1) : '—'}/${tot != null ? (tot / 1024).toFixed(0) : '—'} gb · ${temp != null && temp >= 83 ? '▲ ' : ''}${fx(temp, 0)}°c</span></dd></div>`,
      ...tasks.flatMap((task) => {
        const owner = runs.find((a) => task.name === a.task_name || task.name === a.watchdog_task);
        const label = task.name === 'DittoUnifiedPublisher' ? 'publisher' : owner
          ? owner.short + (task.name === owner.watchdog_task ? ' watchdog' : owner.session ? ' launcher' : ' task')
          : null;
        return label ? [`<div><dt>${esc(label)}</dt><dd title="${esc(task.name)}">${pill(task.state)}</dd></div>`] : [];
      }),
    ];
    $('#sys').innerHTML = items.join('');
  }

  /* ---------- curves: small multiples, shared x (update), synced hover ---------- */
  function emaSmooth(vals, w) {
    if (!(w > 0)) return vals.slice();
    let last = 0, n = 0;
    return vals.map((v) => {
      if (v == null) return null;
      n += 1;
      last = last * w + (1 - w) * v;
      return last / (1 - Math.pow(w, n));
    });
  }

  function niceTicks(min, max, count) {
    if (!(isFinite(min) && isFinite(max))) return { lo: 0, hi: 1, ticks: [0, 1], step: 1 };
    if (max < min) { const t = min; min = max; max = t; }
    const scale = Math.max(Math.abs(min), Math.abs(max), 1e-12);
    if (max - min <= scale * 1e-7) { const pad = Math.abs(min) * 0.1 || 1; min -= pad; max += pad; }
    const step0 = (max - min) / Math.max(1, count);
    const mag = Math.pow(10, Math.floor(Math.log10(step0)));
    const norm = step0 / mag;
    const step = (norm < 1.5 ? 1 : norm < 3 ? 2 : norm < 7 ? 5 : 10) * mag;
    if (!(step > 0 && isFinite(step))) return { lo: min, hi: max, ticks: [min, max], step: max - min || 1 };
    const lo = Math.floor(min / step) * step, hi = Math.ceil(max / step) * step;
    const ticks = [];
    for (let i = 0; i <= 40; i++) {
      const v = lo + i * step;
      if (v > hi + step * 1e-6) break;
      ticks.push(+v.toPrecision(12));
    }
    if (ticks.length < 2) return { lo, hi: hi > lo ? hi : lo + step, ticks: [lo, hi > lo ? hi : lo + step], step };
    return { lo, hi, ticks, step };
  }
  function tickFmt(v, key, step) {
    if (key === 'anc') return (v * 100).toFixed(step < 0.01 ? 1 : 0) + '%';
    if (key === 'lr') return v === 0 ? '0' : v.toExponential(1).replace('e-', 'e−');
    if (key === 'dec_s') return Math.abs(v) >= 1000 && step >= 100 ? (v / 1000).toFixed(step < 1000 ? 1 : 0) + 'k' : Math.round(v).toLocaleString('en-US');
    const dec = Math.max(0, Math.min(5, -Math.floor(Math.log10(step || 1))));
    return v.toFixed(dec);
  }
  function nearestIdx(us, u) {
    let lo = 0, hi = us.length - 1;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (us[mid] < u) lo = mid; else hi = mid; }
    return Math.abs(us[lo] - u) <= Math.abs(us[hi] - u) ? lo : hi;
  }

  function buildPanels() {
    $('#panels').innerHTML = METRICS.map((m) => `
      <figure class="panel${m.wide ? ' wide' : ''}" data-k="${m.key}">
        <figcaption><span class="p-name">${m.label}${m.sub ? `<small>${m.sub}</small>` : ''}</span><span class="p-val" id="pv-${m.key}">—</span></figcaption>
        <div class="spark" id="ps-${m.key}"></div>
        <div class="tip" id="pt-${m.key}" hidden></div>
      </figure>`).join('');
  }

  const xOf = (p) => (state.xMode === 'dec' ? (num(p.dec) != null ? p.dec / 1e6 : null) : p.u);
  const xLabel = (x) => (state.xMode === 'dec' ? `${x >= 10 || x === 0 ? Math.round(x) : x.toFixed(1)}M` : `u${Math.round(x)}`);
  const xHover = (x) => (state.xMode === 'dec' ? `${x.toFixed(2)}M dec` : `u${Math.round(x)}`);

  function renderCurves() {
    const R = activeRun();
    renderHealth(R);
    renderDiag(R);
    const focus = $('#curve-focus');
    focus.hidden = R.live.length < 2;
    focus.setAttribute('aria-pressed', !focus.hidden && state.focusRun);
    $('#x-u').setAttribute('aria-pressed', state.xMode === 'u');
    $('#x-dec').setAttribute('aria-pressed', state.xMode === 'dec');
    const visible = state.focusRun && R.live.length > 1 ? [R.arm] : R.live;
    const runs = visible.filter((a) => a.ser.length);
    state.geoms = {};
    $('#panels').classList.toggle('is-empty', !runs.length);
    METRICS.forEach((met) => {
      const el = $('#ps-' + met.key);
      const W = Math.max(220, Math.round(el.clientWidth || 320));
      const H = !runs.length ? 64 : met.wide ? 196 : 136;
      const m = { l: met.key === 'anc' ? 44 : 42, r: met.wide ? 64 : 12, t: 10, b: 20 };
      const w = met.noEma ? 0 : state.ema;
      const lines = runs.map((A) => {
        const pts = A.ser.filter((p) => num(p[met.key]) != null && xOf(p) != null);
        const xs = pts.map(xOf), raw = pts.map((p) => p[met.key]);
        return { A, xs, us: pts.map((p) => p.u), raw, sm: emaSmooth(raw, w) };
      }).filter((L) => L.xs.length);
      const ref = met.ref;
      if (!lines.length) {
        el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" height="${H}" aria-hidden="true"><line class="gl0" x1="${m.l}" x2="${W - m.r}" y1="${H - m.b}" y2="${H - m.b}"/><text class="empty-msg" x="${(W + m.l) / 2}" y="${H / 2 - 2}" text-anchor="middle">${state.data ? 'no points yet' : 'waiting for feed'}</text></svg>`;
        $('#pv-' + met.key).textContent = '—';
        return;
      }
      let xmin = Infinity, xmax = -Infinity;
      lines.forEach((L) => { xmin = Math.min(xmin, L.xs[0]); xmax = Math.max(xmax, L.xs[L.xs.length - 1]); });
      xmin = Math.min(xmin, state.xMode === 'dec' ? 0 : Math.min(...runs.map((a) => a.start_updates || 0)));
      if (xmin === xmax) { xmax = xmin + 1; }
      let ymin = Infinity, ymax = -Infinity;
      lines.forEach((L) => (w > 0 ? L.raw.concat(L.sm) : L.raw).forEach((v) => { if (v != null) { ymin = Math.min(ymin, v); ymax = Math.max(ymax, v); } }));
      if (ref && num(ref.v) != null) { ymin = Math.min(ymin, ref.v); ymax = Math.max(ymax, ref.v); }
      // a diagnostic threshold joins the y-domain only when it is close; a far one becomes an edge marker so the live curve keeps its vertical resolution
      const span0 = Math.max(ymax - ymin, 1e-6);
      (met.thr || []).forEach((t) => {
        const d = t.v < ymin ? ymin - t.v : t.v > ymax ? t.v - ymax : 0;
        if (d <= span0 * 0.6) { ymin = Math.min(ymin, t.v); ymax = Math.max(ymax, t.v); }
      });
      const yt = niceTicks(ymin, ymax, met.wide ? 4 : 3);
      const xt = niceTicks(xmin, xmax, W < 300 ? 2 : met.wide ? 6 : 3);
      const iw = W - m.l - m.r, ih = H - m.t - m.b;
      const X = (x) => m.l + ((x - xmin) / (xmax - xmin)) * iw;
      const Y = (v) => m.t + (1 - (v - yt.lo) / (yt.hi - yt.lo)) * ih;
      let svg = `<svg viewBox="0 0 ${W} ${H}" height="${H}" role="img" aria-label="${esc(met.label)} by ${state.xMode === 'dec' ? 'learner decisions' : 'update'}">`;
      yt.ticks.forEach((v) => {
        const y = Y(v).toFixed(1);
        svg += `<line class="gl" x1="${m.l}" x2="${W - m.r}" y1="${y}" y2="${y}"/><text class="ax" x="${m.l - 6}" y="${(+y + 3.5).toFixed(1)}" text-anchor="end">${tickFmt(v, met.key, yt.step)}</text>`;
      });
      xt.ticks.forEach((x) => {
        if (x < xmin - 1e-9 || x > xmax + 1e-9) return;
        svg += `<text class="ax" x="${X(x).toFixed(1)}" y="${H - 5}" text-anchor="middle">${xLabel(x)}</text>`;
      });
      svg += `<line class="gl0" x1="${m.l}" x2="${W - m.r}" y1="${H - m.b}" y2="${H - m.b}"/>`;
      const thrVs = (met.thr || []).map((t) => t.v);
      if (met.band) {
        const b0 = Math.max(met.band.lo, yt.lo), b1 = Math.min(met.band.hi, yt.hi);
        if (b1 > b0) {
          const ya = Y(b1), yb = Y(b0);
          svg += `<rect class="zone" x="${m.l}" y="${ya.toFixed(1)}" width="${iw}" height="${(yb - ya).toFixed(1)}"/>`;
          [met.band.lo, met.band.hi].forEach((e) => {
            if (e > yt.lo && e < yt.hi && thrVs.indexOf(e) < 0) svg += `<line class="zone-e" x1="${m.l}" x2="${W - m.r}" y1="${Y(e).toFixed(1)}" y2="${Y(e).toFixed(1)}"/>`;
          });
          svg += `<text class="zone-t" x="${m.l + 6}" y="${(yb - 5).toFixed(1)}">✓ ${esc(met.band.label)}</text>`;
        }
      }
      const liveL = lines.find((L) => L.A.id === R.arm.id) || lines[0];
      const liveLast = liveL ? liveL.raw[liveL.raw.length - 1] : null;
      (met.thr || []).forEach((t) => {
        if (t.v >= yt.lo && t.v <= yt.hi) {
          const y = Y(t.v).toFixed(1);
          svg += `<line class="thr" x1="${m.l}" x2="${W - m.r}" y1="${y}" y2="${y}"/><text class="thr-t" x="${m.l + 6}" y="${(+y - 4).toFixed(1)}">▲ ${esc(t.label)}</text>`;
        } else {
          const up = t.v > yt.hi;
          const hd = liveLast != null ? t.fmtD(Math.abs(t.v - liveLast)) : '';
          const txt = W < 420
            ? `${up ? '▲' : '▼'} ${t.label.replace(/ (watch|risk)/, '')}${hd ? ` · ${hd} ${up ? 'above' : 'below'}` : ''}`
            : `${up ? '▲' : '▼'} ${t.label} ${up ? 'above' : 'below'} view${hd ? ` · ${hd} headroom` : ''}`;
          svg += `<text class="thr-t" x="${m.l + 6}" y="${up ? m.t + 9 : H - m.b - 5}">${esc(txt)}</text>`;
        }
      });
      if (ref && num(ref.v) != null) {
        const y = Y(ref.v).toFixed(1);
        svg += `<line class="ref" x1="${m.l}" x2="${W - m.r}" y1="${y}" y2="${y}"/><text class="ref-t" x="${W - m.r - 2}" y="${(+y - 4).toFixed(1)}" text-anchor="end">${esc(ref.label)} ${esc(met.fmt(ref.v))}</text>`;
      }
      lines.forEach((L) => {
        const s = L.A.st;
        const path = (vals) => vals.map((v, i) => (v == null ? '' : `${i ? 'L' : 'M'}${X(L.xs[i]).toFixed(1)} ${Y(v).toFixed(1)}`)).join('');
        const sw = met.wide ? 2.6 : 2.2;
        if (w > 0 && L.xs.length > 1) svg += `<path d="${path(L.raw)}" fill="none" stroke="${s.color}" stroke-width="1" opacity=".28"/>`;
        if (L.xs.length > 1) svg += `<path d="${path(L.sm)}" fill="none" stroke="${s.color}" stroke-width="${sw}" stroke-dasharray="${s.dash}" stroke-linejoin="round" stroke-linecap="round"/>`;
        const li = L.xs.length - 1;
        const lx = +X(L.xs[li]).toFixed(1), ly = +Y(L.sm[li]).toFixed(1);
        svg += shapeSvg(s.shape, s.color, lx, ly, 4, { sw: 1.4, stroke: '#0b0e14' });
        if (met.wide && lines.length === 1) svg += `<text class="end-t" x="${(lx + 8).toFixed(1)}" y="${(ly + 4).toFixed(1)}" fill="${s.color}">${esc(met.fmt(L.sm[li]))}</text>`;
      });
      svg += `<g class="hv" style="display:none"><line class="hv-line" y1="${m.t}" y2="${H - m.b}"/><g class="hv-dots"></g></g>`;
      svg += '</svg>';
      el.innerHTML = svg;
      state.geoms[met.key] = { lines, X, Y, m, iw, W, H, xmin, xmax, met };
    });
    paintHover();
    const keys = visible.map((a) => `<span class="ro">${armGlyph(a.st)}${esc(a.short)}${a.ser.length ? '' : ' · awaiting first update'}</span>`);
    $('#curves-note').innerHTML = runs.length
      ? keys.join('') + '<span>raw trace faint · ema bold · hover or tap to inspect</span>'
      : keys.join('') || (state.data ? 'no live run' : 'waiting for feed');
  }

  function paintHover() {
    METRICS.forEach((met) => {
      const g = state.geoms[met.key];
      const out = $('#pv-' + met.key);
      const tip = $('#pt-' + met.key);
      if (!g) { if (tip) tip.hidden = true; return; }
      const el = $('#ps-' + met.key);
      const hv = $('.hv', el), dots = $('.hv-dots', el), line = $('.hv-line', el);
      const rows = [];
      let dh = '', gx = null, hx = null;
      g.lines.forEach((L) => {
        const inRange = state.hoverX == null || (state.hoverX >= L.xs[0] - (g.xmax - g.xmin) * 0.02 && state.hoverX <= L.xs[L.xs.length - 1] + (g.xmax - g.xmin) * 0.02);
        const i = state.hoverX == null ? L.xs.length - 1 : nearestIdx(L.xs, state.hoverX);
        const v = inRange ? L.sm[i] : null;
        if (state.hoverX != null && v != null) {
          const px = g.X(L.xs[i]);
          if (L.A.id === state.runId || gx == null) { gx = px; hx = L.xs[i]; }
          dh += shapeSvg(L.A.st.shape, L.A.st.color, +px.toFixed(1), +g.Y(v).toFixed(1), 4.6, { sw: 2, stroke: '#e7eaf0' });
        }
        rows.push({ A: L.A, u: L.us[i], x: L.xs[i], v, raw: inRange ? L.raw[i] : null, clamped: L.sm[i] });
      });
      if (hv) {
        if (state.hoverX == null || gx == null) hv.style.display = 'none';
        else { hv.style.display = ''; line.setAttribute('x1', gx); line.setAttribute('x2', gx); dots.innerHTML = dh; }
      }
      const liveRow = rows.find((r) => r.A.id === state.runId) || rows[0];
      // Keep the selected run's value at its nearest available point.
      out.innerHTML = liveRow && liveRow.clamped != null ? `<b>${esc(met.fmt(liveRow.clamped))}</b><span class="u">u${liveRow.u}</span>` : '—';
      if (!tip) return;
      if (state.hoverX == null || gx == null || state.hoverK !== met.key) { tip.hidden = true; return; }
      tip.innerHTML = `<div class="tip-h">${esc(xHover(hx))}</div>` + rows.filter((r) => r.v != null).map((r) => `<div class="tip-r">${armGlyph(r.A.st, 10)}<span class="tip-n">${esc(r.A.st.short)}</span><b>${esc(met.fmt(r.v))}</b>${emaOn(met) && r.raw != null ? `<span class="tip-raw">raw ${esc(met.fmt(r.raw))}</span>` : ''}${state.xMode === 'dec' ? `<span class="tip-u">u${r.u}</span>` : ''}</div>`).join('');
      tip.hidden = false;
      const svg = $('svg', el);
      const sw = svg ? svg.getBoundingClientRect().width : g.W;
      const scale = sw / g.W;
      const left = gx * scale;
      const tw = tip.offsetWidth || 160;
      const flip = left + tw + 14 > sw;
      tip.style.left = `${Math.max(4, flip ? left - tw - 10 : left + 10)}px`;
    });
  }
  const emaOn = (met) => !met.noEma && state.ema > 0;

  function onPanelPointer(e) {
    const fig = e.target.closest('.panel');
    if (!fig) return;
    const g = state.geoms[fig.dataset.k];
    const svg = $('svg', fig);
    if (!g || !svg) return;
    const r = svg.getBoundingClientRect();
    const px = ((e.clientX - r.left) / r.width) * g.W;
    if (px < g.m.l - 10 || px > g.m.l + g.iw + 10) return;
    state.hoverX = g.xmin + clamp01((px - g.m.l) / g.iw) * (g.xmax - g.xmin);
    state.hoverK = fig.dataset.k;
    paintHover();
  }

  /* ---------- pfsp / exploiter health: publisher-computed `stage2b.pfsp_diagnostics` only (blank beats fake) ---------- */
  const HG = { ok: '✓', warn: '▲', pend: '◇' };
  const hpill = (kind, txt) => `<span class="hp hp-${kind}"><span aria-hidden="true">${HG[kind]}</span>${esc(txt)}</span>`;
  const pct1 = (v) => (num(v) == null ? '—' : (v * 100).toFixed(1) + '%');
  const BAND_UI = {
    productive: ['ok', 'productive 45–75%'],
    saturation_watch: ['warn', 'saturation >75%'],
    overfit_risk: ['warn', 'overfit risk ≥85%'],
    low: ['warn', 'low 25–45%'],
    starved: ['warn', 'starved <25%'],
    waiting: ['pend', 'waiting for anc'],
  };
  const SHARP_UI = {
    sharpening: ['ok', 'sharpening'],
    collapse_risk: ['warn', 'collapse risk'],
    flat_pinned: ['warn', 'high entropy'],
    warming: ['pend', 'warming up'],
    waiting: ['pend', 'waiting for ent'],
  };

  function hcard(title, kind, pillTxt, big, lines, extra) {
    return `<article class="hc hc-${kind}" aria-label="${esc(title)}: ${esc(pillTxt)}">
      <header><h3>${esc(title)}</h3>${hpill(kind, pillTxt)}</header>
      <div class="hc-big">${big}</div>${extra || ''}
      <ul class="hc-l">${lines.filter(Boolean).map((l) => `<li>${l}</li>`).join('')}</ul>
    </article>`;
  }

  // compact 0–1 (or inverted) meter: zones + reference ticks + start (hollow) / now (filled) marks
  function meter(o) {
    const pos = (v) => clamp01(o.invert ? (o.hi - v) / (o.hi - o.lo) : (v - o.lo) / (o.hi - o.lo)) * 100;
    const zones = (o.zones || []).map((z) => {
      const a = pos(z.a), b = pos(z.b);
      return `<i class="mz mz-${z.cls}" style="left:${Math.min(a, b).toFixed(2)}%;width:${Math.abs(b - a).toFixed(2)}%"></i>`;
    }).join('');
    const ticks = (o.ticks || []).map((t) => `<i class="mt${t.cls ? ' mt-' + t.cls : ''}" style="left:${pos(t.v).toFixed(2)}%"></i>`).join('');
    const tl = (o.ticks || []).filter((t) => t.label).map((t) => `<span style="left:${pos(t.v).toFixed(2)}%"${t.cls ? ` class="ml-${t.cls}"` : ''}>${esc(t.label)}</span>`).join('');
    const marks = (o.marks || []).filter((k) => num(k.v) != null).map((k) => `<i class="mk mk-${k.cls}" style="left:${pos(k.v).toFixed(2)}%" title="${esc(k.title || '')}"></i>`).join('');
    return `<div class="meter" aria-hidden="true"><div class="m-track">${zones}${ticks}${marks}</div><div class="m-lbl">${tl}</div></div>`;
  }

  function renderHealth(R) {
    const el = $('#health');
    const D = R.diag;
    el.hidden = !R.live.length || !D;
    if (el.hidden) { el.innerHTML = ''; return; }
    const P = D.pressure || {}, S = D.sharpening || {}, G = D.pool_guard || {};
    const [bk, bl] = BAND_UI[P.band_status] || ['pend', String(P.band_status || 'unknown')];
    const pCard = hcard('pressure band', bk, bl,
      `${pct1(P.anc_latest)}<small>league wr${num(P.anc_latest_u) != null ? ` · u${P.anc_latest_u}` : ''}</small>`,
      [
        num(P.anc_delta_pp) != null ? `<b>${signed(P.anc_delta_pp, 1)} pp</b> since u${esc(P.anc_start_u)} (${pct1(P.anc_start)})` : 'Δ needs ≥ 2 points',
        `ema5 <b>${pct1(P.anc_ema5)}</b> · max ${pct1(P.anc_max)} · band on ema5`,
      ],
      meter({
        lo: 0.2, hi: 0.95,
        zones: [{ a: 0.45, b: 0.75, cls: 'ok' }, { a: 0.75, b: 0.85, cls: 'warn' }, { a: 0.85, b: 0.95, cls: 'bad' }, { a: 0.2, b: 0.25, cls: 'bad' }],
        ticks: [{ v: 0.25, label: '25' }, { v: 0.45, label: '45' }, { v: 0.75, label: '75', cls: 'warn' }, { v: 0.85, label: '85', cls: 'warn' }],
        marks: [{ v: P.anc_start, cls: 'start', title: 'u1 start' }, { v: P.anc_ema5, cls: 'now', title: 'ema5 now' }],
      }));
    const [sk, sl] = SHARP_UI[S.status] || ['pend', String(S.status || 'unknown')];
    const sCard = hcard('sharpening vs collapse', sk, sl,
      `${fx(S.ent_start, 3)} <span class="arr">→</span> ${fx(S.ent_latest, 3)}<small>entropy u1 → u${esc(S.u_latest)}</small>`,
      [
        `<b>Δ ${signed(S.ent_delta, 3)}</b> · clip ${fx(S.clip_latest, 3)}`,
        `kl ${fx(S.kl_latest, 4)} (max${esc(S.kl_window || '')} ${fx(S.kl_max_recent, 4)}) · vf ${fx(S.vf_start, 3)}→${fx(S.vf_latest, 3)}`,
      ],
      meter({
        lo: 0.2, hi: 0.6, invert: true,
        zones: [{ a: 0.25, b: 0.2, cls: 'bad' }, { a: 0.56, b: 0.25, cls: 'ok' }],
        ticks: [{ v: 0.25, label: '.25', cls: 'warn' }],
        marks: [{ v: S.ent_start, cls: 'start', title: 'u1 start' }, { v: S.ent_latest, cls: 'now', title: 'latest' }],
      }));
    const wl = G.weights_label ? `weights ${G.weights_label}` : 'frozen mixture';
    const gCard = hcard('opponent pool', 'ok', G.dynamic_pfsp ? 'adaptive' : 'fixed weights',
      `<span class="hc-tag">${esc(wl)}</span><small>${esc(G.pool_size || 0)} frozen${G.frozen_opponent_greedy ? ' greedy' : ''} opponents</small>`,
      [
        `${HG.pend} per-opp wr: <b>${G.per_opponent_wr_logged ? 'logged' : 'not logged'}</b>`,
        `${HG.pend} held-out scaling: <b>${G.heldout_scaling_status === 'pending_3080_eval' ? 'pending 3080' : esc(G.heldout_scaling_status || '—')}</b>`,
      ]);
    el.innerHTML = pCard + sCard + gCard;
  }

  /* ---------- current-run phase space ---------- */
  const PH = { geom: null, hover: null };
  function renderDiag(R) {
    const el = $('#diag');
    const D = R.diag;
    if (!R.live.length || !D) { el.innerHTML = ''; el.hidden = true; PH.geom = null; return; }
    el.hidden = false;
    if (!$('#ph-svg', el)) {
      el.innerHTML = `
        <figure class="dg" id="phase">
          <figcaption><span class="p-name">phase space<small>entropy × league wr · ema-smoothed</small></span><span class="tag">measurement</span></figcaption>
          <div class="ph-svg" id="ph-svg"></div>
          <div class="tip" id="ph-tip" hidden></div>
        </figure>
        `;
    }
    drawPhase(D, R.arm.st);
  }

  function drawPhase(D, st) {
    const el = $('#ph-svg');
    const pts = (Array.isArray(D.phase_points) ? D.phase_points : []).filter((p) => num(p.ent) != null && num(p.anc) != null && num(p.u) != null);
    const W = Math.max(260, Math.round(el.clientWidth || 420));
    const H = Math.round(Math.max(230, Math.min(300, W * 0.6)));
    const m = { l: 42, r: 14, t: 14, b: 36 };
    if (!pts.length) {
      el.innerHTML = `<svg viewBox="0 0 ${W} 80" height="80" aria-hidden="true"><text class="empty-msg" x="${W / 2}" y="44" text-anchor="middle">no points with both entropy and league wr yet</text></svg>`;
      PH.geom = null;
      return;
    }
    const ents = pts.map((p) => p.ent), ancs = pts.map((p) => p.anc);
    const eHi = Math.max(0.6, Math.max.apply(null, ents) + 0.01), eLo = Math.min(0.2, Math.min.apply(null, ents) - 0.01);
    const yt = niceTicks(Math.min(0.4, Math.min.apply(null, ancs) - 0.02), Math.max(0.85, Math.max.apply(null, ancs) + 0.02), 5);
    const iw = W - m.l - m.r, ih = H - m.t - m.b;
    const X = (e) => m.l + ((eHi - e) / (eHi - eLo)) * iw;
    const Y = (v) => m.t + (1 - (v - yt.lo) / (yt.hi - yt.lo)) * ih;
    const f1 = (v) => v.toFixed(1);
    let s = `<svg viewBox="0 0 ${W} ${H}" height="${H}" role="img" aria-label="${esc(st.short)} trajectory · entropy versus league win rate">`;
    yt.ticks.forEach((v) => { s += `<line class="gl" x1="${m.l}" x2="${W - m.r}" y1="${f1(Y(v))}" y2="${f1(Y(v))}"/><text class="ax" x="${m.l - 6}" y="${f1(Y(v) + 3.5)}" text-anchor="end">${Math.round(v * 100)}%</text>`; });
    for (let e = Math.ceil(eLo * 10) / 10; e <= eHi + 1e-9; e += 0.1) s += `<text class="ax" x="${f1(X(e))}" y="${H - m.b + 14}" text-anchor="middle">${e.toFixed(1)}</text>`;
    s += `<text class="ax-l" x="${m.l + iw / 2}" y="${H - 4}" text-anchor="middle">entropy (sharpening →)</text>`;
    s += `<line class="gl0" x1="${m.l}" x2="${W - m.r}" y1="${H - m.b}" y2="${H - m.b}"/>`;
    const hx0 = X(0.56), hx1 = X(0.25), hy0 = Y(0.75), hy1 = Y(0.45);
    s += `<rect class="zone" x="${f1(hx0)}" y="${f1(hy0)}" width="${f1(hx1 - hx0)}" height="${f1(hy1 - hy0)}"/>`;
    s += `<text class="zone-t" x="${f1(hx1 - 6)}" y="${f1(hy0 + 13)}" text-anchor="end">✓ healthy sharpening ↗</text>`;
    s += `<line class="thr" x1="${m.l}" x2="${W - m.r}" y1="${f1(Y(0.75))}" y2="${f1(Y(0.75))}"/><text class="thr-t" x="${W - m.r - 4}" y="${f1(Y(0.75) - 4)}" text-anchor="end">▲ saturation >75%</text>`;
    s += `<line class="thr" x1="${f1(X(0.25))}" x2="${f1(X(0.25))}" y1="${m.t}" y2="${H - m.b}"/><text class="thr-t" x="${f1(X(0.25) + 4)}" y="${m.t + 10}">▲ collapse</text><text class="thr-t" x="${f1(X(0.25) + 4)}" y="${m.t + 22}">&lt;0.25</text>`;
    // path: same ema as the curves (identity: blue, solid, circles)
    const w = state.ema;
    const se = emaSmooth(ents, w), sa = emaSmooth(ancs, w);
    const P = pts.map((p, i) => ({ p, x: X(se[i]), y: Y(sa[i]), rx: X(p.ent), ry: Y(p.anc) }));
    if (w > 0) s += P.map((q) => `<circle cx="${f1(q.rx)}" cy="${f1(q.ry)}" r="1.6" fill="${st.color}" opacity=".3"/>`).join('');
    if (P.length > 1) s += `<path d="${P.map((q, i) => `${i ? 'L' : 'M'}${f1(q.x)} ${f1(q.y)}`).join('')}" fill="none" stroke="${st.color}" stroke-width="2.4" stroke-dasharray="${st.dash}" stroke-linejoin="round" stroke-linecap="round"/>`;
    const last = P[P.length - 1];
    const lastU = last.p.u;
    const stepU = [10, 20, 30, 60, 120].find((k) => lastU / k <= 6) || 120;
    // milestone dots always; their labels only where they will not collide with the previous label, the start or the latest point
    const placed = [P[0], last];
    P.forEach((q, i) => {
      if (i === 0 || i === P.length - 1 || q.p.u % stepU) return;
      s += `<circle cx="${f1(q.x)}" cy="${f1(q.y)}" r="2.8" fill="${st.color}" stroke="#0b0e14" stroke-width="1"/>`;
      if (placed.every((o) => Math.hypot(o.x - q.x, o.y - q.y) >= 24)) {
        s += `<text class="ms-t" x="${f1(q.x)}" y="${f1(q.y + 13)}" text-anchor="middle">u${q.p.u}</text>`;
        placed.push(q);
      }
    });
    s += `<circle cx="${f1(P[0].x)}" cy="${f1(P[0].y)}" r="4.2" fill="#0b0e14" stroke="${st.color}" stroke-width="1.8"/><text class="ms-t" x="${f1(P[0].x - 7)}" y="${f1(P[0].y + 4)}" text-anchor="end">u${P[0].p.u}</text>`;
    const flip = last.x > m.l + iw * 0.72;
    s += `${shapeSvg(st.shape, st.color, last.x, last.y, 5.6, { sw: 1.6, stroke: '#e7eaf0' })}<text class="end-t" x="${f1(last.x + (flip ? -9 : 9))}" y="${f1(last.y - 7)}" fill="${st.color}" text-anchor="${flip ? 'end' : 'start'}">u${lastU}</text>`;
    s += `<g class="ph-hv" style="display:none"><circle r="6.5" fill="none" stroke="#e7eaf0" stroke-width="1.6"/></g></svg>`;
    el.innerHTML = s;
    PH.geom = { P, W, m, iw, ih };
    paintPhaseHover();
  }

  function paintPhaseHover() {
    const g = PH.geom, tip = $('#ph-tip');
    if (!tip) return;
    const hv = $('#ph-svg .ph-hv');
    if (!g || PH.hover == null || !g.P[PH.hover]) { tip.hidden = true; if (hv) hv.style.display = 'none'; return; }
    const q = g.P[PH.hover], p = q.p;
    hv.style.display = '';
    const c = $('circle', hv); c.setAttribute('cx', q.x); c.setAttribute('cy', q.y);
    tip.innerHTML = `<div class="tip-h">u${esc(p.u)} · ${fmtM(p.dec)} dec</div>`
      + [['league wr', pct1(p.anc)], ['entropy', fx(p.ent, 3)], ['kl', fx(num(p.kl), 4)], ['vf', fx(num(p.vf), 4)]]
        .map(([k, v]) => `<div class="tip-r"><span class="tip-n">${k}</span><b>${v}</b></div>`).join('')
      + (state.ema > 0 ? '<div class="tip-u">raw values · dot on ema path</div>' : '');
    tip.hidden = false;
    const svg = $('#ph-svg svg');
    const sc = svg ? svg.getBoundingClientRect().width / g.W : 1;
    const tw = tip.offsetWidth || 150;
    const left = q.x * sc;
    tip.style.left = `${Math.max(4, left + tw + 14 > g.W * sc ? left - tw - 10 : left + 10)}px`;
    tip.style.top = `${Math.max(30, q.y * sc - 10)}px`;
  }

  function onPhasePointer(e) {
    const g = PH.geom;
    const svg = $('#ph-svg svg');
    if (!g || !svg) return;
    const r = svg.getBoundingClientRect();
    const sc = g.W / r.width;
    const px = (e.clientX - r.left) * sc, py = (e.clientY - r.top) * sc;
    let best = -1, bd = Infinity;
    g.P.forEach((q, i) => { const d = (q.x - px) * (q.x - px) + (q.y - py) * (q.y - py); if (d < bd) { bd = d; best = i; } });
    PH.hover = bd <= 40 * 40 ? best : null;
    paintPhaseHover();
  }

  /* ---------- logs ---------- */
  function allStreams() {
    const traces = state.data?.traces || {};
    const ids = new Set(['publisher']);
    for (const a of activeRun().live) {
      ids.add(a.id);
      ids.add(`${a.id}_watchdog`);
    }
    return Object.entries(traces).filter(([key]) => ids.has(key)).map(([key, stream]) => ({
      key, label: String(stream.label || key).toLowerCase(),
    })).concat({ key: PPO_KEY, label: 'ppo table' });
  }
  function ppoRows() {
    const ids = new Set(activeRun().live.map((a) => a.id));
    return (state.data?.phase2?.recent_ppo_rows || []).filter((row) => ids.has(row.cell));
  }
  function renderStreamTabs() {
    const traces = state.data?.traces || {};
    const streams = allStreams();
    if (state.data && !streams.some((s) => s.key === state.stream)) {
      state.stream = (streams.find((s) => s.key === state.runId) || streams[0]).key;
    }
    $('#stream-tabs').innerHTML = streams.map((s) => {
      const n = s.key === PPO_KEY ? ppoRows().length : (traces[s.key]?.lines || []).length;
      return `<button type="button" role="tab" class="tab${n ? '' : ' empty'}" data-stream="${esc(s.key)}" aria-selected="${s.key === state.stream}">${esc(s.label)}<span class="n">${n}</span></button>`;
    }).join('');
  }
  function renderChips() {
    $('#log-chips').innerHTML = QUICK_FILTERS.map((q) => `<button type="button" class="chip" data-q="${esc(q)}" aria-pressed="${state.filter === q}">${esc(q)}</button>`).join('');
  }
  function matcher() {
    const q = state.filter.trim();
    const hint = $('#filter-hint');
    if (!q) { hint.textContent = ''; return null; }
    try { const re = new RegExp(q, 'i'); hint.textContent = ''; return (s) => re.test(s); }
    catch (e) { hint.textContent = 'invalid regex · substring'; const lq = q.toLowerCase(); return (s) => s.toLowerCase().indexOf(lq) >= 0; }
  }
  function classify(l) {
    if (/traceback|\w*error\b|exception|crash|abort|fatal|\bfail/i.test(l)) return 'err';
    if (/unavail|refused|\bskip|warn|retry|timeout|stale|\bnot planned/i.test(l)) return 'warn';
    if (/\bDONE\b|COMPLETE|PATCH OK|\bOK\b/.test(l)) return 'done';
    if (/\[(?:ppo |[\w-]+ )u\d+/.test(l)) return 'upd';
    return '';
  }
  function hl(line) {
    let s = esc(line);
    s = s.replace(/^(\s*\[\d{2}:\d{2}:\d{2}\])/, '<span class="t-ts">$1</span>');
    s = s.replace(/\[((?:ppo|[\w-]+) u\d+)\]/g, '<span class="t-upd">[$1]</span>');
    s = s.replace(/(\d[\d,]*(?:\.\d+)?)( dec\/s)/g, '<span class="t-rate">$1$2</span>');
    s = s.replace(/pfsp=([\w.\-]+)\(([\d.]+)\)/g, 'pfsp=<span class="t-opp">$1</span>(<b class="t-num">$2</b>)');
    s = s.replace(/\b(L4|G4|A100|H100|T4)\b/g, '<span class="t-gpu">$1</span>');
    s = s.replace(/\b(Elo|WR|Brier|wr|elo)=([+\-]?[\d.]+)/g, '$1=<b class="t-num">$2</b>');
    s = s.replace(/\banc=([\d.]+)/g, 'anc=<b class="t-anc">$1</b>');
    s = s.replace(/\bent=([\d.]+)/g, 'ent=<span class="t-ent">$1</span>');
    s = s.replace(/\b(ALL DONE|DONE|COMPLETED?|PATCH OK)\b/g, '<span class="t-done">$1</span>');
    s = s.replace(/\b(\w*Error|Traceback|Exception|crash\w*|aborted|failed)\b/g, '<span class="t-err">$1</span>');
    s = s.replace(/\b(unavailable|refused|skip)\b/g, '<span class="t-warnw">$1</span>');
    return s;
  }

  let visibleCopy = '';
  function renderLogs(opts = {}) {
    const con = $('#console');
    const prevTop = con.scrollTop;
    con.classList.toggle('wrap', state.wrap);
    const match = matcher();
    const tr = (state.data && state.data.traces) || {};
    if (state.stream === PPO_KEY) {
      const rows = ppoRows();
      const vis = rows.filter((r) => !match || match(PPO_COLS.map(([k]) => (r[k] == null ? '' : String(r[k]))).join(' ')));
      const { key, dir } = state.sort;
      vis.sort((a, b) => {
        const x = a[key], y = b[key];
        if (x == null && y == null) return 0;
        if (x == null) return 1;
        if (y == null) return -1;
        return (typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y))) * dir;
      });
      const fmtCell = (k, v) => {
        if (v == null) return '—';
        switch (k) {
          case 'dec': return fmtInt(v);
          case 'dec_s': return fx(v, 0);
          case 'lr': return fexp(v);
          case 'kl': return fx(v, 5);
          case 'vf': case 'ent': case 'clip': return fx(v, 4);
          case 'pfsp_wr': return fx(v, 3);
          case 'opt_s': return fx(v, 2);
          default: return esc(v);
        }
      };
      con.innerHTML = rows.length ? `<table class="ppo"><thead><tr>${PPO_COLS.map(([k, l]) => `<th scope="col" data-sort="${k}" aria-sort="${key === k ? (dir > 0 ? 'ascending' : 'descending') : 'none'}">${l}</th>`).join('')}</tr></thead><tbody>${
        vis.map((r) => `<tr>${PPO_COLS.map(([k]) => (k === 'cell'
          ? `<td>${esc(r.cell)}</td>`
          : `<td class="${r[k] == null ? 'na' : ''}">${fmtCell(k, r[k])}</td>`)).join('')}</tr>`).join('')
      }</tbody></table>` : '<div class="empty">no structured ppo rows in the feed yet</div>';
      visibleCopy = [PPO_COLS.map(([, l]) => l).join('\t')].concat(vis.map((r) => PPO_COLS.map(([k]) => (r[k] == null ? '' : r[k])).join('\t'))).join('\n');
      $('#log-count').textContent = `${vis.length} / ${rows.length}`;
      $('#console-src').textContent = 'phase2.recent_ppo_rows · tap a header to sort';
    } else {
      const s = tr[state.stream] || {};
      const lines = Array.isArray(s.lines) ? s.lines : [];
      const out = [];
      const copy = [];
      lines.forEach((l, i) => {
        const line = String(l);
        if (match && !match(line)) return;
        const k = classify(line);
        out.push(`<div class="ln${k ? ' k-' + k : ''}"><span class="no">${i + 1}</span><span class="gl" aria-hidden="true"></span><span class="tx">${hl(line) || ' '}</span></div>`);
        copy.push(line);
      });
      const emptyMsg = !lines.length ? 'no lines in this stream yet' : 'no lines match the filter';
      con.innerHTML = out.length ? out.join('') : `<div class="empty">${emptyMsg}</div>`;
      visibleCopy = copy.join('\n');
      $('#log-count').textContent = `${out.length} / ${lines.length}`;
      $('#console-src').textContent = `traces.${state.stream}${s.label ? ' · ' + String(s.label).toLowerCase() : ''}`;
    }
    if (state.follow || opts.toBottom) con.scrollTop = con.scrollHeight;
    else con.scrollTop = prevTop;
  }

  function copyVisible() {
    const btn = $('#btn-copy');
    const done = (ok) => { btn.textContent = ok ? `copied ${visibleCopy ? visibleCopy.split('\n').length : 0}` : 'copy failed'; setTimeout(() => { btn.textContent = 'copy'; }, 1800); };
    if (navigator.clipboard && window.isSecureContext) navigator.clipboard.writeText(visibleCopy).then(() => done(true), () => done(fallbackCopy()));
    else done(fallbackCopy());
  }
  function fallbackCopy() {
    try {
      const ta = document.createElement('textarea');
      ta.value = visibleCopy; ta.setAttribute('readonly', ''); ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return ok;
    } catch (e) { return false; }
  }

  /* ---------- archive table ---------- */
  const ARCH_AX = { lo: -60, hi: 130, ticks: [-50, 0, 50, 100] };
  const ax = (v) => ((v - ARCH_AX.lo) / (ARCH_AX.hi - ARCH_AX.lo)) * 100;

  function ciBar(r) {
    const grid = ARCH_AX.ticks.map((t) => `<i class="ax-t${t === 0 ? ' z' : ''}" style="left:${ax(t).toFixed(2)}%"></i>`).join('');
    if (num(r.elo) == null) return `<span class="cib">${grid}</span>`;
    const has = Array.isArray(r.ci);
    const excl = has && (r.ci[0] > 0 || r.ci[1] < 0);
    const kind = !has ? 'nci' : excl ? 'fill' : 'hollow';
    const span = has ? `<i class="ci-l" style="left:${ax(r.ci[0]).toFixed(2)}%;width:${(ax(r.ci[1]) - ax(r.ci[0])).toFixed(2)}%"></i>` : '';
    return `<span class="cib">${grid}${span}<i class="pt k-${kind}" style="left:${ax(r.elo).toFixed(2)}%"></i></span>`;
  }

  const VERDICT = {
    promoted: { g: '✓', label: 'promoted' },
    negative: { g: '✕', label: 'negative' },
    null: { g: '○', label: 'null' },
    active: { g: '●', label: 'active' },
    pass: { g: '✓', label: 'gate pass' },
    yardstick: { g: '◇', label: 'eval-only' },
  };
  const verdictBadge = (v) => `<span class="vd vd-${v}"><span aria-hidden="true">${VERDICT[v].g}</span>${VERDICT[v].label}</span>`;

  function feedDetails(kind) {
    const d = state.data || {};
    const rows = [];
    const ci = (c) => (Array.isArray(c) ? ` [${signed(c[0])}, ${signed(c[1])}]` : '');
    if (kind === 'phase1') {
      const h = (d.phase1 && d.phase1.h2h_512c) || {};
      Object.keys(h).forEach((k) => {
        const v = h[k] || {};
        const n = (num(v.wins) || 0) + (num(v.losses) || 0);
        rows.push([k.replace(/_vs_/g, ' vs '), `${signed(num(v.elo))}${ci(v.elo_ci95)}${n ? ` · ${v.wins}/${n}` : ''}${num(v.censored) != null ? ` · ${v.censored} cens` : ''}`]);
      });
    } else if (kind === 'phase2') {
      const s = (d.phase2 && d.phase2.summary) || {};
      const h = s.h2h_512c || s.h2h || {};
      Object.keys(h).forEach((k) => {
        const v = h[k] || {};
        rows.push([k.replace(/_vs_/g, ' vs '), `${signed(num(v.elo))}${ci(v.elo_ci95)}${num(v.censored) != null ? ` · ${v.censored} cens` : ''}`]);
      });
      const b = s.brier || {};
      const bk = Object.keys(b).filter((k) => num((b[k] || {}).brier) != null);
      if (bk.length) rows.push(['u700 brier', bk.map((k) => `${k} ${b[k].brier.toFixed(4)}`).join(' · ')]);
      if (num(s.interaction) != null) rows.push(['interaction (M50 − M25) − (S50 − S25)', `${signed(s.interaction)} · bt point estimates, no ci`]);
    }
    return rows;
  }

  function archRow(r) {
    const id = r.key.replace(/\s+/g, '-');
    const open = state.open.has(id);
    const det = (r.details || []).concat(r.feed ? feedDetails(r.feed) : []);
    const result = num(r.elo) != null
      ? `<span class="elo">${signed(r.elo)}</span>${Array.isArray(r.ci) ? `<span class="ci">[${signed(r.ci[0])}, ${signed(r.ci[1])}]</span>` : ''}<span class="vs">${esc(r.vs)}${r.wr ? ` · ${esc(r.wr)}` : ''}</span>`
      : `<span class="headline">${esc(r.headline || '—')}</span>`;
    return `
      <details class="ar ar-${r.verdict}" data-id="${id}" role="listitem"${open ? ' open' : ''}>
        <summary>
          <span class="c-stage"><b>${esc(r.key)}</b><a class="issue" href="${REPO}${r.issue}" target="_blank" rel="noopener">#${r.issue}</a><span class="when">${esc(r.when)}</span><span class="recipe">${esc(r.recipe)}</span></span>
          <span class="c-res">${result}</span>
          <span class="c-bar">${ciBar(r)}</span>
          <span class="c-brier">${r.brier ? `<b>${esc(r.brier)}</b>${r.brierSub ? `<small>${esc(r.brierSub)}</small>` : ''}` : '<span class="dim">—</span>'}<span class="lbl">brier</span></span>
          <span class="c-cu">${r.cu !== '' ? `<b>${esc(r.cu)}</b>${r.cuSub ? `<small>${esc(r.cuSub)}</small>` : ''}` : '<span class="dim">—</span>'}<span class="lbl">cu</span></span>
          <span class="c-vd">${verdictBadge(r.verdict)}</span>
        </summary>
        <div class="ar-det">${det.length ? `<dl>${det.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join('')}</dl>` : '<p class="dim">no further receipts in the feed</p>'}${r.feed ? `<p class="src">rows below the line come from <span class="mono">${esc(r.feed)}</span> in the live feed</p>` : ''}</div>
      </details>`;
  }

  /* ---------- tick 2 eval receipts ---------- */
  const PP_AX = { lo: -2, hi: 22, ticks: [0, 3, 10, 20], gate: 3 };
  const pax = (v) => ((v - PP_AX.lo) / (PP_AX.hi - PP_AX.lo)) * 100;
  const fpp = (v, d = 2) => (num(v) == null ? '—' : signed(v, d));
  const fpc = (v, d = 1) => (num(v) == null ? '—' : (v * 100).toFixed(d) + '%');
  const ciPp = (c, d = 2) => (Array.isArray(c) ? `[${signed(c[0], d)}, ${signed(c[1], d)}]` : '');
  const ciPc = (c, d = 1) => (Array.isArray(c) ? `[${(c[0] * 100).toFixed(d)}, ${(c[1] * 100).toFixed(d)}]` : '');

  function ppBar(v, ci) {
    const grid = PP_AX.ticks.map((t) => `<i class="ax-t${t === 0 ? ' z' : ''}${t === PP_AX.gate ? ' gate' : ''}" style="left:${pax(t).toFixed(2)}%"></i>`).join('');
    if (num(v) == null) return `<span class="cib">${grid}</span>`;
    if (v < PP_AX.lo || v > PP_AX.hi) {
      const left = v < PP_AX.lo;
      return `<span class="cib">${grid}<span class="off ${left ? 'l' : 'r'}">${left ? '◂ ' : ''}${fpp(v, 1)} pp off-axis${left ? '' : ' ▸'}</span></span>`;
    }
    const has = Array.isArray(ci);
    const kind = !has ? 'nci' : (ci[0] > 0 || ci[1] < 0) ? 'fill' : 'hollow';
    const span = has ? `<i class="ci-l" style="left:${pax(Math.max(PP_AX.lo, ci[0])).toFixed(2)}%;width:${(pax(Math.min(PP_AX.hi, ci[1])) - pax(Math.max(PP_AX.lo, ci[0]))).toFixed(2)}%"></i>` : '';
    return `<span class="cib">${grid}${span}<i class="pt k-${kind}" style="left:${pax(v).toFixed(2)}%"></i></span>`;
  }

  function t2Row(o) {
    const open = state.open.has(o.id);
    return `
      <details class="ar ar-${o.verdict}${o.yard ? ' ar-yard' : ''}" data-id="${esc(o.id)}" role="listitem"${open ? ' open' : ''}>
        <summary>
          <span class="c-stage"><b>${esc(o.name)}</b>${o.tag ? `<span class="ytag">${esc(o.tag)}</span>` : ''}<a class="issue" href="${REPO}${o.issue || 43}" target="_blank" rel="noopener">#${o.issue || 43}</a><span class="when">${esc(o.when)}</span><span class="recipe">${esc(o.recipe)}</span></span>
          <span class="c-res">${o.res}</span>
          <span class="c-bar">${o.bar}</span>
          <span class="c-brier">${o.mirror}<span class="lbl">mirror</span></span>
          <span class="c-cu">${o.cens}<span class="lbl">cens · abort</span></span>
          <span class="c-vd">${verdictBadge(o.verdict)}</span>
        </summary>
        <div class="ar-det">${o.chart || ''}${o.det.length ? `<dl>${o.det.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join('')}</dl>` : '<p class="dim">no further receipts in the feed</p>'}<p class="src">from <span class="mono">${esc(o.src)}</span> in the live feed · measurement</p></div>
      </details>`;
  }

  function e1Row(key, g) {
    const id = 't2-' + key;
    const name = key === 'colab' ? 'e1 · colab' : 'e1 · local';
    if (!g || !g.gate) {
      return t2Row({ id, name, when: 'field exploiter', recipe: g ? `status ${g.status || 'unknown'}` : 'no receipt in the feed yet', verdict: 'null', res: '<span class="headline">awaiting gate</span>', bar: ppBar(null), mirror: '<span class="dim">—</span>', cens: '<span class="dim">—</span>', det: [], src: `tick2_e1_gates.${key}` });
    }
    const G = g.gate, T = g.train || {};
    const cens = G.censored || {}, ab = G.aborts || {};
    const abTot = counts(Object.values(ab));
    const pass = G.gate_pass === true;
    const verdict = pass ? 'pass' : G.futility_stop ? 'negative' : 'null';
    const host = String(g.host || '').toLowerCase().replace('local rtx 3080', 'local 3080');
    return t2Row({
      id, name,
      when: `field exploiter · ${host}`,
      recipe: `from stage 2e u1100 · vs frozen greedy tick 1 u80 · trained to u${T.update || '—'} · ${fmtM(T.total_decisions)} dec · 1,024c paired seat-swapped`,
      verdict,
      res: `<span class="elo">${fpp(G.e1_field_gain_pp)}<small> pp</small></span><span class="ci">${ciPp(G.e1_field_gain_ci95_pp)}</span><span class="vs">field gain vs parent u1100 · gate ≥ +${num(G.min_parent_gain_pp) != null ? G.min_parent_gain_pp : 3} pp · worst-case ${fpp(G.worst_case_e1_field_gain_pp)} ${ciPp(G.worst_case_e1_field_gain_ci95_pp)}</span>`,
      bar: ppBar(G.e1_field_gain_pp, G.e1_field_gain_ci95_pp),
      mirror: `<b>${fpc(G.e1_mirror_wr)}</b><small>e1 vs u80 · ${ciPc(G.e1_mirror_wr_ci95)}</small>`,
      cens: `<b>${num(cens.u80_field) != null ? cens.u80_field : '—'} · ${fmtInt(abTot)}</b><small>parent ${num(cens.parent_u80_field) != null ? cens.parent_u80_field : '—'}</small>`,
      det: [
        ['e1 field gain vs u1100', `${fpp(G.e1_field_gain_pp)} pp ${ciPp(G.e1_field_gain_ci95_pp)}`],
        ['worst-case (adverse censor)', `${fpp(G.worst_case_e1_field_gain_pp)} pp ${ciPp(G.worst_case_e1_field_gain_ci95_pp)}`],
        ['mirror gain vs u1100 (diagnostic)', `${fpp(G.e1_mirror_gain_pp)} pp ${ciPp(G.e1_mirror_gain_ci95_pp)}`],
        ['e1 mirror wr vs tick 1 u80', `${fpc(G.e1_mirror_wr)} ${ciPc(G.e1_mirror_wr_ci95)}`],
        ['tick 1 u80 field wr vs e1', `${fpc(G.u80_field_wr, 2)} ${ciPc(G.u80_field_wr_ci95, 2)}`],
        ['tick 1 u80 field wr vs u1100', `${fpc(G.parent_u80_field_wr, 2)} ${ciPc(G.parent_u80_field_wr_ci95, 2)}`],
        ['gate · futility stop', `${pass ? 'pass' : 'fail'} · ${G.futility_stop ? 'stopped' : 'no'}`],
        ['censored · aborts', `vs e1 ${num(cens.u80_field) != null ? cens.u80_field : '—'} · vs parent ${num(cens.parent_u80_field) != null ? cens.parent_u80_field : '—'} · ${fmtInt(abTot)} aborts`],
        ['training', `u${T.update || '—'} · ${fmtInt(T.total_decisions)} dec · ${num(T.wall_seconds) != null ? (T.wall_seconds / 3600).toFixed(1) + 'h' : '—'} · ${num(T.retries) != null ? T.retries : '—'} retries`],
        ['completed', String(G.completed_utc || '—')],
      ],
      src: `tick2_e1_gates.${key}`,
    });
  }

  function yardRow(y) {
    const id = 't2-ditto52';
    if (!y || !y.panels) {
      return t2Row({ id, name: 'ditto 5.2', tag: 'eval-only yardstick', yard: true, when: 'unsealed baseline', recipe: 'no receipt in the feed yet', verdict: 'yardstick', res: '<span class="headline">—</span>', bar: ppBar(null), mirror: '<span class="dim">—</span>', cens: '<span class="dim">—</span>', det: [], src: 'unsealed_ditto52_yardstick' });
    }
    const P = y.panels;
    const dm = P.direct_mirror_512c || {};
    const f52 = P.field_70_30_vs_ditto52_512c || {};
    const fu9 = P.field_70_30_vs_u900_1024c || {};
    const ho = P.heldout_26_vs_u900_512c || {};
    const en = P.energy_probe_dup || {};
    const sumObj = (o) => (o && typeof o === 'object' ? Object.keys(o).reduce((s, k) => s + (num(o[k]) || 0), 0) : num(o));
    const fieldTxt = (p) => (p && num(p.delta_pp) != null ? `${fpp(p.delta_pp, 1)} pp ${ciPp(p.delta_ci95_pp, 1)} · u80 ${fpc(p.u80_mean_score)} vs 5.2 ${fpc(p.reference_mean_score)}` : '—');
    const eTxt = (e) => (e ? `u80 ${fpc(e.u80_greedy_cond_err)} vs 5.2 ${fpc(e.ditto52_greedy_cond_err)} · ${e.n_obs} obs / ${e.n_games} games` : '—');
    const eU = en.u80;
    return t2Row({
      id, name: 'ditto 5.2', tag: 'eval-only yardstick', yard: true,
      when: 'unsealed · never a training opponent',
      recipe: `tick 1 u80 vs ditto 5.2 · mirror ${dm.clusters || '—'}c / ${fmtInt(dm.games)}g · 70/30 field ${f52.clusters || '—'}c · dup-energy probe ${eU ? eU.games + 'g' : '—'}`,
      verdict: 'yardstick',
      res: `<span class="elo">${fpp(f52.delta_pp, 1)}<small> pp</small></span><span class="ci">${ciPp(f52.delta_ci95_pp, 1)}</span><span class="vs">70/30 field score · u80 ${fpc(f52.u80_mean_score)} vs ditto 5.2 ${fpc(f52.reference_mean_score)}${eU ? ` · dup-energy greedy error u80 ${fpc(eU.u80_greedy_cond_err, 0)} vs 5.2 ${fpc(eU.ditto52_greedy_cond_err, 0)}` : ''}</span>`,
      bar: ppBar(f52.delta_pp, f52.delta_ci95_pp),
      mirror: `<b>${fpc(dm.u80_wr, 2)}</b><small>u80 vs 5.2 · ${num(dm.sim_elo) != null ? signed(dm.sim_elo, 0) + ' sim elo' : ''}</small>`,
      cens: `<b>${num(dm.censored) != null ? dm.censored : '—'} · ${num(dm.aborts) != null ? dm.aborts : '—'}</b><small>field ${sumObj(f52.censored) != null ? sumObj(f52.censored) : '—'} · ${sumObj(f52.aborts) != null ? sumObj(f52.aborts) : '—'}</small>`,
      det: [
        ['role', String(y.role || 'eval-only yardstick')],
        ['mirror · u80 wr vs ditto 5.2', `${fpc(dm.u80_wr, 2)} ${ciPc(dm.u80_wr_ci95, 2)} · ${num(dm.sim_elo) != null ? signed(dm.sim_elo, 0) : '—'} sim elo`],
        ['70/30 field · vs ditto 5.2', fieldTxt(f52)],
        ['70/30 field · vs stage 2e u900', fieldTxt(fu9)],
        ['held-out 26 · vs stage 2e u900', fieldTxt(ho)],
        ['dup-energy greedy error · u80 collector', eTxt(en.u80)],
        ['dup-energy greedy error · 5.2 collector', eTxt(en.ditto52)],
        ['dup-energy Δ inferior pick (u80 − 5.2)', eU ? `${fpp(eU.delta_greedy_inferior_pp, 1)} pp ${ciPp(eU.delta_greedy_inferior_ci95_pp, 1)}` : '—'],
        ['contamination', y.eval_only ? 'zero training contamination · eval only' : 'not asserted in receipt'],
        ['completed', String(y.completed_utc || '—')],
      ],
      src: 'unsealed_ditto52_yardstick',
    });
  }

  const gain = (diff, ci) => `${fpp(num(diff) == null ? null : diff * 100)} pp ${ciPp(ci?.map((x) => x * 100))}`.trim();
  const counts = (values) => values.every((n) => num(n) != null)
    ? values.reduce((sum, n) => sum + n, 0) : null;
  const censAbort = (cens, abort) => `${fmtInt(cens)} / ${fmtInt(abort)}`;
  const specU = (label) => String(label || '').replace(/^spec_a_/, '').replace(/^tick1_/, 'tick 1 ');

  function promotionRow(archive) {
    const p = archive.spec_a_promote;
    if (!p) return '';
    const a = p.step_a || {}, b = p.step_b || {}, c = b.contrast || {}, m = a.mirror || {}, h = a.heldout || {};
    const e = archive.spec_a_energy_probe || {}, train = archive.spec_a_train || {};
    const u = specU(p.promoted_checkpoint);
    const u80 = e.tick1_reference?.models?.tick1_u80?.greedy_cond_err;
    const err240 = e.models?.spec_a_u240?.greedy_cond_err;
    const err280 = e.models?.spec_a_u280?.greedy_cond_err;
    const stepB = c.diff > 0 && c.diff_95_ci?.[0] > 0;
    const cens = counts([c.censored_games_a, c.censored_games_b]);
    return t2Row({
      id: 'spec-a-promote', name: `cycle 1 spec-a* · ${u || '—'}`, when: 'promotion',
      recipe: num(train.updates) != null ? `trained to u${train.updates}/${train.target_updates} · ${fmtM(train.total_decisions)} dec` : '',
      verdict: stepB ? 'promoted' : 'null',
      res: `<span class="elo">${gain(c.diff, c.diff_95_ci)}</span><span class="vs">held-out vs tick 1 u80${u80 != null && err280 != null ? ` · dup-energy greedy error ${fpc(u80)} → ${fpc(err280)}` : ''}</span>`,
      bar: ppBar(c.diff * 100, c.diff_95_ci?.map((x) => x * 100)),
      mirror: `<b>${fpc(m.winrate, 2)}</b><small>step a vs ${esc(specU(p.baseline))}</small>`,
      cens: `<b>${censAbort(cens, b.native_aborts)}</b><small>step b</small>`,
      det: [
        ['step a · mirror vs ' + specU(p.baseline), `${fpc(m.winrate, 2)} ${ciPc(m.winrate_95_ci, 2)} · ${censAbort(m.censored_games, m.native_aborts)} cens/abort`],
        ['step a · held-out vs ' + specU(p.baseline), `${gain(h.diff, h.diff_95_ci)} · ${censAbort(counts([h.censored_games_a, h.censored_games_b]), a.native_aborts)} cens/abort`],
        ['step b · held-out vs tick 1 u80', `${gain(c.diff, c.diff_95_ci)} · ${fmtInt(b.family_wins)}/${fmtInt(b.heldout_families)} families improved · ${censAbort(cens, b.native_aborts)} cens/abort`],
        ...(e.games ? [
          ['duplicate-energy probe', `${e.games} games · ${e.n_obs} dup obs / ${e.n_games} games with dup obs`],
          ['greedy error given duplicate choice · u240 → u280', `${fpc(err240, 2)} → ${fpc(err280, 2)}`],
          ['paired δ p(inferior) · u280 − u240', gain(e.paired_delta_p_inf?.mean, e.paired_delta_p_inf?.ci95)],
          ['paired δ greedy inferior pick · u280 − u240', gain(e.paired_delta_greedy_inf?.mean, e.paired_delta_greedy_inf?.ci95)],
        ] : []),
      ],
      src: 'tick2_archive · promotion, training and energy probe',
    });
  }

  function scalingRow(scaling) {
    const milestones = scaling?.milestones || [];
    if (!milestones.length) return '';
    const last = milestones[milestones.length - 1];
    const field = last.field_70_30_vs_ditto52 || {}, mirror = last.direct_mirror_vs_ditto52 || {};
    const panel = (p) => `${fpc(p?.winrate, 2)} ${ciPc(p?.winrate_95_ci, 2)} · ${censAbort(p?.censored_games, p?.native_aborts)} cens/abort`;
    return t2Row({
      id: 'spec-a-scaling', name: 'cycle 1 · scaling vs ditto 5.2', when: 'eval-only',
      recipe: milestones.map((r) => specU(r.label)).join(' → '), verdict: 'yardstick',
      res: `<span class="elo">${fpc(field.winrate, 2)}</span><span class="vs">${esc(specU(last.label))} · 70/30 field ${ciPc(field.winrate_95_ci, 2)}</span>`,
      bar: '', mirror: `<b>${fpc(mirror.winrate, 2)}</b><small>${ciPc(mirror.winrate_95_ci, 2)}</small>`,
      cens: `<b>${censAbort(field.censored_games, field.native_aborts)}</b><small>field · mirror ${censAbort(mirror.censored_games, mirror.native_aborts)}</small>`,
      det: milestones.flatMap((r) => [
        [`${specU(r.label)} · 70/30 field`, panel(r.field_70_30_vs_ditto52)],
        [`${specU(r.label)} · mirror`, panel(r.direct_mirror_vs_ditto52)],
      ]),
      src: 'tick2_archive.spec_a_scaling_52',
      chart: scalingChart(milestones),
    });
  }

  function scalingChart(rows) {
    const x = (i) => 44 + 290 * i / Math.max(1, rows.length - 1);
    const y = (v) => 146 - 132 * v;
    const series = [['field_70_30_vs_ditto52', '70/30 field'], ['direct_mirror_vs_ditto52', 'mirror']];
    const lines = series.map(([key, label], i) => {
      const style = RUN_STYLES[i];
      const points = rows.flatMap((r, j) => num(r[key]?.winrate) == null ? [] : [[x(j), y(r[key].winrate)]]);
      const path = points.map(([px, py], j) => `${j ? 'L' : 'M'}${px.toFixed(1)} ${py.toFixed(1)}`).join('');
      const last = points.at(-1);
      if (!last) return '';
      return `<path d="${path}" fill="none" stroke="${style.color}" stroke-width="2" stroke-dasharray="${style.dash}"/>
        ${points.map(([px, py]) => shapeSvg(style.shape, style.color, px, py, 4)).join('')}
        <text class="receipt-series" x="${last[0] + 12}" y="${last[1] + 4}">${label}</text>`;
    }).join('');
    const grid = [0, 0.5, 1].map((v) => `<line x1="${x(0)}" x2="${x(rows.length - 1)}" y1="${y(v)}" y2="${y(v)}"/>
      <text x="${x(0) - 6}" y="${y(v) + 4}" text-anchor="end">${Math.round(v * 100)}%</text>`).join('');
    const ticks = rows.map((r, i) => `<text x="${x(i)}" y="166" text-anchor="middle">${esc(specU(r.label))}</text>`).join('');
    return `<figure class="receipt-chart"><svg viewBox="0 0 435 174" role="img" aria-label="field and mirror win rates by checkpoint">${grid}${ticks}${lines}</svg></figure>`;
  }

  function e2Rows(gates) {
    return Object.entries(gates || {}).flatMap(([run, entries]) => entries.map((g, i) => {
      const metrics = g.metrics || {};
      const name = run.replace(/^tick\d_/, '').replaceAll('_', ' ');
      const verdict = metrics.gate_pass === true ? 'pass' : metrics.gate_pass === false ? 'negative' : 'yardstick';
      const det = Object.entries(metrics).flatMap(([k, v]) => {
        const label = k.replaceAll('_', ' ');
        if (v && !Array.isArray(v) && typeof v === 'object') {
          return [[label, `${fpc(v.winrate, 2)} ${ciPc(v.winrate_95_ci, 2)} · ${censAbort(v.censored_games, v.native_aborts)} cens/abort`]];
        }
        return [[label, Array.isArray(v) ? v.join(' / ') : String(v)]];
      });
      return t2Row({
        id: `${run}-gate-${i}`, name: `${name} · gate`, when: String(g.completed_utc || '').slice(0, 10),
        issue: run.endsWith('_clean') ? 44 : 43, recipe: 'paired evaluation', verdict,
        res: `<span class="headline">${metrics.gate_pass === true ? 'passed' : 'gate receipt'}</span>`,
        bar: '', mirror: '', cens: '', det, src: 'tick2_archive.e2_gates',
      });
    }));
  }

  function earlierRows(d) {
    const rows = [];
    const t = d.tick1_eval;
    if (t) {
      rows.push({
        key: 'tick 1 · u80', issue: 43, verdict: t.promoted ? 'promoted' : 'negative',
        when: 'hammers specialist', recipe: `${fmtM(t.train?.total_decisions)} dec · paired field and held-out eval`,
        headline: `${gain(t.heldout?.paired_delta_uniform_family, t.heldout?.paired_delta_uniform_family_95_ci)} held-out`,
        brier: fx(t.calibration?.brier, 4), cu: '',
        details: [
          ['70/30 field vs stage 2e', gain(t.field?.paired_delta_live_weighted, t.field?.paired_delta_live_weighted_95_ci)],
          ['held-out vs stage 2e', gain(t.heldout?.paired_delta_uniform_family, t.heldout?.paired_delta_uniform_family_95_ci)],
          ['value calibration', t.calibration?.pass ? 'pass' : 'gate failed'],
        ],
      });
    }
    const panels = d.stage2e_eval || [];
    if (panels.length) {
      const confirmed = panels.find((r) => r.panel === 'confirm_u1100_vs_u1000_512c') || panels[0];
      rows.push({
        key: 'stage 2e', issue: 42, verdict: 'promoted', when: 'generalist scale-up',
        recipe: 'u775 → u1100 · paired checkpoint eval',
        elo: confirmed.elo, ci: confirmed.elo_ci95, wr: fpc(confirmed.winrate, 2),
        vs: confirmed.panel.replace(/^confirm_/, '').replace(/_\d+c$/, '').replaceAll('_', ' '),
        brier: '', cu: '',
        details: panels.map((r) => [
          r.panel.replaceAll('_', ' '),
          `${fpc(r.winrate, 2)} ${ciPc(r.winrate_95_ci, 2)} · ${signed(r.elo)} elo · ${censAbort(r.censored, r.aborts)} cens/abort`,
        ]),
      });
    }
    return rows;
  }

  function renderArchive() {
    const d = state.data || {};
    const archive = d.tick2_archive || {};
    const gates = d.tick2_e1_gates || {};
    const extras = earlierRows(d);
    const snapshot = JSON.stringify([archive, gates, d.unsealed_ditto52_yardstick, extras, d.phase1, d.phase2?.summary]);
    if (snapshot === state.archiveSnapshot) return;
    state.archiveSnapshot = snapshot;
    const t2Rows = [
      ...e2Rows(archive.e2_gates),
      promotionRow(archive), scalingRow(archive.spec_a_scaling_52),
      gates.colab?.gate && e1Row('colab', gates.colab),
      gates.local?.gate && e1Row('local', gates.local),
      d.unsealed_ditto52_yardstick?.panels && yardRow(d.unsealed_ditto52_yardstick),
    ].filter(Boolean);
    const stages = extras.concat(ARCHIVE);
    const newestGate = Object.keys(archive.e2_gates || {}).at(-1);
    const start = newestGate ? newestGate.replace(/^tick\d_/, '').replaceAll('_', ' ') + ' gate'
      : archive.spec_a_promote ? `cycle 1 spec-a* ${specU(archive.spec_a_promote.promoted_checkpoint)}`
        : t2Rows.length ? 'tick 2' : stages[0].key;
    $('#h-archive').innerHTML = `<span class="arch-title">archive</span><span class="arch-span">${esc(start)} → phase 0</span><span class="arch-count">${stages.length + t2Rows.length} receipts</span><span class="tag">measurement</span>`;
    const t2head = `<div class="ar-head" aria-hidden="true"><span>receipt</span><span>field or held-out · 95% ci</span><span class="h-bar">${PP_AX.ticks.map((t) => `<span class="${t === PP_AX.gate ? 'gate-l' : ''}" style="left:${pax(t)}%">${t === PP_AX.gate ? '+3 gate' : t}</span>`).join('')}</span><span>mirror</span><span>cens / abort</span><span>verdict</span></div>`;
    $('#arch-t2').innerHTML = t2Rows.length ? t2head + t2Rows.join('') : '';
    const head = `<div class="ar-head" aria-hidden="true"><span>stage</span><span>paired eval · 95% ci</span><span class="h-bar">${ARCH_AX.ticks.map((t) => `<span style="left:${ax(t)}%">${t}</span>`).join('')}</span><span>brier</span><span>cu</span><span>verdict</span></div>`;
    $('#arch').innerHTML = head + stages.map(archRow).join('');
  }

  function renderFoot() {
    $('#foot').innerHTML = `<span>build <b>${esc(BUILD.hash || 'dev')}</b> · ${esc(BUILD.utc || '—')}</span><span>feed <b>gist · ditto6.json</b> · 30s</span><span>ditto 6 · pure self-play</span>`;
  }

  /* ---------- render all ---------- */
  function renderAll() {
    renderStatus();
    renderRun();
    renderSys(state.data);
    renderCurves();
    renderStreamTabs();
    renderChips();
    renderLogs();
    renderArchive();
  }

  /* ---------- events ---------- */
  function bind() {
    $('#btn-pause').addEventListener('click', () => {
      state.paused = !state.paused;
      $('#btn-pause').setAttribute('aria-pressed', state.paused);
      $('#btn-pause').setAttribute('aria-label', state.paused ? 'resume auto-refresh' : 'pause auto-refresh');
      if (state.paused) schedule(); else load('unpause');
      renderStatus();
    });
    $('#btn-refresh').addEventListener('click', () => load('manual'));
    $('#btn-reload').addEventListener('click', () => location.reload());

    const ema = $('#ema');
    ema.value = state.ema;
    $('#ema-out').textContent = state.ema.toFixed(2);
    ema.addEventListener('input', () => { state.ema = +ema.value; $('#ema-out').textContent = state.ema.toFixed(2); renderCurves(); });
    ema.addEventListener('change', savePrefs);
    $('#ema-reset').addEventListener('click', () => { state.ema = 0.6; ema.value = 0.6; $('#ema-out').textContent = '0.60'; savePrefs(); renderCurves(); });

    const panels = $('#panels');
    panels.addEventListener('pointermove', onPanelPointer);
    panels.addEventListener('pointerdown', onPanelPointer);
    panels.addEventListener('pointerleave', (e) => { if (e.pointerType === 'mouse') { state.hoverX = null; paintHover(); } });
    const diag = $('#diag');
    const onPh = (e) => { if (e.target.closest('#ph-svg')) onPhasePointer(e); };
    diag.addEventListener('pointermove', onPh);
    diag.addEventListener('pointerdown', onPh);
    diag.addEventListener('pointerleave', (e) => { if (e.pointerType === 'mouse') { PH.hover = null; paintPhaseHover(); } });

    const onToggle = (e) => {
      const d = e.target;
      if (!d || !d.dataset || !d.dataset.id) return;
      if (d.open) state.open.add(d.dataset.id); else state.open.delete(d.dataset.id);
    };
    $('#arch').addEventListener('toggle', onToggle, true);
    $('#arch-t2').addEventListener('toggle', onToggle, true);

    $('#run-switch').addEventListener('click', (e) => {
      const button = e.target.closest('[data-run]');
      if (!button) return;
      state.runId = button.dataset.run;
      state.hoverX = null;
      PH.hover = null;
      if (state.stream !== 'publisher' && state.stream !== PPO_KEY && state.data?.traces?.[state.runId]) {
        state.stream = state.runId;
        savePrefs();
      }
      renderRun();
      renderCurves();
      renderStreamTabs();
      renderLogs({ toBottom: true });
    });
    $('#curve-focus').addEventListener('click', () => {
      state.focusRun = !state.focusRun;
      state.hoverX = null;
      renderCurves();
    });
    const setX = (m) => { state.xMode = m; state.hoverX = null; savePrefs(); renderCurves(); };
    $('#x-u').addEventListener('click', () => setX('u'));
    $('#x-dec').addEventListener('click', () => setX('dec'));

    $('#stream-tabs').addEventListener('click', (e) => {
      const b = e.target.closest('[data-stream]');
      if (!b) return;
      state.stream = b.dataset.stream;
      savePrefs();
      renderStreamTabs();
      renderLogs({ toBottom: true });
    });
    let ft = null;
    $('#log-filter').addEventListener('input', (e) => {
      clearTimeout(ft);
      ft = setTimeout(() => { state.filter = e.target.value; renderChips(); renderLogs(); }, 80);
    });
    $('#log-chips').addEventListener('click', (e) => {
      const b = e.target.closest('[data-q]');
      if (!b) return;
      state.filter = state.filter === b.dataset.q ? '' : b.dataset.q;
      $('#log-filter').value = state.filter;
      renderChips();
      renderLogs();
    });
    const wrapBtn = $('#btn-wrap'), followBtn = $('#btn-follow');
    wrapBtn.setAttribute('aria-pressed', state.wrap);
    followBtn.setAttribute('aria-pressed', state.follow);
    wrapBtn.addEventListener('click', () => { state.wrap = !state.wrap; wrapBtn.setAttribute('aria-pressed', state.wrap); savePrefs(); renderLogs(); });
    followBtn.addEventListener('click', () => { state.follow = !state.follow; followBtn.setAttribute('aria-pressed', state.follow); savePrefs(); if (state.follow) renderLogs({ toBottom: true }); });
    $('#btn-copy').addEventListener('click', copyVisible);
    $('#console').addEventListener('click', (e) => {
      const th = e.target.closest('th[data-sort]');
      if (!th) return;
      const k = th.dataset.sort;
      state.sort = state.sort.key === k ? { key: k, dir: -state.sort.dir } : { key: k, dir: k === 'cell' || k === 'pfsp_opp' ? 1 : -1 };
      renderLogs();
    });

    document.addEventListener('visibilitychange', onResume);
    window.addEventListener('pageshow', (e) => { if (e.persisted) onResume(); });
    window.addEventListener('online', () => load('online'));
    window.addEventListener('focus', () => { if (Date.now() - state.lastTry > REFRESH_MS) load('focus'); });
    let rt = null;
    const onResize = () => { clearTimeout(rt); rt = setTimeout(renderCurves, 120); };
    if (typeof ResizeObserver === 'function') { const ro = new ResizeObserver(onResize); ro.observe(panels); ro.observe(diag); }
    else window.addEventListener('resize', onResize);
    setInterval(renderStatus, 1000);
  }

  function init() {
    buildPanels();
    renderFoot();
    bind();
    renderAll();
    load('init');
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
