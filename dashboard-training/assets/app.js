(function () {
  "use strict";

  var GIST_ID = "5ed601b0816b7f3a5fa5ff536b476f75";
  var GIST_FILE = "training_v7.json";
  var GIST_URL = "https://gist.githubusercontent.com/zarnab222-dev/" + GIST_ID + "/raw/" + GIST_FILE;
  var GIST_API_URL = "https://api.github.com/gists/" + GIST_ID;
  var POLL_MS = 30000;
  var STALE_MIN = 15;
  var API_COOLDOWN_MS = 120000;
  var lastGoodData = null;
  var lastPinnedUrl = null;
  var lastApiCheckMs = 0;
  var $ = function (id) { return document.getElementById(id); };

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" })[c];
    });
  }

  function fmtDec(n) {
    if (typeof n !== "number" || !isFinite(n)) return "—";
    if (n >= 1e9) return (n / 1e9).toFixed(2) + "B";
    if (n >= 1e6) return (n / 1e6).toFixed(1) + "M";
    if (n >= 1e3) return (n / 1e3).toFixed(1) + "k";
    return String(Math.round(n));
  }

  function ageMinutes(iso) {
    var t = Date.parse(iso);
    if (!t) return Infinity;
    return Math.max(0, (Date.now() - t) / 60000);
  }

  function agoLabel(iso) {
    var m = ageMinutes(iso);
    if (!isFinite(m)) return "unknown";
    if (m < 1) return "just now";
    if (m < 60) return Math.round(m) + "m ago";
    return (m / 60).toFixed(1) + "h ago";
  }

  // Theme toggle
  (function initTheme() {
    var btn = $("theme-btn");
    if (!btn) return;
    try {
      var saved = localStorage.getItem("ditto-training-theme");
      if (saved === "light" || saved === "dark") {
        document.documentElement.setAttribute("data-theme", saved);
      }
    } catch (_) {}
    btn.addEventListener("click", function () {
      var cur = document.documentElement.getAttribute("data-theme");
      var prefersDark = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
      var isDark = cur ? cur === "dark" : prefersDark;
      var next = isDark ? "light" : "dark";
      document.documentElement.setAttribute("data-theme", next);
      try { localStorage.setItem("ditto-training-theme", next); } catch (_) {}
    });
  })();

  function renderCurveChart(curveObj) {
    var el = $("curve-chart");
    var chipsEl = $("curve-chips");
    var badgeEl = $("curve-badge");
    if (!el || !chipsEl) return;

    var pts = (curveObj && Array.isArray(curveObj.points)) ? curveObj.points : [];
    var ref = (curveObj && curveObj.v3_1b_ref) ? curveObj.v3_1b_ref : null;
    if (badgeEl) {
      var doneN = pts.filter(function (p) { return p.status === "complete"; }).length;
      badgeEl.textContent = doneN + " / 5 milestones complete";
    }

    var W = 720, H = 250;
    var pad = { l: 42, r: 24, t: 18, b: 30 };
    var pw = W - pad.l - pad.r;
    var ph = H - pad.t - pad.b;
    var xMin = 0, xMax = 1050;
    var yMin = 0, yMax = 75;
    var sx = function (m) { return pad.l + ((m - xMin) / (xMax - xMin)) * pw; };
    var sy = function (y) { return pad.t + (1 - (y - yMin) / (yMax - yMin)) * ph; };

    var svg = ['<svg viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="xMidYMid meet">'];

    // Gridlines
    [0, 25, 50, 75].forEach(function (yv) {
      var y = sy(yv).toFixed(1);
      svg.push('<line x1="' + pad.l + '" y1="' + y + '" x2="' + (W - pad.r) + '" y2="' + y + '" class="' + (yv === 50 ? "ref-50" : "grid-line") + '"/>');
      svg.push('<text x="' + (pad.l - 7) + '" y="' + (sy(yv) + 3.5).toFixed(1) + '" text-anchor="end" class="axis-lbl">' + yv + '%</text>');
    });
    [125, 250, 500, 750, 1000].forEach(function (xv) {
      var x = sx(xv).toFixed(1);
      svg.push('<line x1="' + x + '" y1="' + pad.t + '" x2="' + x + '" y2="' + (H - pad.b) + '" class="grid-line"/>');
      svg.push('<text x="' + x + '" y="' + (H - 10) + '" text-anchor="middle" class="axis-lbl">' + (xv === 1000 ? "1.0B" : xv + "M") + '</text>');
    });

    // Reference v3 L=4 1.0B curves (hollow)
    if (ref) {
      [["heldout", "circle"], ["rogues", "rect"], ["hammerpult", "tri"]].forEach(function (pair) {
        var arr = ref[pair[0]];
        if (!Array.isArray(arr) || !arr.length) return;
        var d = arr.map(function (xy, i) {
          return (i ? "L" : "M") + sx(xy[0]).toFixed(1) + "," + sy(xy[1]).toFixed(1);
        }).join(" ");
        svg.push('<path d="' + d + '" class="s-ref-line"/>');
        arr.forEach(function (xy) {
          var cx = sx(xy[0]), cy = sy(xy[1]);
          if (pair[1] === "circle") {
            svg.push('<circle cx="' + cx.toFixed(1) + '" cy="' + cy.toFixed(1) + '" r="3" class="s-ref-dot"/>');
          } else if (pair[1] === "rect") {
            svg.push('<rect x="' + (cx - 2.8).toFixed(1) + '" y="' + (cy - 2.8).toFixed(1) + '" width="5.6" height="5.6" class="s-ref-dot"/>');
          } else {
            svg.push('<polygon points="' + cx.toFixed(1) + ',' + (cy - 3.4).toFixed(1) + ' ' + (cx + 3.2).toFixed(1) + ',' + (cy + 2.8).toFixed(1) + ' ' + (cx - 3.2).toFixed(1) + ',' + (cy + 2.8).toFixed(1) + '" class="s-ref-dot"/>');
          }
        });
      });
    }

    // Live v5-Med curves
    var seriesDefs = [
      { key: "heldout", lineCls: "s-ho-line", dotCls: "s-ho-dot", shape: "circle", strokeVar: "var(--blue)" },
      { key: "rogues", lineCls: "s-rg-line", dotCls: "s-rg-dot", shape: "rect", strokeVar: "var(--amber)" },
      { key: "hammerpult", lineCls: "s-hp-line", dotCls: "s-hp-dot", shape: "tri", strokeVar: "var(--slate)" },
    ];

    seriesDefs.forEach(function (sd) {
      var valid = pts.filter(function (p) { return p[sd.key] && typeof p[sd.key].wr === "number"; });
      if (valid.length >= 2) {
        var pathD = valid.map(function (p, i) {
          return (i ? "L" : "M") + sx(p.m).toFixed(1) + "," + sy(p[sd.key].wr).toFixed(1);
        }).join(" ");
        svg.push('<path d="' + pathD + '" class="' + sd.lineCls + '"/>');
      }
      valid.forEach(function (p) {
        var s = p[sd.key];
        var cx = sx(p.m), cy = sy(s.wr);
        if (typeof s.lo === "number" && typeof s.hi === "number") {
          svg.push('<line x1="' + cx.toFixed(1) + '" y1="' + sy(s.hi).toFixed(1) + '" x2="' + cx.toFixed(1) + '" y2="' + sy(s.lo).toFixed(1) + '" class="s-ci" stroke="' + sd.strokeVar + '"/>');
        }
        if (sd.shape === "circle") {
          svg.push('<circle cx="' + cx.toFixed(1) + '" cy="' + cy.toFixed(1) + '" r="4.4" class="' + sd.dotCls + '"/>');
        } else if (sd.shape === "rect") {
          svg.push('<rect x="' + (cx - 4).toFixed(1) + '" y="' + (cy - 4).toFixed(1) + '" width="8" height="8" class="' + sd.dotCls + '"/>');
        } else {
          svg.push('<polygon points="' + cx.toFixed(1) + ',' + (cy - 4.8).toFixed(1) + ' ' + (cx + 4.4).toFixed(1) + ',' + (cy + 3.8).toFixed(1) + ' ' + (cx - 4.4).toFixed(1) + ',' + (cy + 3.8).toFixed(1) + '" class="' + sd.dotCls + '"/>');
        }
        if (p === valid[valid.length - 1]) {
          svg.push('<text x="' + (cx + 8).toFixed(1) + '" y="' + (cy + 3.5).toFixed(1) + '" class="pt-lbl">' + s.wr.toFixed(1) + '%</text>');
        }
      });
    });

    svg.push("</svg>");
    el.innerHTML = svg.join("");

    if (!pts.length) {
      chipsEl.innerHTML = '<div class="m-chip">waiting for first 125M CPU FP32 milestone receipt…</div>';
      return;
    }

    chipsEl.innerHTML = pts.map(function (p) {
      var rows = [
        ["Held-Out ●", p.heldout],
        ["40 Rogues ■", p.rogues],
        ["Hammerpult ▲", p.hammerpult],
      ].map(function (pair) {
        var d = pair[1];
        if (!d) return '<div class="m-row"><span>' + pair[0] + '</span><b>pending</b></div>';
        var ci = (typeof d.lo === "number" && typeof d.hi === "number")
          ? ' [' + d.lo.toFixed(1) + ', ' + d.hi.toFixed(1) + ']' : "";
        return '<div class="m-row"><span>' + pair[0] + '</span><b>' + d.wr.toFixed(1) + '%' + ci + '</b></div>';
      }).join("");
      var cens = ["heldout", "rogues", "hammerpult"].reduce(function (a, k) {
        return a + ((p[k] && p[k].censored) || 0);
      }, 0);
      var ab = ["heldout", "rogues", "hammerpult"].reduce(function (a, k) {
        return a + ((p[k] && p[k].aborts) || 0);
      }, 0);
      return '<div class="m-chip">' +
        '<div class="m-chip-head"><strong>' + esc(p.label) + '</strong><span>' + esc(p.status) + ' · ' + cens + 'c/' + ab + 'a</span></div>' +
        rows + '</div>';
    }).join("");
  }

  function renderDualSpark(elId, rows, k1, k2, fmt1, fmt2) {
    var el = $(elId);
    if (!el) return;
    var pts = (Array.isArray(rows) ? rows : []).filter(function (r) {
      return typeof r[k1] === "number" && typeof r[k2] === "number";
    });
    if (pts.length < 2) {
      el.innerHTML = '<div class="m-chip">collecting training points…</div>';
      return;
    }

    var W = 440, H = 155;
    var pad = { l: 42, r: 44, t: 14, b: 24 };
    var pw = W - pad.l - pad.r;
    var ph = H - pad.t - pad.b;

    var minEp = pts[0].ep, maxEp = pts[pts.length - 1].ep;
    if (maxEp <= minEp) maxEp = minEp + 1;
    var v1 = pts.map(function (r) { return r[k1]; });
    var v2 = pts.map(function (r) { return r[k2]; });
    var min1 = Math.min.apply(null, v1), max1 = Math.max.apply(null, v1);
    var min2 = Math.min.apply(null, v2), max2 = Math.max.apply(null, v2);
    if (max1 === min1) { min1 -= 0.5; max1 += 0.5; }
    if (max2 === min2) { min2 -= 0.5; max2 += 0.5; }
    var p1 = (max1 - min1) * 0.12; min1 -= p1; max1 += p1;
    var p2 = (max2 - min2) * 0.12; min2 -= p2; max2 += p2;

    var sx = function (ep) { return pad.l + ((ep - minEp) / (maxEp - minEp)) * pw; };
    var sy1 = function (v) { return pad.t + (1 - (v - min1) / (max1 - min1)) * ph; };
    var sy2 = function (v) { return pad.t + (1 - (v - min2) / (max2 - min2)) * ph; };

    var d1 = pts.map(function (r, i) { return (i ? "L" : "M") + sx(r.ep).toFixed(1) + "," + sy1(r[k1]).toFixed(1); }).join(" ");
    var d2 = pts.map(function (r, i) { return (i ? "L" : "M") + sx(r.ep).toFixed(1) + "," + sy2(r[k2]).toFixed(1); }).join(" ");
    var last = pts[pts.length - 1];
    var lx = sx(last.ep);

    var svg = [
      '<svg viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="xMidYMid meet">',
      '<line x1="' + pad.l + '" y1="' + pad.t + '" x2="' + (W - pad.r) + '" y2="' + pad.t + '" class="grid-line"/>',
      '<line x1="' + pad.l + '" y1="' + (pad.t + ph / 2).toFixed(1) + '" x2="' + (W - pad.r) + '" y2="' + (pad.t + ph / 2).toFixed(1) + '" class="grid-line"/>',
      '<line x1="' + pad.l + '" y1="' + (H - pad.b) + '" x2="' + (W - pad.r) + '" y2="' + (H - pad.b) + '" class="grid-line"/>',
      '<text x="' + (pad.l - 6) + '" y="' + (pad.t + 4) + '" text-anchor="end" class="axis-lbl">' + esc(fmt1(max1)) + '</text>',
      '<text x="' + (pad.l - 6) + '" y="' + (H - pad.b + 3) + '" text-anchor="end" class="axis-lbl">' + esc(fmt1(min1)) + '</text>',
      '<text x="' + (W - pad.r + 6) + '" y="' + (pad.t + 4) + '" text-anchor="start" class="axis-lbl">' + esc(fmt2(max2)) + '</text>',
      '<text x="' + (W - pad.r + 6) + '" y="' + (H - pad.b + 3) + '" text-anchor="start" class="axis-lbl">' + esc(fmt2(min2)) + '</text>',
      '<text x="' + pad.l + '" y="' + (H - 6) + '" text-anchor="start" class="axis-lbl">ep ' + minEp + '</text>',
      '<text x="' + (W - pad.r) + '" y="' + (H - 6) + '" text-anchor="end" class="axis-lbl">ep ' + maxEp + '</text>',
      '<path d="' + d1 + '" class="s-ho-line"/>',
      '<path d="' + d2 + '" class="s-rg-line"/>',
      '<circle cx="' + lx.toFixed(1) + '" cy="' + sy1(last[k1]).toFixed(1) + '" r="3.8" class="s-ho-dot"/>',
      '<rect x="' + (lx - 3.5).toFixed(1) + '" y="' + (sy2(last[k2]) - 3.5).toFixed(1) + '" width="7" height="7" class="s-rg-dot"/>',
      '</svg>'
    ];
    el.innerHTML = svg.join("");
  }

  function renderHistory(items) {
    var grid = $("history-grid");
    if (!grid) return;
    if (!Array.isArray(items) || !items.length) {
      grid.innerHTML = '<article class="card hist-card">no audited history records yet.</article>';
      return;
    }
    grid.innerHTML = items.map(function (h) {
      var isPass = /pass/i.test(String(h.verdict || ""));
      var glyph = isPass ? "▲ " : "■ ";
      return '<article class="card hist-card">' +
        '<div class="hist-top">' +
          '<div><div class="hist-title">' + esc(h.label) + '</div><div class="hist-wall">' + esc(h.wall) + '</div></div>' +
          '<span class="verdict-pill' + (isPass ? " pass" : "") + '">' + glyph + esc(h.verdict) + '</span>' +
        '</div>' +
        '<div class="hist-pills">' +
          '<span class="score-pill">HO ' + Number(h.vs_champ_ho).toFixed(1) + '%</span>' +
          '<span class="score-pill">HP ' + Number(h.vs_champ_hp).toFixed(1) + '%</span>' +
          '<span class="score-pill">Rogues ' + Number(h.vs_champ_rg).toFixed(1) + '%</span>' +
        '</div>' +
        '<p class="hist-note">' + esc(h.note) + '</p>' +
      '</article>';
    }).join("");
  }

  function render(data) {
    if (!data || typeof data !== "object") return;
    var cur = data.current_run || {};
    var latest = cur.latest || {};
    var gpu = cur.gpu || {};
    var colab = data.colab_seed2 || {};
    var ageM = ageMinutes(data.updated_utc);
    var isFresh = ageM <= STALE_MIN;
    var isLiveOrDone = cur.status === "training" || cur.status === "completed";

    // Heartbeat
    var dot = $("hb-dot");
    var hbText = $("hb-text");
    if (dot && hbText) {
      dot.className = "dot " + (isFresh && cur.status === "training" ? "live" : (isFresh && cur.status === "completed" ? "" : "warn"));
      hbText.textContent = (isFresh ? cur.status : "stale") + " · " + agoLabel(data.updated_utc);
    }

    // Separate history ALWAYS renders
    renderHistory(data.history);

    var staleBanner = $("stale-banner");
    var liveContent = $("live-content");
    if (!isFresh || !isLiveOrDone) {
      if (staleBanner) {
        staleBanner.hidden = false;
        $("stale-title").textContent = !isFresh ? "live panel blanked (telemetry stale)" : "no active training run";
        $("stale-msg").textContent = !isFresh
          ? "last telemetry heartbeat was " + agoLabel(data.updated_utc) + " (threshold " + STALE_MIN + "m). current cards are blanked so stale metrics are never mistaken for live state; audited Ditto 7.0 history remains below."
          : "current run status is '" + (cur.status || "idle") + "'. audited Ditto 7.0 history remains below.";
      }
      if (liveContent) liveContent.hidden = true;
      return;
    }

    if (staleBanner) staleBanner.hidden = true;
    if (liveContent) liveContent.hidden = false;

    // Hero
    $("run-title").textContent = cur.label || "Ditto 7.0";
    $("run-arch").textContent = (cur.arch || "") + (cur.seed ? " · seed " + cur.seed : "");
    var pct = typeof cur.progress_pct === "number" ? cur.progress_pct : 0;
    $("hero-pct").textContent = pct.toFixed(1) + "%";
    $("hero-eta").textContent = cur.status === "completed" ? "completed" : ("ETA " + (cur.eta || "—"));
    $("prog-fill").style.width = Math.min(100, Math.max(0, pct)) + "%";
    $("prog-track").setAttribute("aria-valuenow", String(Math.round(pct)));

    $("m-ep").textContent = (cur.epoch || 0).toLocaleString("en-US") + " / " + (cur.target_epochs || 0).toLocaleString("en-US");
    $("m-dec").textContent = fmtDec(cur.decisions) + " / " + fmtDec(cur.target_decisions);
    $("m-ckpts").textContent = String(cur.checkpoints_saved != null ? cur.checkpoints_saved : "—");
    $("m-restarts").textContent = String(cur.restarts != null ? cur.restarts : 0);
    $("m-curve-state").textContent = String(cur.curve_task_state || "—").toLowerCase();

    // KPIs
    $("k-sps").textContent = typeof latest.sps === "number" ? latest.sps.toFixed(1) + "k SPS" : "—";
    $("k-sps-sub").textContent = "uptime " + (cur.uptime || "—") + " · " + (cur.pool || "");

    $("k-prizes").textContent = typeof latest.prizes === "number" ? latest.prizes.toFixed(2) + " prizes" : "—";
    $("k-prizes-sub").textContent =
      "sp win " + (typeof latest.sp_win === "number" ? latest.sp_win.toFixed(1) + "%" : "—") +
      " · peak " + (typeof latest.peak_prizes === "number" ? latest.peak_prizes.toFixed(2) + " @ ep " + latest.peak_prizes_ep : "—");

    $("k-ent").textContent = typeof latest.ent === "number" ? "ent " + latest.ent.toFixed(3) : "—";
    $("k-ent-sub").textContent =
      "val " + (typeof latest.val === "number" ? latest.val.toFixed(3) : "—") +
      " · kl " + (typeof latest.kl === "number" ? latest.kl.toFixed(3) : "—") +
      " · clip " + (typeof latest.clipfrac === "number" ? latest.clipfrac.toFixed(3) : "—");

    var vramGb = typeof gpu.vram_used_mib === "number" ? (gpu.vram_used_mib / 1024).toFixed(2) + " GiB" : "—";
    $("k-gpu").textContent = typeof gpu.util_pct === "number" ? gpu.util_pct + "% · " + vramGb : (cur.hardware || "—");
    var colabTxt = (colab.seed2_phase ? colab.seed2_phase.replace(/_/g, " ") : "standby") +
      (typeof colab.balance_cu === "number" ? " · " + colab.balance_cu.toFixed(1) + " CU" : "");
    $("k-gpu-sub").textContent =
      (typeof gpu.temp_c === "number" ? gpu.temp_c + "°C · " + gpu.power_w + "W" : "") +
      " · seed 2: " + colabTxt;

    // Curve & sparklines
    renderCurveChart(cur.curve_vs_champion);
    renderDualSpark(
      "spark-gameplay",
      cur.series,
      "prizes",
      "sp_win",
      function (v) { return v.toFixed(2); },
      function (v) { return v.toFixed(0) + "%"; }
    );
    $("sp1-badge").textContent = typeof latest.prizes === "number"
      ? latest.prizes.toFixed(2) + " pr · " + (latest.sp_win || 0).toFixed(1) + "%" : "—";

    renderDualSpark(
      "spark-opt",
      cur.series,
      "ent",
      "sps",
      function (v) { return v.toFixed(2); },
      function (v) { return v.toFixed(1) + "k"; }
    );
    $("sp2-badge").textContent = typeof latest.ent === "number"
      ? "ent " + latest.ent.toFixed(3) + " · " + (latest.sps || 0).toFixed(1) + "k" : "—";

    // Plain-English readout
    var cPts = (cur.curve_vs_champion && cur.curve_vs_champion.points) || [];
    var latestPt = cPts.length ? cPts[cPts.length - 1] : null;
    var curveSentence = latestPt && latestPt.heldout
      ? "Latest CPU FP32 simulation checkpoint (" + latestPt.label + " vs v3 1.4B) scores " +
        latestPt.heldout.wr.toFixed(1) + "% Held-Out, " +
        (latestPt.hammerpult ? latestPt.hammerpult.wr.toFixed(1) + "% Hammerpult" : "Hammerpult pending") + ", and " +
        (latestPt.rogues ? latestPt.rogues.wr.toFixed(1) + "% on 40 Rogues." : "Rogues pending.")
      : "Waiting for the first intermediate CPU FP32 simulation checkpoint against v3 1.4B.";
    $("readout-body").textContent =
      "Measurement: " + (cur.label || "Ditto 7.0") + " is at " + pct.toFixed(1) + "% (" +
      fmtDec(cur.decisions) + " / " + fmtDec(cur.target_decisions) + " decisions, " +
      (cur.restarts || 0) + " restarts) running at " + (latest.sps ? latest.sps.toFixed(1) + "k SPS" : "—") +
      " with " + (latest.prizes ? latest.prizes.toFixed(2) : "—") + " prizes/game and " +
      (latest.ent ? latest.ent.toFixed(3) : "—") + " entropy (ETA " + (cur.eta || "—") + "). " +
      curveSentence + " Live Ranked champion remains v3 1.4B until 1.0B audits clear.";

    $("foot-sync").textContent = "gist synced " + agoLabel(data.updated_utc) + " · polling every 30s";
  }

  function fetchJson(url) {
    return fetch(url, { cache: "no-store" })
      .then(function (r) {
        if (!r.ok) throw new Error("HTTP " + r.status);
        return r.json();
      });
  }

  function fetchFromGistApi() {
    var now = Date.now();
    if (now - lastApiCheckMs < API_COOLDOWN_MS) {
      if (lastPinnedUrl) return fetchJson(lastPinnedUrl);
      return Promise.reject(new Error("gist api cooldown"));
    }
    lastApiCheckMs = now;
    return fetchJson(GIST_API_URL).then(function (meta) {
      var info = meta && meta.files && meta.files[GIST_FILE];
      if (!info) throw new Error("missing " + GIST_FILE);
      if (!info.truncated && typeof info.content === "string" && info.content.length > 0) {
        return JSON.parse(info.content);
      }
      if (info.raw_url) {
        lastPinnedUrl = info.raw_url;
        return fetchJson(info.raw_url);
      }
      throw new Error("no raw_url for " + GIST_FILE);
    });
  }

  function poll() {
    // Omit ?t=<ms> so GitHub Gist's Fastly CDN serves the warm edge object instead of
    // flapping 404 on cold replica misses for newly added files; fall back to the
    // GitHub Gist API (commit-pinned raw_url when truncated) on transient errors.
    fetchJson(GIST_URL)
      .catch(function () { return fetchFromGistApi(); })
      .then(function (data) {
        if (!data || typeof data !== "object") throw new Error("invalid payload");
        lastGoodData = data;
        render(data);
      })
      .catch(function () {
        if (lastGoodData) {
          var foot = $("foot-sync");
          if (foot) foot.textContent = "gist synced " + agoLabel(lastGoodData.updated_utc) + " · retrying…";
          return;
        }
        var dot = $("hb-dot"), hb = $("hb-text");
        if (dot) dot.className = "dot warn";
        if (hb) hb.textContent = "feed unavailable";
      });
  }

  poll();
  setInterval(poll, POLL_MS);
})();
