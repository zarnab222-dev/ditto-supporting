(function () {
  "use strict";

  var GIST_ID = "5c2302e5cf4352e241641c2c5c6ec2c7";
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

  function renderCurveChart(curveObj, opts) {
    opts = opts || {};
    var el = $(opts.chartId || "curve-chart");
    var chipsEl = $(opts.chipsId || "curve-chips");
    var badgeEl = $(opts.badgeId || "curve-badge");
    var chipPrefix = opts.chipPrefix || "s2826";
    if (!el || !chipsEl) return;

    var pts = (curveObj && Array.isArray(curveObj.points)) ? curveObj.points : [];
    var ref = opts.refOverride || ((curveObj && curveObj.v3_1b_ref) ? curveObj.v3_1b_ref : null);
    if (badgeEl) {
      var doneN = pts.filter(function (p) { return p.status === "complete"; }).length;
      var runN = pts.filter(function (p) { return p.status === "running"; }).length;
      var totN = (curveObj && curveObj.total_milestones) ? curveObj.total_milestones : Math.max(5, pts.length);
      badgeEl.textContent = doneN + " / " + totN + " complete" + (runN ? " · " + runN + " in flight" : "");
    }

    var W = 720, H = 240;
    var pad = { l: 42, r: 44, t: 18, b: 30 };
    var pw = W - pad.l - pad.r;
    var ph = H - pad.t - pad.b;
    var maxM = pts.reduce(function (a, p) { return Math.max(a, p.m || 0); }, 0);
    var xMin = 0;
    var xMax = opts.maxX ? Math.max(opts.minXMax || 1050, Math.min(opts.maxX, Math.ceil((maxM + 125) / 250) * 250 + 50)) : 1050;
    var yMin = 0, yMax = 75;
    var sx = function (m) { return pad.l + ((m - xMin) / (xMax - xMin)) * pw; };
    var sy = function (y) { return pad.t + (1 - (y - yMin) / (yMax - yMin)) * ph; };

    var svg = ['<svg viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="xMidYMid meet">'];

    [0, 25, 50, 75].forEach(function (yv) {
      var y = sy(yv).toFixed(1);
      svg.push('<line x1="' + pad.l + '" y1="' + y + '" x2="' + (W - pad.r) + '" y2="' + y + '" class="' + (yv === 50 ? "ref-50" : "grid-line") + '"/>');
      svg.push('<text x="' + (pad.l - 7) + '" y="' + (sy(yv) + 3.5).toFixed(1) + '" text-anchor="end" class="axis-lbl">' + yv + '%</text>');
    });
    var xTicks = xMax <= 1100 ? [125, 250, 500, 750, 1000]
      : (xMax <= 2100 ? [250, 500, 1000, 1500, 2000] : [500, 1000, 2000, 3000, 4000]);
    xTicks.filter(function (xv) { return xv <= xMax; }).forEach(function (xv) {
      var x = sx(xv).toFixed(1);
      svg.push('<line x1="' + x + '" y1="' + pad.t + '" x2="' + x + '" y2="' + (H - pad.b) + '" class="grid-line"/>');
      svg.push('<text x="' + x + '" y="' + (H - 10) + '" text-anchor="middle" class="axis-lbl">' + (xv >= 1000 ? (xv / 1000).toFixed(xv % 1000 === 0 ? 1 : 1) + "B" : xv + "M") + '</text>');
    });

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
      chipsEl.innerHTML = '<div class="m-chip">waiting for first 62.5M CPU FP32 milestone receipt…</div>';
      return;
    }

    var showPts = pts.length > 8 ? pts.slice(-8) : pts;
    chipsEl.innerHTML = showPts.map(function (p) {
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
        '<div class="m-chip-head"><strong>' + esc(chipPrefix) + ' · ' + esc(p.label) + '</strong><span>' + esc(p.status) + ' · ' + cens + 'c/' + ab + 'a</span></div>' +
        rows + '</div>';
    }).join("");
  }

  function renderCompareSpark(elId, rows1, rows2, key, fmtVal) {
    var el = $(elId);
    if (!el) return;
    var p1 = (Array.isArray(rows1) ? rows1 : []).filter(function (r) { return typeof r[key] === "number"; });
    var p2 = (Array.isArray(rows2) ? rows2 : []).filter(function (r) { return typeof r[key] === "number"; });
    var all = p1.concat(p2);
    if (!all.length) {
      el.innerHTML = '<div class="m-chip">collecting training points…</div>';
      return;
    }

    var W = 440, H = 150;
    var pad = { l: 44, r: 22, t: 14, b: 24 };
    var pw = W - pad.l - pad.r;
    var ph = H - pad.t - pad.b;

    var minEp = Math.min.apply(null, all.map(function (r) { return r.ep; }));
    var maxEp = Math.max.apply(null, all.map(function (r) { return r.ep; }));
    if (maxEp <= minEp) maxEp = minEp + 10;

    var vals = all.map(function (r) { return r[key]; });
    var mn = Math.min.apply(null, vals);
    var mx = Math.max.apply(null, vals);
    if (mx === mn) { mn -= 0.5; mx += 0.5; }
    var span = mx - mn;
    mn -= span * 0.12;
    mx += span * 0.12;

    var sx = function (ep) { return pad.l + ((ep - minEp) / (maxEp - minEp)) * pw; };
    var sy = function (v) { return pad.t + (1 - (v - mn) / (mx - mn)) * ph; };

    var svg = [
      '<svg viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="xMidYMid meet">',
      '<line x1="' + pad.l + '" y1="' + pad.t + '" x2="' + (W - pad.r) + '" y2="' + pad.t + '" class="grid-line"/>',
      '<line x1="' + pad.l + '" y1="' + (pad.t + ph / 2).toFixed(1) + '" x2="' + (W - pad.r) + '" y2="' + (pad.t + ph / 2).toFixed(1) + '" class="grid-line"/>',
      '<line x1="' + pad.l + '" y1="' + (H - pad.b) + '" x2="' + (W - pad.r) + '" y2="' + (H - pad.b) + '" class="grid-line"/>',
      '<text x="' + (pad.l - 6) + '" y="' + (pad.t + 4) + '" text-anchor="end" class="axis-lbl">' + esc(fmtVal(mx)) + '</text>',
      '<text x="' + (pad.l - 6) + '" y="' + (pad.t + ph / 2 + 3.5).toFixed(1) + '" text-anchor="end" class="axis-lbl">' + esc(fmtVal((mx + mn) / 2)) + '</text>',
      '<text x="' + (pad.l - 6) + '" y="' + (H - pad.b + 3) + '" text-anchor="end" class="axis-lbl">' + esc(fmtVal(mn)) + '</text>',
      '<text x="' + pad.l + '" y="' + (H - 6) + '" text-anchor="start" class="axis-lbl">ep ' + minEp + '</text>',
      '<text x="' + (W - pad.r) + '" y="' + (H - 6) + '" text-anchor="end" class="axis-lbl">ep ' + maxEp + '</text>'
    ];

    if (p1.length >= 2) {
      var d1 = p1.map(function (r, i) { return (i ? "L" : "M") + sx(r.ep).toFixed(1) + "," + sy(r[key]).toFixed(1); }).join(" ");
      svg.push('<path d="' + d1 + '" class="s-ho-line"/>');
    }
    if (p1.length >= 1) {
      var l1 = p1[p1.length - 1];
      svg.push('<circle cx="' + sx(l1.ep).toFixed(1) + '" cy="' + sy(l1[key]).toFixed(1) + '" r="4" class="s-ho-dot"/>');
    }

    if (p2.length >= 2) {
      var d2 = p2.map(function (r, i) { return (i ? "L" : "M") + sx(r.ep).toFixed(1) + "," + sy(r[key]).toFixed(1); }).join(" ");
      svg.push('<path d="' + d2 + '" class="s-rg-line"/>');
    }
    if (p2.length >= 1) {
      var l2 = p2[p2.length - 1];
      var x2 = sx(l2.ep), y2 = sy(l2[key]);
      svg.push('<rect x="' + (x2 - 3.8).toFixed(1) + '" y="' + (y2 - 3.8).toFixed(1) + '" width="7.6" height="7.6" class="s-rg-dot"/>');
    }

    svg.push("</svg>");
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
    var s1 = data.current_run || {};
    var s2 = data.colab_seed2 || {};
    var l1 = s1.latest || {};
    var l2 = s2.latest || {};
    var g1 = s1.gpu || {};
    var g2 = s2.gpu || {};

    var ageM = ageMinutes(data.updated_utc);
    var isFresh = ageM <= STALE_MIN;
    var s1Live = s1.status === "training" || s1.status === "completed";
    var s2Live = s2.status === "training" || s2.status === "completed";
    var anyLive = s1Live || s2Live;

    var dot = $("hb-dot");
    var hbText = $("hb-text");
    if (dot && hbText) {
      var activeCount = (s1.status === "training" ? 1 : 0) + (s2.status === "training" ? 1 : 0);
      dot.className = "dot " + (isFresh && activeCount > 0 ? "live" : (isFresh && anyLive ? "" : "warn"));
      hbText.textContent = !isFresh
        ? "stale · " + agoLabel(data.updated_utc)
        : (activeCount === 2 ? "2 seeds training · " : activeCount === 1 ? "1 seed training · " : "completed · ") + agoLabel(data.updated_utc);
    }

    renderHistory(data.history);

    var staleBanner = $("stale-banner");
    var liveContent = $("live-content");
    if (!isFresh || !anyLive) {
      if (staleBanner) {
        staleBanner.hidden = false;
        $("stale-title").textContent = !isFresh ? "live panel blanked (telemetry stale)" : "no active training runs";
        $("stale-msg").textContent = !isFresh
          ? "last telemetry heartbeat was " + agoLabel(data.updated_utc) + " (threshold " + STALE_MIN + "m). current cards are blanked so stale metrics are never mistaken for live state; audited Ditto 7.0 history remains below."
          : "no active runs right now. audited Ditto 7.0 history remains below.";
      }
      if (liveContent) liveContent.hidden = true;
      return;
    }

    if (staleBanner) staleBanner.hidden = true;
    if (liveContent) liveContent.hidden = false;

    if (s1.arch) $("run-arch").textContent = s1.arch;

    // Slot 1 (Local RTX 3080)
    if (s1.seed && $("s1-title")) $("s1-title").textContent = s1.seed;
    if (s1.eyebrow && $("s1-eyebrow")) $("s1-eyebrow").textContent = s1.eyebrow;
    var s1Short = s1.short_name || s1.seed || "local 3080";
    var lgEls = document.querySelectorAll(".s1-lg-name");
    for (var i = 0; i < lgEls.length; i++) { lgEls[i].textContent = s1Short; }
    var p1 = typeof s1.progress_pct === "number" ? s1.progress_pct : 0;
    $("s1-pct").textContent = p1.toFixed(1) + "%";
    $("s1-eta").textContent = s1.status === "completed" ? "completed" : ("ETA " + (s1.eta || "—"));
    $("s1-fill").style.width = Math.min(100, Math.max(0, p1)) + "%";
    $("s1-prog").setAttribute("aria-valuenow", String(Math.round(p1)));
    $("s1-status").textContent = s1.status || "—";
    $("s1-ep").textContent = (s1.epoch || 0).toLocaleString("en-US") + " / " + (s1.target_epochs || 3814).toLocaleString("en-US");
    $("s1-dec").textContent = fmtDec(s1.decisions) + " / " + fmtDec(s1.target_decisions);
    $("s1-ckpts").textContent = String(s1.checkpoints_saved != null ? s1.checkpoints_saved : "—");
    $("s1-restarts").textContent = String(s1.restarts != null ? s1.restarts : 0);

    $("s1-sps").textContent = typeof l1.sps === "number" ? l1.sps.toFixed(1) + "k SPS" : "—";
    $("s1-up").textContent = "uptime " + (s1.uptime || "—");
    $("s1-prizes").textContent = typeof l1.prizes === "number" ? l1.prizes.toFixed(2) + " pr" : "—";
    $("s1-spwin").textContent =
      "sp win " + (typeof l1.sp_win === "number" ? l1.sp_win.toFixed(1) + "%" : "—") +
      (typeof l1.peak_prizes === "number" ? " · pk " + l1.peak_prizes.toFixed(2) : "");
    $("s1-ent").textContent = typeof l1.ent === "number" ? "ent " + l1.ent.toFixed(3) : "—";
    $("s1-loss").textContent =
      "val " + (typeof l1.val === "number" ? l1.val.toFixed(3) : "—") +
      " · kl " + (typeof l1.kl === "number" ? l1.kl.toFixed(3) : "—");
    var vram1 = typeof g1.vram_used_mib === "number" ? (g1.vram_used_mib / 1024).toFixed(2) + " GiB" : "—";
    $("s1-gpu").textContent = typeof g1.util_pct === "number" ? g1.util_pct + "% · " + vram1 : "—";
    $("s1-gpu-sub").textContent =
      (typeof g1.temp_c === "number" ? g1.temp_c + "°C · " + g1.power_w + "W" : "") +
      " · curve " + String(s1.curve_task_state || "—").toLowerCase();

    // Seed 2 (Colab H100/A100 Option A)
    if (s2.seed && $("s2-title")) $("s2-title").textContent = s2.seed;
    if ($("s2-eyebrow")) {
      $("s2-eyebrow").textContent = "seed 2 · colab 4.0b lo-ppo · " + (typeof s2.rate_cu_hr === "number" && s2.rate_cu_hr > 0 ? s2.rate_cu_hr.toFixed(2) + " cu/hr" : "h100→a100");
    }
    var p2 = typeof s2.progress_pct === "number" ? s2.progress_pct : 0;
    $("s2-pct").textContent = s2.epoch ? p2.toFixed(1) + "%" : (s2.status || "—");
    $("s2-eta").textContent = s2.status === "completed" ? "completed" : (s2.eta ? "ETA " + s2.eta : (s2.seed2_phase || "standby"));
    $("s2-fill").style.width = Math.min(100, Math.max(0, p2)) + "%";
    $("s2-prog").setAttribute("aria-valuenow", String(Math.round(p2)));
    $("s2-status").textContent = s2.status || s2.seed2_phase || "—";
    $("s2-ep").textContent = s2.epoch ? s2.epoch.toLocaleString("en-US") + " / " + (s2.target_epochs || 61035).toLocaleString("en-US") : "—";
    $("s2-dec").textContent = s2.decisions ? fmtDec(s2.decisions) + " / " + fmtDec(s2.target_decisions) : "—";
    var ck2 = s2.checkpoints_saved != null ? s2.checkpoints_saved + " synced" : "—";
    if (typeof s2.checkpoints_remote === "number" && s2.checkpoints_remote > 0) {
      ck2 = s2.checkpoints_saved + "/" + s2.checkpoints_remote;
    }
    $("s2-ckpts").textContent = ck2;
    $("s2-cap").textContent = s2.wall_cap_hours
      ? (s2.wall_cap_hours + "h (~" + Math.round(s2.wall_cap_hours * (s2.rate_cu_hr || 9.59)) + " CU)")
      : ("CU only (cap " + (s2.cu_cap || 120) + ")");

    $("s2-sps").textContent = typeof l2.sps === "number" ? l2.sps.toFixed(1) + "k SPS" : "—";
    $("s2-up").textContent = s2.uptime ? "uptime " + s2.uptime : "watchdog " + String(s2.watchdog_state || "—").toLowerCase();
    $("s2-prizes").textContent = typeof l2.prizes === "number" ? l2.prizes.toFixed(2) + " pr" : "—";
    $("s2-spwin").textContent =
      "sp win " + (typeof l2.sp_win === "number" ? l2.sp_win.toFixed(1) + "%" : "—") +
      (typeof l2.peak_prizes === "number" ? " · pk " + l2.peak_prizes.toFixed(2) : "");
    $("s2-ent").textContent = typeof l2.ent === "number" ? "ent " + l2.ent.toFixed(3) : "—";
    $("s2-loss").textContent =
      "val " + (typeof l2.val === "number" ? l2.val.toFixed(3) : "—") +
      " · kl " + (typeof l2.kl === "number" ? l2.kl.toFixed(3) : "—");
    $("s2-gpu").textContent = (g2.util_pct != null ? g2.util_pct + "% · " : "") + (g2.vram_str || (s2.status === "probing" ? "probing H100→A100" : "H100 / A100"));
    $("s2-cu").textContent =
      (typeof s2.balance_cu === "number" ? s2.balance_cu.toFixed(1) + " CU bal" : "—") +
      (typeof s2.rate_cu_hr === "number" ? " · " + s2.rate_cu_hr.toFixed(2) + "/hr" : "") +
      (typeof s2.cu_cap === "number" ? " (cap " + s2.cu_cap.toFixed(0) + ")" : "");

    // Scaling curves: live local s3026 1.0B (overlaid on s2826 1.0B hollow ref) + Colab s2926 4.0B
    var baseCurve = data.s2826_1b_curve || null;
    var s1Ref = { heldout: [], rogues: [], hammerpult: [] };
    ((baseCurve && baseCurve.points) || []).forEach(function (p) {
      if (p.status !== "complete") return;
      if (p.heldout && typeof p.heldout.wr === "number") s1Ref.heldout.push([p.m, p.heldout.wr]);
      if (p.rogues && typeof p.rogues.wr === "number") s1Ref.rogues.push([p.m, p.rogues.wr]);
      if (p.hammerpult && typeof p.hammerpult.wr === "number") s1Ref.hammerpult.push([p.m, p.hammerpult.wr]);
    });
    renderCurveChart(s1.curve_vs_champion, {
      chartId: "curve-chart",
      chipsId: "curve-chips",
      badgeId: "curve-badge",
      chipPrefix: s1Short,
      refOverride: s1Ref.heldout.length ? s1Ref : null,
    });
    renderCurveChart(s2.curve_vs_champion, {
      chartId: "curve2-chart",
      chipsId: "curve2-chips",
      badgeId: "curve2-badge",
      chipPrefix: "s2926",
      refOverride: s1Ref,
      maxX: 4100,
      minXMax: 1050,
    });

    // Side-by-side single-metric sparklines
    renderCompareSpark("spark-prizes", s1.series, s2.series, "prizes", function (v) { return v.toFixed(2); });
    $("sp1-badge").textContent =
      "● " + (typeof l1.prizes === "number" ? l1.prizes.toFixed(2) : "—") +
      " · ■ " + (typeof l2.prizes === "number" ? l2.prizes.toFixed(2) : "—");

    renderCompareSpark("spark-ent", s1.series, s2.series, "ent", function (v) { return v.toFixed(2); });
    $("sp2-badge").textContent =
      "● " + (typeof l1.ent === "number" ? l1.ent.toFixed(3) : "—") +
      " · ■ " + (typeof l2.ent === "number" ? l2.ent.toFixed(3) : "—");

    renderCompareSpark("spark-spwin", s1.series, s2.series, "sp_win", function (v) { return v.toFixed(0) + "%"; });
    $("sp3-badge").textContent =
      "● " + (typeof l1.sp_win === "number" ? l1.sp_win.toFixed(1) + "%" : "—") +
      " · ■ " + (typeof l2.sp_win === "number" ? l2.sp_win.toFixed(1) + "%" : "—");

    renderCompareSpark("spark-sps", s1.series, s2.series, "sps", function (v) { return v.toFixed(0) + "k"; });
    $("sp4-badge").textContent =
      "● " + (typeof l1.sps === "number" ? l1.sps.toFixed(1) + "k" : "—") +
      " · ■ " + (typeof l2.sps === "number" ? l2.sps.toFixed(1) + "k" : "—");

    // Plain-English readout
    var s2Pts = (s2.curve_vs_champion && s2.curve_vs_champion.points) || [];
    var latestS2 = s2Pts.length ? s2Pts[s2Pts.length - 1] : null;
    var curveTxt = latestS2 && latestS2.heldout
      ? "Latest s2926 CPU FP32 simulation (" + latestS2.label + " " + latestS2.status + " vs v3 1.4B): " +
        latestS2.heldout.wr.toFixed(1) + "% Held-Out, " +
        (latestS2.hammerpult ? latestS2.hammerpult.wr.toFixed(1) + "% Hammerpult" : "Hammerpult pending") + ", " +
        (latestS2.rogues ? latestS2.rogues.wr.toFixed(1) + "% Rogues." : "Rogues pending.")
      : "Waiting for intermediate CPU FP32 simulation receipts vs v3 1.4B.";

    var abTxt = "";
    if (s1.h2h_vs_off && s1.h2h_vs_off.heldout) {
      var h = s1.h2h_vs_off;
      abTxt = " Causal A/B (s2626 LO-PPO=ON vs OFF): " +
        h.heldout.wr.toFixed(1) + "% HO, " +
        (h.hammerpult ? h.hammerpult.wr.toFixed(1) + "% HP" : "HP pending") + ", " +
        (h.rogues ? h.rogues.wr.toFixed(1) + "% RG." : "RG pending.");
    }

    var s2Txt = s2.status === "training" && l2.sps
      ? " Colab A100 (s2926 · 4.0B LO-PPO) is at " + p2.toFixed(1) + "% (" + fmtDec(s2.decisions) + " / " + fmtDec(s2.target_decisions) + " dec, " + l2.sps.toFixed(1) + "k SPS — ~" + (l1.sps ? (l2.sps / l1.sps).toFixed(1) + "×" : "2.7×") + " faster than 3080, " + (l2.prizes || 0).toFixed(2) + " prizes, " + (s2.balance_cu || 0).toFixed(1) + " CU bal)."
      : " Colab A100 (s2926) is " + (s2.status || "standby") + ".";

    $("readout-body").textContent =
      "Measurement: Local RTX 3080 (" + s1Short + ") is at " + p1.toFixed(1) + "% (" + fmtDec(s1.decisions) + " / " + fmtDec(s1.target_decisions) + " dec, " +
      (l1.sps ? l1.sps.toFixed(1) + "k SPS" : "—") + ", " + (l1.prizes ? l1.prizes.toFixed(2) + " prizes" : "—") + ", " +
      (s1.restarts || 0) + " restarts)." + abTxt + s2Txt + " " + curveTxt + " Live Ranked champion remains v3 1.4B.";

    $("foot-sync").textContent = "gist synced " + agoLabel(data.updated_utc) + " · polling every 30s";
  }

  function fetchJson(url) {
    return fetch(url, { cache: "no-store" }).then(function (r) {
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
