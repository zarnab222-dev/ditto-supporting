import { ARCH_SPECS, PER_UPDATE } from "./data.js";

// Deutan-safe palette: cobalt (cool, darker, solid, circles) vs solar gold (warm, brighter, squares),
// chalk for annotations, basalt for lookup slabs. Differences always carry luminance + shape + label.
const PALETTE = {
  background: "#070A0F", panel: "#0D131D", med: "#4F8BE8", large: "#F5D04C",
  chalk: "#EDF2F8", lookup: "#2E3746",
};
const MODES = ["side-by-side", "overlay", "exploded", "body-only", "morph"];
const MODE_ALIASES = { anatomy: "exploded", "med-large": "morph" };
const CAMERAS = {
  hero: { yaw: 0.29, pitch: 0.28, zoom: 1 },
  "scale-compare": { yaw: 0.12, pitch: 0.16, zoom: 1.09 },
  "top-proportion": { yaw: 0.27, pitch: 1.09, zoom: 1 },
  "layer-cutaway": { yaw: 0.64, pitch: 0.32, zoom: 1.04 },
};
const SCROLL_CAMERAS = ["hero", "scale-compare", "top-proportion", "layer-cutaway"];
const TOWER_KEYS = ["med", "large"];
const MED = ARCH_SPECS.med;
const LARGE = ARCH_SPECS.large;
const MAX_LAYERS = Math.max(MED.nLayers, LARGE.nLayers);
const MAX_UPDATE = 240;
const VOLUME_PER_MILLION = 1.65;
const WING_PER_UNIT = 0.0007;
const STRATUM_LIFT = 0.5;
const LAYER_LIFT = 0.075;
const SIDE_X = [-2.95, 2.0];
const SIGNAL_COUNT = 40;
const LANES = 8;
const BEVEL = 0.035;
const BEVEL_INNER = 1 - 2 * BEVEL;
const BEVEL_VOLUME = BEVEL_INNER + 2 * BEVEL * (1 + BEVEL_INNER + BEVEL_INNER ** 2) / 3;
const SLOT = { card: 0, attack: 1, front: 2, layers: 6, policy: 6 + 2 * MAX_LAYERS, value: 7 + 2 * MAX_LAYERS };
const AUTO = { hold: 1.4, rise: 3.6 };
const REDUCED_AUTO_T = 0.6;
const FONT = '"IBM Plex Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
const LABEL_SIZES = { sm: [11, 500], md: [12.5, 500], lg: [15, 600] };

const clamp = (value, min = 0, max = 1) => Math.max(min, Math.min(max, value));
const lerp = (a, b, t) => a + (b - a) * t;
const smoothstep = (a, b, x) => {
  const t = clamp((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};
const easeInOutCubic = (t) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);
const fmtM = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : `${Math.round(n / 1e3)}k`);
const fmtInt = (n) => Math.round(n).toLocaleString("en-US");
const fmtStep = (v) => (Math.abs(v - Math.round(v)) < 0.02 ? String(Math.round(v)) : v.toFixed(1));

/* ---------------------------------------------------------------- color */
const hexRgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
const mixRgb = (a, b, t) => a.map((v, i) => lerp(v, b[i], t));
const css = (rgb, alpha = 1) => `rgba(${rgb.map((c) => Math.round(clamp(c) * 255)).join(",")},${clamp(alpha).toFixed(3)})`;
const toLinear = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const toSrgb = (c) => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);
const RGB = Object.fromEntries(Object.entries(PALETTE).map(([key, hex]) => [key, hexRgb(hex)]));

function oklab(rgb) {
  const [r, g, b] = rgb.map(toLinear);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}
function fromOklab([L, A, B]) {
  const l = (L + 0.3963377774 * A + 0.2158037573 * B) ** 3;
  const m = (L - 0.1055613458 * A - 0.0638541728 * B) ** 3;
  const s = (L - 0.0894841775 * A - 1.291485548 * B) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ].map((c) => clamp(toSrgb(clamp(c))));
}
const LAB_MED = oklab(RGB.med);
const LAB_LARGE = oklab(RGB.large);
// Oklab keeps the cobalt -> gold ramp monotonic in lightness and passes near-neutral, never via a hue pair.
const bodyRgb = (s) => (s <= 0 ? RGB.med : s >= 1 ? RGB.large : fromOklab(mixRgb(LAB_MED, LAB_LARGE, s)));
const TONES = {
  chalk: RGB.chalk, dim: mixRgb(RGB.chalk, RGB.background, 0.3), med: mixRgb(RGB.med, RGB.chalk, 0.18),
  large: RGB.large, lookup: mixRgb(RGB.lookup, RGB.chalk, 0.55),
};
const toneRgb = (tone) => (Array.isArray(tone) ? tone : TONES[tone] ?? TONES.chalk);

/* --------------------------------------------------------- architecture */
function layerWeights(d, m) {
  // Pre-norm transformer layer: Q,K,V,O (4d^2 + 4d) + FFN (2md^2 + md + d) + two LayerNorms (4d).
  return { attention: 4 * d * (d + 1), ffn: 2 * m * d * d + m * d + d + 4 * d };
}
const formulaBody = (spec) => {
  const { attention, ffn } = layerWeights(spec.dModel, spec.ffnMult);
  return spec.nLayers * (attention + ffn);
};
const BODY_FIX = [MED.body / formulaBody(MED), LARGE.body / formulaBody(LARGE)];

function layerPresence(k, s) {
  if (k < MED.nLayers) return 1;
  const extra = MAX_LAYERS - MED.nLayers;
  const j = k - MED.nLayers;
  const start = 0.08 + (extra > 1 ? 0.34 * j / (extra - 1) : 0);
  return smoothstep(start, start + 0.58, s);
}

/** Continuous Med -> Large architecture at morph time t in [0, 1] (cubic ease-in-out by default). */
export function morphArchitecture(t = 0, { eased = true } = {}) {
  const tt = clamp(Number(t) || 0);
  const s = eased ? easeInOutCubic(tt) : tt;
  const mix = (key) => lerp(MED[key], LARGE[key], s);
  const d = mix("dModel");
  const m = mix("ffnMult");
  const presence = Array.from({ length: MAX_LAYERS }, (_, k) => layerPresence(k, s));
  const L = presence.reduce((sum, p) => sum + p, 0);
  const fix = lerp(BODY_FIX[0], BODY_FIX[1], s);
  const weights = layerWeights(d, m);
  const attention = weights.attention * fix;
  const ffn = weights.ffn * fix;
  const cardEmb = mix("cardEmb");
  const attackEmb = mix("attackEmb");
  const embeddings = cardEmb + attackEmb;
  const frontend = mix("frontend");
  const valueHead = mix("valueHead");
  const policyHead = mix("policyHead");
  const heads = valueHead + policyHead;
  const body = (attention + ffn) * L;
  const total = embeddings + frontend + body + heads;
  return {
    t: tt, s, d, m, L, presence, nHeads: MED.nHeads, ffnHidden: m * d, cardIdDim: mix("cardIdDim"),
    attention, ffn, layer: attention + ffn, body, embeddings, cardEmb, attackEmb, frontend,
    valueHead, policyHead, heads, total,
    bodyPct: (body / total) * 100, embPct: (embeddings / total) * 100,
    frontendPct: (frontend / total) * 100, headsPct: (heads / total) * 100,
    bodyRatio: body / MED.body, totalRatio: total / MED.total, embRatio: embeddings / MED.embeddings,
    factors: { layers: L / MED.nLayers, width2: (d / MED.dModel) ** 2, mix: (4 + 2 * m) / (4 + 2 * MED.ffnMult) },
  };
}

function layoutTower(arch) {
  const widthRatio = arch.d / MED.dModel;
  const coreWidth = 2.05 * widthRatio;
  const coreDepth = 1.56 * widthRatio;
  const baseWidth = 2.43 * (arch.cardIdDim / MED.cardIdDim) ** 0.45;
  const baseDepth = baseWidth * 0.76;
  const parts = [];
  let top = 0.04;

  function add(kind, params, w, d, gap, extra = {}, baseY = top) {
    const shapeVolume = kind === "value" ? 1 / 6 : BEVEL_VOLUME;
    const h = (Math.max(0, params) / 1e6) * VOLUME_PER_MILLION / (w * d * shapeVolume);
    const part = { kind, w, h, d, dx: 0, dz: 0, y: baseY + h / 2, presence: 1, layer: -1, lift: 0, ...extra };
    parts.push(part);
    top = baseY + h + gap;
    return part;
  }

  add("card", arch.cardEmb, baseWidth, baseDepth, 0.026);
  add("attack", arch.attackEmb, baseWidth, baseDepth, 0.08);
  const frontWidth = Math.max(coreWidth, baseWidth) * 1.045;
  const frontDepth = Math.max(coreDepth, baseDepth) * 1.045;
  const frame = 0.23;
  const frontY = top;
  const frontBack = arch.frontend * frontWidth / (frontWidth + frontDepth - 2 * frame) / 2;
  const dz = (frontDepth - frame) / 2;
  add("frontend", frontBack, frontWidth, frame, 0, { dz, lift: STRATUM_LIFT }, frontY);
  add("frontend", frontBack, frontWidth, frame, 0, { dz: -dz, lift: STRATUM_LIFT }, frontY);
  for (const sign of [-1, 1]) {
    add("frontend", arch.frontend / 2 - frontBack, frame, frontDepth - 2 * frame, 0.19,
      { dx: sign * (frontWidth - frame) / 2, lift: STRATUM_LIFT }, frontY);
  }

  const bodyBottom = top;
  let bodyTop = top;
  let stacked = 0;
  for (let k = 0; k < MAX_LAYERS; k++) {
    const presence = arch.presence[k];
    const lift = 2 * STRATUM_LIFT + stacked * LAYER_LIFT;
    add("attention", arch.attention * presence, coreWidth, coreDepth, 0.014 * presence, { layer: k, presence, lift });
    const ffn = add("ffn", arch.ffn * presence, coreWidth, coreDepth, 0.062 * presence, { layer: k, presence, lift });
    if (presence > 0) bodyTop = ffn.y + ffn.h / 2;
    stacked += presence;
  }
  top += 0.09;
  const crownY = top;
  const crownLift = 3 * STRATUM_LIFT + Math.max(0, stacked - 1) * LAYER_LIFT;
  const policy = add("policy", arch.policyHead, coreWidth * 0.34, coreDepth * 0.49, 0,
    { dx: -coreWidth * 0.34, lift: crownLift }, crownY);
  const value = add("value", arch.valueHead, coreWidth * 0.7, coreDepth * 0.86, 0,
    { dx: coreWidth * 0.22, lift: crownLift }, crownY);
  const wing = arch.ffnHidden * WING_PER_UNIT;
  const crownTop = Math.max(policy.y + policy.h / 2, value.y + value.h * 0.6);
  return {
    arch, parts, coreWidth, coreDepth, baseWidth, baseDepth, frontWidth, frontDepth, wing,
    bodyBottom, bodyTop, bodyCenter: (bodyBottom + bodyTop) / 2, crownTop, height: crownTop, maxLift: crownLift,
    halfWidth: Math.max(frontWidth / 2, coreWidth / 2 + wing, value.dx + value.w / 2), halfDepth: frontDepth / 2,
  };
}

const STATIC = [layoutTower(morphArchitecture(0)), layoutTower(morphArchitecture(1))];

/* ------------------------------------------------------------ telemetry */
// Med tower = the matched Spec-D Med control (same Cycle 4 league and seed, u001–u240)
const ROWS = { med: PER_UPDATE.specDMed, large: PER_UPDATE.specDLarge };
function metricRange(key) {
  const values = [...ROWS.med, ...ROWS.large].filter(({ u }) => u <= MAX_UPDATE).map((row) => row[key]);
  const min = Math.min(...values);
  const max = Math.max(...values);
  return (value) => clamp((value - min) / (max - min));
}
const scaleLoss = metricRange("vf_loss");
const scaleAnchor = metricRange("anc");
const scaleRate = metricRange("decPerSecond");
const rollingLoss = (rows, u, window = 10) => {
  const slice = rows.slice(Math.max(0, u - window), u);
  return slice.reduce((sum, row) => sum + row.vf_loss, 0) / slice.length;
};

const isBody = ({ kind }) => kind === "attention" || kind === "ffn";
const isBase = ({ kind }) => kind === "card" || kind === "attack";
function blockOf(part) {
  if (isBase(part)) return "lookup";
  if (isBody(part)) return `layer${part.layer}`;
  return part.kind;
}

/* ---------------------------------------------------------------- poses */
function towerPose(index, state) {
  const medium = index === 0;
  const keep = 1 - state.morph;
  return {
    index, key: TOWER_KEYS[index],
    x: SIDE_X[index] * (1 - state.overlay) * keep,
    y: medium ? (STATIC[1].bodyCenter - STATIC[0].bodyCenter) * state.overlay * keep : 0,
    t: medium ? state.morphT * state.morph : lerp(1, state.morphT, state.morph),
    fade: medium ? 1 : keep * keep,
    shell: medium ? 0 : state.overlay * keep,
    exploded: state.exploded, bodyOnly: state.bodyOnly,
  };
}

function partPose(part, pose, crisp) {
  const base = isBase(part);
  const edge = base ? Math.max(pose.shell, pose.bodyOnly) : pose.shell;
  const glass = part.kind === "frontend" ? 0.34 : 1;
  const solid = part.presence >= 0.999 ? 1 : smoothstep(0.32, 1, part.presence);
  const wire = part.presence >= 0.999 ? 0 : (1 - solid) * smoothstep(0, 0.06, part.presence);
  const opacity = pose.fade * glass * solid * (1 - 0.89 * pose.shell) * (base ? 1 - 0.995 * pose.bodyOnly : 1);
  const stretch = part.kind === "value" ? lerp(0.88, 1.19, crisp) : 1;
  const span = 1 / Math.sqrt(stretch);
  return {
    part, kind: part.kind, block: blockOf(part),
    x: pose.x + part.dx, y: pose.y + part.y + part.lift * pose.exploded, z: part.dz,
    w: part.w * span, h: part.h * stretch, d: part.d * span,
    opacity, edge, wire: wire * pose.fade, solid, fade: pose.fade, presence: part.presence,
  };
}

function buildModel(state, metrics, stability, phases, time) {
  return TOWER_KEYS.map((key, index) => {
    const pose = towerPose(index, state);
    const arch = morphArchitecture(pose.t);
    const layout = layoutTower(arch);
    const loss = stability[key];
    const crisp = 1 - loss;
    const noise = (Math.sin(time * 13.7 + index * 2.1) + Math.sin(time * 7.31 + 1.3) + Math.sin(time * 23.1 + 2.2)) / 3;
    const flicker = loss * (0.5 + 0.5 * noise);
    const parts = layout.parts.map((part) => partPose(part, pose, crisp));
    const wings = [];
    for (const P of parts) {
      if (P.kind !== "ffn" || P.h <= 1e-4) continue;
      const protrusion = layout.wing * (1 + 0.04 * Math.sin(time * 1.25 + P.part.layer * 0.7));
      for (const sign of [-1, 1]) {
        wings.push({
          ...P, kind: "wing", sign, x: P.x + sign * (P.w / 2 + protrusion / 2), w: protrusion,
          h: P.h * 0.56, d: P.d * 0.62, opacity: P.opacity * 0.3,
        });
      }
    }
    const body = parts.filter((P) => isBody(P) && P.h > 1e-4);
    const crown = [parts[SLOT.policy], parts[SLOT.value]];
    return {
      key, index, pose, arch, layout, stats: metrics[key], loss, crisp, flicker,
      glow: (0.25 + 0.75 * crisp) * (1 - 0.7 * flicker), anchor: scaleAnchor(metrics[key].anc),
      body: bodyRgb(arch.s), parts, wings, phase: phases[index],
      bodySpan: [Math.min(...body.map((P) => P.y - P.h / 2)), Math.max(...body.map((P) => P.y + P.h / 2))],
      crownTop: Math.max(...crown.map((P) => P.y + P.h * 0.6)),
    };
  });
}

/* ------------------------------------------------------------- overlays */
function bracePoints(a, b, normal, depth, half = 12) {
  const points = [];
  for (let i = 0; i <= 2 * half; i++) {
    const u = i / (2 * half);
    const v = u <= 0.5 ? u * 2 : (1 - u) * 2;
    const f = 0.5 * (1 - (1 - Math.min(v / 0.22, 1)) ** 2) + 0.5 * Math.max(0, (v - 0.8) / 0.2) ** 2;
    points.push([0, 1, 2].map((axis) => lerp(a[axis], b[axis], u) + normal[axis] * depth * f));
  }
  return points;
}
const arcHop = (column, layer) => 1 + ((column + layer) % 3);
const columnX = (P, column, spread = 0.86) => P.x + ((column + 0.5) / LANES - 0.5) * P.w * spread;

function addFlow(out, tower, time) {
  const { pose, parts, crisp, arch, phase } = tower;
  const visibility = pose.fade * (1 - pose.shell * 0.6);
  if (visibility < 0.02) return;
  const glowRgb = mixRgb(tower.body, RGB.chalk, 0.45);
  for (const P of parts) {
    if (P.kind !== "attention" || P.solid < 0.02 || P.h < 0.01) continue;
    const layer = P.part.layer;
    const zf = P.z + P.d / 2 + 0.012;
    for (let c = 0; c < arch.nHeads; c++) {
      const dest = (c + arcHop(c, layer)) % arch.nHeads;
      const xa = columnX(P, c);
      const xb = columnX(P, dest);
      const span = Math.abs(dest - c);
      const peak = [(xa + xb) / 2, P.y + P.h / 2 + 0.04 + 0.034 * span, zf + 0.04 + 0.018 * span];
      const ctrl = [2 * peak[0] - (xa + xb) / 2, 2 * peak[1] - P.y, 2 * peak[2] - zf];
      const center = ((phase * 1.7 + c * 0.137 + layer * 0.29) % 1) * 1.3 - 0.15;
      const points = [];
      const alphas = [];
      for (let i = 0; i <= 12; i++) {
        const u = i / 12;
        const a = (1 - u) ** 2;
        const b = 2 * u * (1 - u);
        const q = u * u;
        points.push([a * xa + b * ctrl[0] + q * xb, a * P.y + b * ctrl[1] + q * P.y, a * zf + b * ctrl[2] + q * zf]);
        const intensity = 0.14 + 0.8 * Math.exp(-((u - center) ** 2) / 0.01);
        alphas.push(visibility * P.solid * (0.45 + 0.55 * crisp) * intensity);
      }
      out.glow.push({ points, rgb: glowRgb, alphas, width: 1.35 });
    }
  }

  const card = parts[SLOT.card];
  const attack = parts[SLOT.attack];
  const front = parts[SLOT.front];
  const policy = parts[SLOT.policy];
  const value = parts[SLOT.value];
  const zBase = card.z + card.d / 2 + 0.03;
  const lanes = [];
  for (let lane = 0; lane < LANES; lane++) {
    const waypoints = [
      [columnX(card, lane, 0.8), card.y - card.h / 2 + 0.03, zBase],
      [columnX(card, lane, 0.8), attack.y + attack.h / 2, zBase],
      [pose.x + ((lane + 0.5) / LANES - 0.5) * tower.layout.coreWidth * 0.86, front.y, front.z + front.d / 2 + 0.03],
    ];
    let column = lane;
    for (let k = 0; k < MAX_LAYERS; k++) {
      const att = parts[SLOT.layers + 2 * k];
      const ffn = parts[SLOT.layers + 2 * k + 1];
      if (att.presence < 0.02) continue;
      const zc = att.z + att.d / 2 + 0.03;
      waypoints.push([columnX(att, column), att.y, zc]);
      column = (column + arcHop(column, k)) % LANES;
      waypoints.push([columnX(ffn, column), ffn.y, zc]);
    }
    const head = lane < LANES / 2 ? policy : value;
    waypoints.push([head.x, head.y, head.z + head.d * 0.3]);
    const lengths = [0];
    for (let i = 1; i < waypoints.length; i++) {
      const [a, b] = [waypoints[i - 1], waypoints[i]];
      lengths.push(lengths[i - 1] + Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]));
    }
    lanes.push({ waypoints, lengths, valueBound: head === value });
  }
  const pulseRgb = mixRgb(tower.body, RGB.chalk, 0.55);
  for (let i = 0; i < SIGNAL_COUNT; i++) {
    const lane = lanes[i % LANES];
    const progress = (i / SIGNAL_COUNT + phase + (i % 3) * 0.012) % 1;
    const total = lane.lengths.at(-1);
    const target = progress * total;
    let seg = 1;
    while (seg < lane.lengths.length - 1 && lane.lengths[seg] < target) seg++;
    const a = lane.waypoints[seg - 1];
    const b = lane.waypoints[seg];
    const f = clamp((target - lane.lengths[seg - 1]) / Math.max(1e-6, lane.lengths[seg] - lane.lengths[seg - 1]));
    const sf = f * f * (3 - 2 * f);
    const wobble = (1 - (crisp + tower.anchor) / 2) * 0.05 * Math.sin(i * 2.4 + progress * 10);
    const contention = lane.valueBound ? tower.loss * 0.07 * Math.sin(time * 19 + i * 2.3) * smoothstep(0.82, 1, progress) : 0;
    out.pulses.push({
      pos: [lerp(a[0], b[0], sf) + wobble + contention, lerp(a[1], b[1], f) + contention * 0.6, lerp(a[2], b[2], sf)],
      rgb: pulseRgb, square: i / SIGNAL_COUNT < arch.s, owner: tower.index,
      alpha: visibility * 0.9 * smoothstep(0, 0.04, progress) * (1 - smoothstep(0.95, 1, progress)),
      size: (0.022 + crisp * 0.014) * (1 + (i % 4) * 0.18),
    });
  }
}

function addDimensions(out, tower, alpha, id, hero) {
  if (alpha < 0.01) return;
  const { pose, layout, arch, parts } = tower;
  const side = tower.index === 0 ? -1 : 1;
  const lSide = hero ? -1 : side;
  const fSide = hero ? 1 : side;
  const half = layout.coreWidth / 2;
  const zf = layout.coreDepth / 2;
  const [y0, y1] = tower.bodySpan;
  const xL = pose.x + lSide * (half + layout.wing + 0.3);
  const align = (s) => (s < 0 ? "right" : "left");
  out.chalk.push({ points: bracePoints([xL, y0, 0], [xL, y1, 0], [lSide, 0, 0], 0.13), alpha, width: 1.6 });
  out.labels.push({ id: `${id}-L`, text: `L = ${fmtStep(arch.L)}`, pos: [xL + lSide * 0.22, (y0 + y1) / 2, 0], alpha, align: align(lSide), tone: "chalk", size: "lg" });

  const yd = tower.crownTop + 0.2;
  for (const s of [-1, 1]) out.chalk.push({ points: [[pose.x + s * half, y1, zf], [pose.x + s * half, yd - 0.03, zf]], alpha: alpha * 0.45, width: 1, dash: true });
  out.chalk.push({ points: bracePoints([pose.x - half, yd, zf], [pose.x + half, yd, zf], [0, 1, 0], 0.1), alpha, width: 1.6 });
  out.labels.push({ id: `${id}-d`, text: `d = ${Math.round(arch.d)}`, pos: [pose.x, yd + 0.24, zf], alpha, align: "center", tone: "chalk", size: "lg" });

  const ffn = parts[SLOT.layers + 1];
  const wing = tower.wings.find((W) => W.part === ffn.part && W.sign === fSide);
  if (wing) {
    const yb = wing.y + wing.h / 2 + 0.04;
    const xa = pose.x + fSide * half;
    const xb = pose.x + fSide * (half + wing.w);
    out.chalk.push({ points: bracePoints([xa, yb, zf], [xb, yb, zf], [0, 1, 0], 0.06, 8), alpha, width: 1.4 });
    const xLabel = hero ? xb + fSide * 0.42 : xL + fSide * 0.22;
    const yLabel = yb + 0.06;
    out.chalk.push({ points: [[(xa + xb) / 2, yb + 0.07, zf], [xLabel - fSide * 0.06, yLabel, zf]], alpha: alpha * 0.55, width: 1, dash: true });
    out.labels.push({ id: `${id}-ffn`, text: `ffn ${fmtStep(arch.m)}× · ${fmtInt(arch.ffnHidden)}`, pos: [xLabel, yLabel, zf], alpha, align: align(fSide), tone: "chalk", size: "md" });
  }
}

function addMorphNotes(out, tower, alpha) {
  if (alpha < 0.01) return;
  const { pose, layout, arch, parts } = tower;
  const xr = pose.x + layout.coreWidth / 2 + layout.wing + 0.42;
  const top = tower.crownTop + 0.05;
  const heroTone = mixRgb(tower.body, RGB.chalk, 0.25);
  const f = arch.factors;
  out.labels.push({ id: "morph-eq", text: "active body ∝ L · (4 + 2m) · d²", pos: [xr, top + 0.3, 0], alpha, align: "left", tone: "dim", size: "md" });
  out.labels.push({ id: "morph-body", text: `${fmtM(arch.body)} = ${arch.bodyRatio.toFixed(2)}× Med`, pos: [xr, top, 0], alpha, align: "left", tone: heroTone, size: "lg" });
  out.labels.push({ id: "morph-factors", text: `${f.layers.toFixed(2)} × ${f.width2.toFixed(2)} × ${f.mix.toFixed(2)}`, pos: [xr, top - 0.28, 0], alpha: alpha * 0.9, align: "left", tone: "dim", size: "sm" });
  out.labels.push({ id: "morph-bodypct", text: `body ${arch.bodyPct.toFixed(1)}% of ${fmtM(arch.total)}`, pos: [xr, tower.bodySpan[0] + (tower.bodySpan[1] - tower.bodySpan[0]) * 0.5, 0], alpha, align: "left", tone: heroTone, size: "md" });
  const attack = parts[SLOT.attack];
  const xl = pose.x - layout.halfWidth - 0.38;
  out.chalk.push({ points: [[pose.x - layout.baseWidth / 2 - 0.04, attack.y, 0], [xl + 0.06, attack.y, 0]], alpha: alpha * 0.55, width: 1, dash: true });
  out.labels.push({ id: "morph-lookup", text: `lookup ${fmtM(arch.embeddings)} · ${arch.embPct.toFixed(1)}%`, pos: [xl, attack.y + 0.11, 0], alpha, align: "right", tone: "lookup", size: "md" });
  out.labels.push({ id: "morph-lookup-ratio", text: `${arch.embRatio.toFixed(2)}× Med, mostly dead weight`, pos: [xl, attack.y - 0.13, 0], alpha: alpha * 0.85, align: "right", tone: "dim", size: "sm" });
}

function addStrata(out, tower, alpha) {
  if (alpha < 0.01) return;
  const { pose, layout, arch, parts } = tower;
  const side = tower.index === 0 ? -1 : 1;
  const card = parts[SLOT.card];
  const attack = parts[SLOT.attack];
  const value = parts[SLOT.value];
  const strata = [
    ["lookup", (card.y - card.h / 2 + attack.y + attack.h / 2) / 2, arch.embeddings, arch.embPct, layout.baseWidth / 2],
    ["frontend", parts[SLOT.front].y, arch.frontend, arch.frontendPct, layout.frontWidth / 2],
    ["body", (tower.bodySpan[0] + tower.bodySpan[1]) / 2, arch.body, arch.bodyPct, layout.coreWidth / 2 + layout.wing],
    ["heads", value.y, arch.heads, arch.headsPct, Math.abs(value.x - pose.x) + value.w / 2],
  ];
  const xr = pose.x + side * (layout.halfWidth + 0.32);
  out.chalk.push({ points: [[xr, strata[0][1], 0], [xr, strata[3][1], 0]], alpha: alpha * 0.5, width: 1.1 });
  for (const [name, y, params, pct, edge] of strata) {
    out.chalk.push({ points: [[pose.x + side * (edge + 0.06), y, 0], [xr + side * 0.12, y, 0]], alpha: alpha * 0.7, width: 1, dash: true });
    out.labels.push({ id: `${tower.key}-stratum-${name}`, text: `${name} ${fmtM(params)} · ${pct.toFixed(1)}%`, pos: [xr + side * 0.2, y, 0], alpha, align: side < 0 ? "right" : "left", tone: name === "lookup" ? "lookup" : name === "body" ? tower.key : "chalk", size: "md" });
  }
  out.labels.push({ id: `${tower.key}-stratum-title`, text: tower.key === "med" ? "Med" : "Large", pos: [pose.x, tower.crownTop + 0.3, 0], alpha, align: "center", tone: tower.key, size: "lg" });
}

function buildOverlay(model, state, time) {
  const out = { chalk: [], glow: [], pulses: [], labels: [] };
  const keep = 1 - state.morph;
  const side = clamp(1 - state.overlay - state.exploded) * keep;
  const exploded = state.exploded * keep;
  const [med, large] = model;
  for (const tower of model) addFlow(out, tower, time);
  addDimensions(out, med, side, "med", false);
  addDimensions(out, large, side * large.pose.fade, "large", false);
  if (side > 0.01) {
    const y = Math.max(med.crownTop, large.crownTop) + 0.82;
    out.labels.push({ id: "side-ratio", text: `active body ${(LARGE.body / MED.body).toFixed(2)}× · lookup ${(LARGE.embeddings / MED.embeddings).toFixed(2)}×`, pos: [(med.pose.x + large.pose.x) / 2, y, 0], alpha: side, align: "center", tone: "chalk", size: "md" });
  }
  addDimensions(out, med, state.morph, "hero", true);
  addMorphNotes(out, med, state.morph);
  addStrata(out, med, exploded);
  addStrata(out, large, exploded);
  const overlay = state.overlay * keep;
  if (overlay > 0.01) {
    out.labels.push({ id: "overlay-note", text: `Med inside Large's ghost · body ${(LARGE.body / MED.body).toFixed(2)}×`, pos: [large.pose.x, large.crownTop + 0.4, 0], alpha: overlay, align: "center", tone: "chalk", size: "md" });
  }
  return out;
}

function blockInfo(tower, block, state) {
  const a = tower.arch;
  const hero = tower.index === 0 && state.morph > 0.5;
  const model = hero ? "Med → Large" : tower.index === 0 ? "Med" : "Large";
  const d = Math.round(a.d);
  let part;
  let params;
  let detail;
  if (block === "lookup") {
    part = "lookup embeddings";
    params = a.embeddings;
    detail = `attack ${fmtM(a.attackEmb)} + card ${fmtM(a.cardEmb)} · id dim ${Math.round(a.cardIdDim)} · table lookups, no per-token compute`;
  } else if (block === "frontend") {
    part = "frontend projections";
    params = a.frontend;
    detail = `projects inputs into d = ${d}`;
  } else if (block.startsWith("layer")) {
    const k = Number(block.slice(5));
    part = `transformer layer ${k + 1} (attention + ffn)`;
    params = a.layer * a.presence[k];
    detail = `${a.nHeads} heads · d = ${d} · attention ${fmtM(a.attention)} + ffn ${fmtM(a.ffn)} (${fmtStep(a.m)}× = ${fmtInt(a.ffnHidden)}); wings show ffn width`;
    if (a.presence[k] < 0.999) detail += ` · materializing ${Math.round(a.presence[k] * 100)}%`;
  } else if (block === "value") {
    part = "value head";
    params = a.valueHead;
    detail = `vf_loss ${tower.stats.vf_loss} at u${tower.stats.u} · glow tracks the 10-update mean`;
  } else {
    part = "policy head";
    params = a.policyHead;
    detail = "policy logits";
  }
  return {
    model, part, params: Math.round(params), pct: Number(((params / a.total) * 100).toFixed(2)), detail, block,
    ...(hero ? { morph: Number(a.t.toFixed(3)) } : {}),
  };
}

/* ---------------------------------------------------------------- floor */
function floorSegments({ extent = 13, minor = 0.5, piece = 1, ring = 96, spokes = 24, quantize = 0 } = {}) {
  const cool = mixRgb(RGB.med, RGB.chalk, 0.35);
  const out = [];
  const push = (a, b, rgb, alpha) => {
    const r = Math.hypot((a[0] + b[0]) / 2, (a[2] + b[2]) / 2);
    let f = alpha * (1 - smoothstep(3.2, extent - 0.4, r));
    if (quantize) f = Math.round(f * quantize) / quantize;
    if (f > 0.004) out.push({ a, b, rgb: mixRgb(RGB.background, rgb, f) });
  };
  const n = Math.round(extent / minor);
  for (let i = -n; i <= n; i++) {
    const v = i * minor;
    const axis = i === 0;
    const major = Math.abs(v / 2 - Math.round(v / 2)) < 1e-6;
    const alpha = axis ? 0.5 : major ? 0.26 : 0.11;
    const rgb = axis ? RGB.chalk : cool;
    for (let s = -extent; s < extent - 1e-6; s += piece) {
      push([v, 0, s], [v, 0, s + piece], rgb, alpha);
      push([s, 0, v], [s + piece, 0, v], rgb, alpha);
    }
  }
  for (let r = 1; r < extent; r++) {
    for (let k = 0; k < ring; k++) {
      const [t0, t1] = [k / ring, (k + 1) / ring].map((u) => u * Math.PI * 2);
      push([Math.cos(t0) * r, 0, Math.sin(t0) * r], [Math.cos(t1) * r, 0, Math.sin(t1) * r], cool, r % 3 === 0 ? 0.17 : 0.08);
    }
  }
  for (let k = 0; k < spokes; k++) {
    const theta = (k / spokes) * Math.PI * 2;
    for (let r = 0.75; r < extent - 1; r += piece) {
      push([Math.cos(theta) * r, 0, Math.sin(theta) * r], [Math.cos(theta) * (r + piece), 0, Math.sin(theta) * (r + piece)], cool, 0.06);
    }
  }
  for (let i = -10; i <= 10; i++) {
    if (!i) continue;
    push([i, 0, -0.09], [i, 0, 0.09], RGB.chalk, 0.5);
    push([-0.09, 0, i], [0.09, 0, i], RGB.chalk, 0.5);
  }
  return out;
}

/* --------------------------------------------------------------- camera */
function fitLayout(index, state) {
  const a = STATIC[index];
  const b = STATIC[1];
  const t = index === 0 ? state.morph : 0;
  return {
    height: lerp(a.height, b.height, t), halfWidth: lerp(a.halfWidth, b.halfWidth, t),
    halfDepth: lerp(a.halfDepth, b.halfDepth, t), maxLift: lerp(a.maxLift, b.maxLift, t),
  };
}

const labelScale = (cssWidth) => clamp(cssWidth / 760, 0.68, 1);
function cameraFrame(state, width, height) {
  const aspect = width / height;
  const { yaw, pitch } = state;
  const sy = Math.sin(yaw);
  const cy = Math.cos(yaw);
  const sp = Math.sin(pitch);
  const cp = Math.cos(pitch);
  const keep = 1 - state.morph;
  const exploded = state.exploded * keep;
  const sideLabels = clamp(1 - state.overlay - state.exploded) * keep;
  const padX = 0.25 + 1.35 * sideLabels + 2.6 * state.morph + 2.2 * exploded;
  const padTop = 0.3 + 0.75 * (1 - exploded);
  let halfSpanX = 0;
  let top = -Infinity;
  let bottom = Infinity;
  for (let index = 0; index < TOWER_KEYS.length; index++) {
    const pose = towerPose(index, state);
    const fit = fitLayout(index, state);
    const halfX = Math.abs(cy) * (fit.halfWidth + padX) + Math.abs(sy) * fit.halfDepth;
    const halfProjectedDepth = Math.abs(sy) * fit.halfWidth + Math.abs(cy) * fit.halfDepth;
    const aboveBase = fit.height + fit.maxLift * state.exploded + padTop;
    const center = -sp * sy * pose.x + cp * pose.y;
    halfSpanX = Math.max(halfSpanX, Math.abs(cy * pose.x) + halfX);
    top = Math.max(top, center + cp * aboveBase + sp * halfProjectedDepth);
    bottom = Math.min(bottom, center - sp * halfProjectedDepth);
  }
  // zoom may tighten the frame but never crop the crown: vertical extent keeps >= 14% headroom.
  // dimension labels are screen-sized text (shrunk on narrow stages by labelScale), so reserve room per side
  // for them: ~64px for the side-by-side braces, ~120px for the morph equation column.
  const labelPx = Math.max(64 * sideLabels, 120 * state.morph, 64 * exploded) * labelScale(width);
  const widthShare = Math.max(0.5, 1 - (2 * labelPx) / Math.max(1, width));
  const span = Math.max((top - bottom) * 1.2 / state.zoom, (top - bottom) * 1.14, halfSpanX * 2.2 / aspect / state.zoom / widthShare);
  const centerY = (top + bottom) / (2 * cp);
  return { span, aspect, centerY, yaw: state.yaw, pitch: state.pitch };
}

function makeProjector(frame, width, height) {
  const { yaw, pitch, centerY, span } = frame;
  const sy = Math.sin(yaw);
  const cy = Math.cos(yaw);
  const sp = Math.sin(pitch);
  const cp = Math.cos(pitch);
  const scale = height / span;
  return (x, y, z) => {
    const vertical = y - centerY;
    const horizontalDepth = sy * x + cy * z;
    return {
      x: width / 2 + (cy * x - sy * z) * scale,
      y: height / 2 - (cp * vertical - sp * horizontalDepth) * scale,
      depth: cp * horizontalDepth + sp * vertical,
    };
  };
}

function makeCanvas(document, name) {
  const canvas = document.createElement("canvas");
  canvas.setAttribute("aria-hidden", "true");
  canvas.className = name;
  canvas.style.cssText = "position:absolute;inset:0;width:100%;height:100%;display:block;touch-action:pan-y";
  return canvas;
}

function partColor(tower, P) {
  if (isBase(P)) return RGB.lookup;
  if (P.kind === "frontend") return RGB.chalk;
  if (isBody(P) || P.kind === "wing") return tower.body;
  return RGB.chalk;
}
function edgeColor(tower, P) {
  if (isBase(P)) return mixRgb(RGB.lookup, RGB.chalk, 0.45);
  if (isBody(P) || P.kind === "wing") return tower.body;
  return RGB.chalk;
}

/* ------------------------------------------------------- 2D fallback */
const BOX_VERTICES = [
  [-0.5, -0.5, -0.5], [0.5, -0.5, -0.5], [0.5, -0.5, 0.5], [-0.5, -0.5, 0.5],
  [-0.5, 0.5, -0.5], [0.5, 0.5, -0.5], [0.5, 0.5, 0.5], [-0.5, 0.5, 0.5],
];
const BOX_FACES = [
  [[0, 3, 2, 1], 0.4], [[4, 5, 6, 7], 1.17], [[0, 1, 5, 4], 0.63],
  [[1, 2, 6, 5], 0.76], [[2, 3, 7, 6], 0.93], [[3, 0, 4, 7], 0.69],
];
const GEM_VERTICES = [[0, 0.5, 0], [0.5, 0, 0], [0, 0, 0.5], [-0.5, 0, 0], [0, 0, -0.5], [0, -0.5, 0]];
const GEM_FACES = [
  [[0, 2, 1], 1.17], [[0, 3, 2], 0.95], [[0, 4, 3], 0.87], [[0, 1, 4], 1.07],
  [[5, 1, 2], 0.68], [[5, 2, 3], 0.76], [[5, 3, 4], 0.83], [[5, 4, 1], 0.81],
];
let floor2D = null;
function floorBuckets() {
  if (floor2D) return floor2D;
  floor2D = new Map();
  for (const seg of floorSegments({ extent: 11, minor: 1, piece: 1.1, ring: 48, spokes: 12, quantize: 24 })) {
    const key = css(seg.rgb);
    if (!floor2D.has(key)) floor2D.set(key, []);
    floor2D.get(key).push(seg);
  }
  return floor2D;
}
function insidePolygon(point, polygon) {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [a, b] = [polygon[i], polygon[j]];
    if ((a.y > point.y) !== (b.y > point.y) && point.x < ((b.x - a.x) * (point.y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}
function labelFont(size, scale = 1) {
  const [px, weight] = LABEL_SIZES[size] ?? LABEL_SIZES.md;
  return `${weight} ${px * scale}px ${FONT}`;
}

function paintFallback(ctx, width, height, frame, model, overlay, hoverKey, pointer) {
  const project = makeProjector(frame, width, height);
  const pxPerWorld = height / frame.span;
  const path = (points, close = false) => {
    ctx.beginPath();
    ctx.moveTo(points[0].x, points[0].y);
    for (let i = 1; i < points.length; i++) ctx.lineTo(points[i].x, points[i].y);
    if (close) ctx.closePath();
  };
  ctx.globalAlpha = 1;
  ctx.fillStyle = PALETTE.background;
  ctx.fillRect(0, 0, width, height);

  for (const tower of model) {
    if (tower.pose.fade < 0.02) continue;
    const floor = project(tower.pose.x, 0, 0);
    const radius = tower.layout.halfWidth * pxPerWorld * 1.9;
    const light = ctx.createRadialGradient(floor.x, floor.y, 0, floor.x, floor.y, radius);
    light.addColorStop(0, css(tower.body, 0.3 * tower.pose.fade));
    light.addColorStop(1, css(RGB.background, 0));
    ctx.save();
    ctx.translate(floor.x, floor.y);
    ctx.scale(1, 0.55);
    ctx.translate(-floor.x, -floor.y);
    ctx.fillStyle = light;
    ctx.fillRect(floor.x - radius, floor.y - radius, 2 * radius, 2 * radius);
    ctx.restore();
  }
  ctx.lineWidth = 0.8;
  for (const [color, segments] of floorBuckets()) {
    ctx.strokeStyle = color;
    ctx.beginPath();
    for (const { a, b } of segments) {
      const p = project(a[0], 0, a[2]);
      const q = project(b[0], 0, b[2]);
      ctx.moveTo(p.x, p.y);
      ctx.lineTo(q.x, q.y);
    }
    ctx.stroke();
  }

  const drawCalls = [];
  let hit = null;
  for (const tower of model) {
    if (tower.pose.fade < 0.01) continue;
    const highDetail = tower.arch.s > 0.5;
    for (const P of [...tower.parts, ...tower.wings]) {
      if (P.h <= 1e-4 || (P.opacity < 0.01 && P.wire < 0.01 && P.edge < 0.02)) continue;
      const fill = partColor(tower, P);
      const stroke = edgeColor(tower, P);
      const hovered = hoverKey === `${tower.index}:${P.block}`;
      const gem = P.kind === "value";
      const verts = gem ? GEM_VERTICES : BOX_VERTICES;
      const faces = gem ? GEM_FACES : BOX_FACES;
      const points = verts.map(([x, y, z]) => project(P.x + x * P.w, P.y + y * P.h, P.z + z * P.d));
      for (const [face, shade] of faces) {
        const polygon = face.map((index) => points[index]);
        const [a, b, c] = polygon;
        const area = (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
        const front = gem ? area < 0 : area > 0;
        if (!front && P.edge < 0.55 && P.wire < 0.05) continue;
        const depth = polygon.reduce((sum, point) => sum + point.depth, 0) / polygon.length;
        if (front && pointer && P.opacity > 0.05 && tower.pose.fade > 0.3 && insidePolygon(pointer, polygon) && (!hit || depth > hit.depth)) {
          hit = { depth, key: `${tower.index}:${P.block}`, tower: tower.index, block: P.block };
        }
        drawCalls.push({ depth, draw() {
          path(polygon, true);
          if (P.opacity > 0.01) {
            ctx.globalAlpha = P.opacity;
            ctx.fillStyle = css(fill);
            ctx.fill();
            ctx.globalAlpha = P.opacity * Math.abs(1 - shade);
            ctx.fillStyle = shade > 1 ? PALETTE.chalk : PALETTE.background;
            ctx.fill();
          }
          const wire = Math.max(P.wire, hovered ? 1 : 0);
          ctx.globalAlpha = Math.max((highDetail ? 0.59 : 0.44) * P.opacity, P.edge * 0.62, wire * 0.92);
          ctx.strokeStyle = wire > 0.02 ? css(mixRgb(stroke, RGB.chalk, Math.min(1, wire * 1.4))) : css(stroke);
          ctx.lineWidth = hovered ? 1.7 : P.edge > 0.55 ? 1 : 0.85;
          ctx.setLineDash(P.edge > 0.55 && !hovered ? [4, 4] : []);
          ctx.stroke();
          ctx.setLineDash([]);
        } });
      }
      if (P.kind === "attention" && P.solid > 0.05) {
        for (let i = 0; i < tower.arch.nHeads; i++) {
          const x = P.x + P.w * (i - (tower.arch.nHeads - 1) / 2) * 0.104;
          const z = P.z + P.d * 0.51;
          const lower = project(x, P.y - P.h * 0.33, z);
          const upper = project(x, P.y + P.h * 0.33, z);
          drawCalls.push({ depth: (lower.depth + upper.depth) / 2 + 0.01, draw() {
            ctx.globalAlpha = (0.3 + tower.crisp * 0.38) * (1 - P.edge * 0.65) * P.solid * P.fade;
            ctx.strokeStyle = PALETTE.chalk;
            ctx.lineWidth = 1.3;
            path([lower, upper]);
            ctx.stroke();
          } });
        }
      }
      if (gem && P.opacity > 0.02) {
        const center = project(P.x, P.y, P.z);
        drawCalls.push({ depth: center.depth + P.d / 2, draw() {
          const radius = 7 + tower.glow * 13;
          const glow = ctx.createRadialGradient(center.x, center.y, 0, center.x, center.y, radius);
          glow.addColorStop(0, PALETTE.chalk);
          glow.addColorStop(1, css(RGB.chalk, 0));
          ctx.globalAlpha = (0.12 + tower.glow * 0.36) * (1 - P.edge) * P.fade;
          ctx.fillStyle = glow;
          ctx.fillRect(center.x - radius, center.y - radius, radius * 2, radius * 2);
        } });
      }
    }
  }
  for (const arc of overlay.glow) {
    const points = arc.points.map(([x, y, z]) => project(x, y, z));
    const depth = points.reduce((sum, point) => sum + point.depth, 0) / points.length + 0.35;
    drawCalls.push({ depth, draw() {
      ctx.strokeStyle = css(arc.rgb);
      ctx.lineWidth = arc.width;
      for (let i = 1; i < points.length; i++) {
        const alpha = (arc.alphas[i - 1] + arc.alphas[i]) / 2;
        if (alpha < 0.01) continue;
        ctx.globalAlpha = alpha;
        path([points[i - 1], points[i]]);
        ctx.stroke();
      }
    } });
  }
  for (const pulse of overlay.pulses) {
    if (pulse.alpha < 0.01) continue;
    const point = project(...pulse.pos);
    drawCalls.push({ depth: point.depth + 0.35, draw() {
      const size = Math.max(1.4, pulse.size * pxPerWorld);
      ctx.globalAlpha = pulse.alpha;
      ctx.fillStyle = css(pulse.rgb);
      ctx.beginPath();
      if (pulse.square) ctx.rect(point.x - size / 2, point.y - size / 2, size, size);
      else ctx.arc(point.x, point.y, size / 2, 0, 2 * Math.PI);
      ctx.fill();
    } });
  }
  drawCalls.sort((a, b) => a.depth - b.depth);
  for (const call of drawCalls) call.draw();

  ctx.strokeStyle = PALETTE.chalk;
  for (const line of overlay.chalk) {
    if (line.alpha < 0.01) continue;
    ctx.globalAlpha = line.alpha;
    ctx.lineWidth = line.width;
    ctx.setLineDash(line.dash ? [4, 4] : []);
    path(line.points.map(([x, y, z]) => project(x, y, z)));
    ctx.stroke();
  }
  ctx.setLineDash([]);
  ctx.textBaseline = "middle";
  ctx.lineJoin = "round";
  for (const label of overlay.labels) {
    if (label.alpha < 0.01) continue;
    const point = project(...label.pos);
    ctx.font = labelFont(label.size);
    ctx.textAlign = label.align;
    ctx.globalAlpha = label.alpha * 0.85;
    ctx.lineWidth = 3.5;
    ctx.strokeStyle = PALETTE.background;
    ctx.strokeText(label.text, point.x, point.y);
    ctx.globalAlpha = label.alpha;
    ctx.fillStyle = css(toneRgb(label.tone));
    ctx.fillText(label.text, point.x, point.y);
  }
  ctx.globalAlpha = 1;
  return hit;
}

/* ------------------------------------------------------------ WebGL */
function makeRibbon(THREE, capacity, { additive = false, depthTest = true, renderOrder = 0 } = {}) {
  const positions = new Float32Array(capacity * 12);
  const colors = new Float32Array(capacity * 16);
  const indices = new Uint32Array(capacity * 6);
  for (let i = 0; i < capacity; i++) {
    const v = i * 4;
    indices.set([v, v + 1, v + 2, v + 2, v + 1, v + 3], i * 6);
  }
  const geometry = new THREE.BufferGeometry();
  const position = new THREE.BufferAttribute(positions, 3).setUsage(THREE.DynamicDrawUsage);
  const color = new THREE.BufferAttribute(colors, 4).setUsage(THREE.DynamicDrawUsage);
  geometry.setAttribute("position", position);
  geometry.setAttribute("color", color);
  geometry.setIndex(new THREE.BufferAttribute(indices, 1));
  const material = new THREE.MeshBasicMaterial({
    vertexColors: true, transparent: true, depthWrite: false, depthTest, side: THREE.DoubleSide, fog: false,
    blending: additive ? THREE.AdditiveBlending : THREE.NormalBlending,
  });
  const mesh = new THREE.Mesh(geometry, material);
  mesh.frustumCulled = false;
  mesh.renderOrder = renderOrder;
  let count = 0;
  let view = [0, 0, 1];
  let worldPerPx = 0.01;

  function seg(a, b, rgb, alphaA, alphaB, widthPx) {
    if (count >= capacity || (alphaA < 0.004 && alphaB < 0.004)) return;
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const dz = b[2] - a[2];
    let px = dy * view[2] - dz * view[1];
    let py = dz * view[0] - dx * view[2];
    let pz = dx * view[1] - dy * view[0];
    const length = Math.hypot(px, py, pz);
    if (length < 1e-9) return;
    const half = (widthPx * worldPerPx) / 2 / length;
    px *= half;
    py *= half;
    pz *= half;
    const o = count * 12;
    positions.set([a[0] - px, a[1] - py, a[2] - pz, a[0] + px, a[1] + py, a[2] + pz,
      b[0] - px, b[1] - py, b[2] - pz, b[0] + px, b[1] + py, b[2] + pz], o);
    const [r, g, bl] = rgb.map(toLinear);
    colors.set([r, g, bl, alphaA, r, g, bl, alphaA, r, g, bl, alphaB, r, g, bl, alphaB], count * 16);
    count++;
  }
  return {
    mesh,
    begin(nextView, nextWorldPerPx) {
      count = 0;
      view = nextView;
      worldPerPx = nextWorldPerPx;
    },
    line(points, rgb, alpha, widthPx, dash = false) {
      for (let i = 1; i < points.length; i++) {
        const [a, b] = [points[i - 1], points[i]];
        if (!dash) {
          seg(a, b, rgb, alpha, alpha, widthPx);
          continue;
        }
        const length = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
        const on = 4 * worldPerPx;
        const step = 8 * worldPerPx;
        for (let s = 0; s < length; s += step) {
          const u0 = s / length;
          const u1 = Math.min(1, (s + on) / length);
          const p = [0, 1, 2].map((k) => lerp(a[k], b[k], u0));
          const q = [0, 1, 2].map((k) => lerp(a[k], b[k], u1));
          seg(p, q, rgb, alpha, alpha, widthPx);
        }
      }
    },
    gradient(points, rgb, alphas, widthPx) {
      for (let i = 1; i < points.length; i++) seg(points[i - 1], points[i], rgb, alphas[i - 1], alphas[i], widthPx);
    },
    end() {
      geometry.setDrawRange(0, count * 6);
      position.clearUpdateRanges();
      position.addUpdateRange(0, count * 12);
      position.needsUpdate = true;
      color.clearUpdateRanges();
      color.addUpdateRange(0, count * 16);
      color.needsUpdate = true;
    },
  };
}

function makeLabels(THREE, document, scene) {
  const pool = new Map();
  const W = 720;
  const H = 64;
  const S = 2;
  const fontsReady = () => document.fonts?.status ?? "loaded";
  function paint(entry, spec) {
    const ctx = entry.ctx;
    ctx.clearRect(0, 0, W, H);
    ctx.font = labelFont(spec.size, S);
    ctx.textBaseline = "middle";
    ctx.lineJoin = "round";
    const x = spec.align === "left" ? 8 : spec.align === "right" ? W - 8 : W / 2;
    ctx.textAlign = spec.align;
    ctx.lineWidth = 7;
    ctx.strokeStyle = css(RGB.background, 0.85);
    ctx.strokeText(spec.text, x, H / 2);
    ctx.fillStyle = css(toneRgb(spec.tone));
    ctx.fillText(spec.text, x, H / 2);
    entry.texture.needsUpdate = true;
  }
  return {
    begin() {
      for (const entry of pool.values()) entry.used = false;
    },
    put(spec, worldPerPx) {
      let entry = pool.get(spec.id);
      if (!entry) {
        const canvas = document.createElement("canvas");
        canvas.width = W;
        canvas.height = H;
        const ctx = canvas.getContext("2d");
        if (!ctx) return;
        const texture = new THREE.CanvasTexture(canvas);
        texture.colorSpace = THREE.SRGBColorSpace;
        texture.minFilter = THREE.LinearFilter;
        texture.generateMipmaps = false;
        const sprite = new THREE.Sprite(new THREE.SpriteMaterial({
          map: texture, transparent: true, depthTest: false, depthWrite: false, fog: false,
        }));
        sprite.renderOrder = 30;
        scene.add(sprite);
        entry = { canvas, ctx, texture, sprite, signature: "" };
        pool.set(spec.id, entry);
      }
      const tone = Array.isArray(spec.tone) ? spec.tone.map((c) => c.toFixed(2)).join(",") : spec.tone;
      const signature = `${spec.text}|${spec.align}|${spec.size}|${tone}|${fontsReady()}`;
      if (signature !== entry.signature) {
        entry.signature = signature;
        paint(entry, spec);
      }
      entry.used = true;
      entry.sprite.visible = true;
      entry.sprite.position.set(...spec.pos);
      entry.sprite.center.set(spec.align === "left" ? 8 / W : spec.align === "right" ? 1 - 8 / W : 0.5, 0.5);
      entry.sprite.scale.set((W / S) * worldPerPx, (H / S) * worldPerPx, 1);
      entry.sprite.material.opacity = clamp(spec.alpha);
    },
    end() {
      for (const entry of pool.values()) if (!entry.used) entry.sprite.visible = false;
    },
    dispose() {
      for (const entry of pool.values()) {
        entry.texture.dispose();
        entry.sprite.material.dispose();
      }
      pool.clear();
    },
  };
}

function makePulseTexture(THREE, document, square) {
  const bitmap = document.createElement("canvas");
  bitmap.width = bitmap.height = 64;
  const ctx = bitmap.getContext("2d");
  if (!ctx) return null;
  if (square) {
    ctx.shadowColor = "#ffffff";
    ctx.shadowBlur = 12;
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(22, 22, 20, 20);
  } else {
    const gradient = ctx.createRadialGradient(32, 32, 0, 32, 32, 32);
    gradient.addColorStop(0, "#ffffff");
    gradient.addColorStop(0.3, "#ffffffcc");
    gradient.addColorStop(0.42, "#ffffff40");
    gradient.addColorStop(1, "#ffffff00");
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, 64, 64);
  }
  return new THREE.CanvasTexture(bitmap);
}

function makePoints(THREE, texture, capacity) {
  const positions = new Float32Array(capacity * 3);
  const colors = new Float32Array(capacity * 4);
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3).setUsage(THREE.DynamicDrawUsage));
  geometry.setAttribute("color", new THREE.BufferAttribute(colors, 4).setUsage(THREE.DynamicDrawUsage));
  const points = new THREE.Points(geometry, new THREE.PointsMaterial({
    map: texture, size: 12, sizeAttenuation: false, vertexColors: true, transparent: true,
    depthWrite: false, blending: THREE.AdditiveBlending, fog: false,
  }));
  points.frustumCulled = false;
  points.renderOrder = 6;
  let count = 0;
  return {
    points,
    begin() { count = 0; },
    push(pos, rgb, alpha) {
      if (count >= capacity) return;
      positions.set(pos, count * 3);
      colors.set([...rgb.map(toLinear), alpha], count * 4);
      count++;
    },
    end(size) {
      points.material.size = size;
      geometry.setDrawRange(0, count);
      geometry.attributes.position.needsUpdate = true;
      geometry.attributes.color.needsUpdate = true;
    },
  };
}

function buildWebGL(THREE, OrbitControls, canvas, context, document, input) {
  // transparent clear: the page composites the stage over its gallery backdrop; fog still fades toward obsidian
  const renderer = new THREE.WebGLRenderer({ canvas, context, antialias: true, alpha: true, premultipliedAlpha: true, powerPreference: "low-power" });
  renderer.setClearColor(0x000000, 0);
  const scene = new THREE.Scene();
  scene.background = null;
  scene.fog = new THREE.FogExp2(new THREE.Color().setRGB(...RGB.background, THREE.SRGBColorSpace), 0.026);
  const setColor = (color, rgb) => color.setRGB(rgb[0], rgb[1], rgb[2], THREE.SRGBColorSpace);

  const camera = new THREE.OrthographicCamera(-5, 5, 4, -4, 0.1, 60);
  camera.position.set(6, 8, 15);
  const controls = new OrbitControls(camera, canvas);
  controls.enableDamping = false;
  controls.enablePan = false;
  controls.enableZoom = false;
  controls.minPolarAngle = 0.12;
  controls.maxPolarAngle = Math.PI / 2 - 0.06;
  controls.rotateSpeed = 0.62;
  controls.addEventListener("start", input.start);
  controls.addEventListener("end", input.end);
  controls.addEventListener("change", () => {
    const offset = camera.position.clone().sub(controls.target);
    if (offset.lengthSq()) input.move(Math.atan2(offset.x, offset.z), Math.asin(offset.y / offset.length()));
  });

  scene.add(new THREE.HemisphereLight(setColor(new THREE.Color(), RGB.chalk), setColor(new THREE.Color(), RGB.lookup), 2.3));
  for (const [rgb, strength, position] of [
    [mixRgb(RGB.large, RGB.chalk, 0.8), 3.1, [-5, 10, 5]],
    [mixRgb(RGB.med, RGB.chalk, 0.55), 2.0, [4, 6, -4]],
    [mixRgb(RGB.large, RGB.chalk, 0.6), 0.9, [6, 3, 5]],
  ]) {
    const light = new THREE.DirectionalLight(setColor(new THREE.Color(), rgb), strength);
    light.position.set(...position);
    scene.add(light);
  }

  const ground = new THREE.Mesh(
    new THREE.PlaneGeometry(60, 60),
    // smoked-glass floor: dark enough to seat the monoliths, translucent so the gallery plate reads through
    new THREE.MeshStandardMaterial({ color: setColor(new THREE.Color(), RGB.background), metalness: 0.3, roughness: 0.8, transparent: true, opacity: 0.4, depthWrite: false }),
  );
  ground.renderOrder = -1;
  ground.rotation.x = -Math.PI / 2;
  scene.add(ground);
  const floorSegs = floorSegments();
  const floorPositions = new Float32Array(floorSegs.length * 6);
  const floorColors = new Float32Array(floorSegs.length * 6);
  floorSegs.forEach(({ a, b, rgb }, i) => {
    floorPositions.set([a[0], 0.008, a[2], b[0], 0.008, b[2]], i * 6);
    const linear = rgb.map(toLinear);
    floorColors.set([...linear, ...linear], i * 6);
  });
  const floorGeometry = new THREE.BufferGeometry();
  floorGeometry.setAttribute("position", new THREE.BufferAttribute(floorPositions, 3));
  floorGeometry.setAttribute("color", new THREE.BufferAttribute(floorColors, 3));
  scene.add(new THREE.LineSegments(floorGeometry, new THREE.LineBasicMaterial({ vertexColors: true, fog: false })));

  const glowBitmap = document.createElement("canvas");
  glowBitmap.width = glowBitmap.height = 64;
  const glowContext = glowBitmap.getContext("2d");
  let glowTexture = null;
  if (glowContext) {
    const gradient = glowContext.createRadialGradient(32, 32, 0, 32, 32, 32);
    gradient.addColorStop(0, "#ffffff");
    gradient.addColorStop(0.35, "#ffffff55");
    gradient.addColorStop(1, "#ffffff00");
    glowContext.fillStyle = gradient;
    glowContext.fillRect(0, 0, 64, 64);
    glowTexture = new THREE.CanvasTexture(glowBitmap);
  }
  const pulseTextures = [makePulseTexture(THREE, document, false), makePulseTexture(THREE, document, true)];

  const shape = new THREE.Shape();
  const inset = BEVEL_INNER / 2;
  shape.moveTo(-inset, -inset);
  shape.lineTo(inset, -inset);
  shape.lineTo(inset, inset);
  shape.lineTo(-inset, inset);
  shape.closePath();
  const bevel = new THREE.ExtrudeGeometry(shape, {
    depth: BEVEL_INNER, bevelEnabled: true, bevelThickness: BEVEL, bevelSize: BEVEL, bevelSegments: 1, steps: 1,
  }).translate(0, 0, -inset);
  const gem = new THREE.OctahedronGeometry(0.5);
  const box = new THREE.BoxGeometry(1, 1, 1);
  const edges = new Map([[bevel, new THREE.EdgesGeometry(bevel, 38)], [gem, new THREE.EdgesGeometry(gem, 38)], [box, new THREE.EdgesGeometry(box)]]);
  for (const geometry of edges.values()) geometry.computeBoundingSphere();
  const transform = new THREE.Object3D();
  const pickables = [];
  const chalk = makeRibbon(THREE, 1400, { depthTest: false, renderOrder: 20 });
  const glow = makeRibbon(THREE, 1800, { additive: true, depthTest: true, renderOrder: 5 });
  scene.add(chalk.mesh, glow.mesh);
  const labels = makeLabels(THREE, document, scene);
  const color = new THREE.Color();

  function makeGlyph(sculpture, kind, index, block) {
    const geometry = kind === "value" ? gem : kind === "wing" ? box : bevel;
    const group = new THREE.Group();
    sculpture.add(group);
    const crown = kind === "value" || kind === "policy";
    const material = kind === "wing"
      ? new THREE.MeshStandardMaterial({ transparent: true, depthWrite: false, roughness: 0.4, metalness: 0.2 })
      : new THREE.MeshPhysicalMaterial({
        roughness: kind === "frontend" ? 0.43 : crown ? 0.21 : 0.5, metalness: 0.16,
        clearcoat: kind === "frontend" || crown ? 0.62 : 0.25, clearcoatRoughness: kind === "frontend" ? 0.45 : 0.27,
      });
    const mesh = new THREE.Mesh(geometry, material);
    mesh.userData.pick = { tower: index, block };
    group.add(mesh);
    pickables.push(mesh);
    const edge = new THREE.LineSegments(edges.get(geometry), new THREE.LineBasicMaterial({ transparent: true, depthWrite: false }));
    group.add(edge);
    const ghost = new THREE.LineSegments(edges.get(geometry), new THREE.LineDashedMaterial({
      transparent: true, depthWrite: false, dashSize: 0.043, gapSize: 0.03,
    }));
    ghost.computeLineDistances();
    group.add(ghost);
    let bars = null;
    if (kind === "attention") {
      bars = new THREE.InstancedMesh(box, new THREE.MeshBasicMaterial({ transparent: true, depthWrite: false }), MED.nHeads);
      setColor(bars.material.color, RGB.chalk);
      for (let head = 0; head < MED.nHeads; head++) {
        transform.position.set((head - (MED.nHeads - 1) / 2) * 0.104, 0, 0.51);
        transform.scale.set(0.013, 0.66, 0.035);
        transform.updateMatrix();
        bars.setMatrixAt(head, transform.matrix);
      }
      group.add(bars);
    }
    let halo = null;
    if (kind === "value" && glowTexture) {
      halo = new THREE.Sprite(new THREE.SpriteMaterial({ map: glowTexture, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending }));
      setColor(halo.material.color, RGB.chalk);
      sculpture.add(halo);
    }
    return { kind, group, mesh, edge, ghost, bars, halo };
  }

  const towers = TOWER_KEYS.map((key, index) => {
    const sculpture = new THREE.Group();
    scene.add(sculpture);
    const pool = new THREE.Mesh(new THREE.PlaneGeometry(6, 6), new THREE.MeshBasicMaterial({
      map: glowTexture, transparent: true, opacity: 0, depthWrite: false, blending: THREE.AdditiveBlending, fog: false,
    }));
    pool.rotation.x = -Math.PI / 2;
    scene.add(pool);
    const glyphs = STATIC[0].parts.map((part) => makeGlyph(sculpture, part.kind, index, blockOf(part)));
    const wings = [];
    for (let k = 0; k < MAX_LAYERS; k++) for (let w = 0; w < 2; w++) wings.push(makeGlyph(sculpture, "wing", index, `layer${k}`));
    const signals = pulseTextures.map((texture) => makePoints(THREE, texture, SIGNAL_COUNT));
    for (const { points } of signals) scene.add(points);
    return { key, glyphs, wings, pool, signals };
  });

  function updateGlyph(glyph, tower, P, hoverKey) {
    const { group, mesh, edge, ghost, bars, halo } = glyph;
    const shown = P && P.h > 1e-4 && (P.opacity > 0.01 || P.wire > 0.01 || P.edge > 0.02);
    group.visible = Boolean(shown);
    if (halo) halo.visible = Boolean(shown);
    if (!shown) return;
    const hovered = hoverKey === `${tower.index}:${P.block}` ? 1 : 0;
    group.position.set(P.x, P.y, P.z);
    group.scale.set(Math.max(P.w, 1e-4), Math.max(P.h, 1e-4), Math.max(P.d, 1e-4));
    const material = mesh.material;
    const body = isBody(P) || P.kind === "wing";
    setColor(material.color, partColor(tower, P));
    setColor(material.emissive, hovered ? mixRgb(partColor(tower, P), RGB.chalk, 0.5) : partColor(tower, P));
    const s = tower.arch.s;
    if (body && P.kind !== "wing") {
      material.roughness = lerp(0.56, 0.33, s);
      material.metalness = lerp(0.16, 0.55, s);
    }
    material.emissiveIntensity = P.kind === "value" ? 0.08 + 0.53 * tower.glow : (body ? 0.12 : 0.035) + hovered * 0.22;
    mesh.visible = P.opacity > 0.012;
    material.opacity = P.opacity;
    const transparent = P.kind === "wing" || P.opacity < 0.999;
    if (material.transparent !== transparent) {
      material.transparent = transparent;
      material.needsUpdate = true;
    }
    material.depthWrite = mesh.visible && !transparent;
    const wire = Math.max(P.wire, hovered);
    setColor(edge.material.color, wire > 0.02 ? mixRgb(edgeColor(tower, P), RGB.chalk, Math.min(1, wire * 1.4)) : edgeColor(tower, P));
    edge.material.opacity = Math.max((1 - P.edge) * lerp(0.35, 0.62, s) * P.fade, P.wire * 0.9, hovered * 0.95);
    edge.visible = edge.material.opacity > 0.01;
    setColor(ghost.material.color, edgeColor(tower, P));
    ghost.visible = P.edge > 0.025 && !hovered;
    ghost.material.opacity = P.edge * 0.67;
    if (bars) {
      bars.visible = P.solid > 0.05;
      bars.material.opacity = (0.27 + 0.66 * tower.crisp) * (1 - P.edge * 0.74) * P.solid * P.fade;
    }
    if (halo) {
      halo.position.set(P.x, P.y + P.h * 0.29, P.z);
      halo.scale.setScalar(0.45 + tower.glow * 0.62);
      halo.material.opacity = P.opacity * (0.12 + tower.glow * 0.36);
    }
  }

  const raycaster = new THREE.Raycaster();
  const ndc = new THREE.Vector2();

  return {
    resize(width, height, ratio) {
      renderer.setPixelRatio(ratio);
      renderer.setSize(width, height, false);
    },
    draw(frame, model, overlay, hoverKey, cssHeight) {
      const halfHeight = frame.span / 2;
      const halfWidth = halfHeight * frame.aspect;
      camera.left = -halfWidth;
      camera.right = halfWidth;
      camera.top = halfHeight;
      camera.bottom = -halfHeight;
      camera.updateProjectionMatrix();
      const radial = 20 * Math.cos(frame.pitch);
      camera.position.set(radial * Math.sin(frame.yaw), frame.centerY + 20 * Math.sin(frame.pitch), radial * Math.cos(frame.yaw));
      controls.target.set(0, frame.centerY, 0);
      camera.lookAt(controls.target);
      const view = camera.position.clone().sub(controls.target).normalize();
      const worldPerPx = frame.span / Math.max(1, cssHeight);
      const ratio = renderer.getPixelRatio();

      for (const tower of model) {
        const gl = towers[tower.index];
        setColor(gl.pool.material.color, tower.body);
        gl.pool.material.opacity = glowTexture ? 0.15 * tower.pose.fade : 0;
        gl.pool.position.set(tower.pose.x, 0.014, 0);
        gl.pool.scale.set(tower.layout.halfWidth * 0.67, tower.layout.halfDepth * 0.95, 1);
        tower.parts.forEach((P, i) => updateGlyph(gl.glyphs[i], tower, P, hoverKey));
        gl.wings.forEach((glyph, i) => updateGlyph(glyph, tower, tower.wings[i], hoverKey));
        for (const signal of gl.signals) signal.begin();
      }
      for (const pulse of overlay.pulses) {
        if (pulse.alpha >= 0.01) towers[pulse.owner].signals[pulse.square ? 1 : 0].push(pulse.pos, pulse.rgb, pulse.alpha);
      }
      for (const tower of model) {
        const size = (9 + 7 * tower.crisp) * ratio;
        for (const signal of towers[tower.index].signals) signal.end(size);
      }

      glow.begin(view.toArray(), worldPerPx);
      for (const arc of overlay.glow) glow.gradient(arc.points, arc.rgb, arc.alphas, arc.width);
      glow.end();
      chalk.begin(view.toArray(), worldPerPx);
      for (const line of overlay.chalk) if (line.alpha > 0.01) chalk.line(line.points, RGB.chalk, line.alpha, line.width, line.dash);
      chalk.end();
      labels.begin();
      const textWorldPerPx = worldPerPx * labelScale(cssHeight * frame.aspect);
      for (const label of overlay.labels) if (label.alpha > 0.01) labels.put(label, textWorldPerPx);
      labels.end();
      renderer.render(scene, camera);
    },
    pick(x, y) {
      ndc.set(x, y);
      raycaster.setFromCamera(ndc, camera);
      const candidates = pickables.filter((mesh) => mesh.visible && mesh.parent.visible && mesh.material.opacity > 0.05);
      const [hit] = raycaster.intersectObjects(candidates, false);
      return hit ? hit.object.userData.pick : null;
    },
    dispose() {
      controls.dispose();
      labels.dispose();
      const geometries = new Set([bevel, gem, box, ...edges.values()]);
      const materials = new Set();
      scene.traverse((object) => {
        if (object.geometry) geometries.add(object.geometry);
        if (object.material) materials.add(object.material);
        if (object.isInstancedMesh) object.dispose();
      });
      for (const geometry of geometries) geometry.dispose();
      for (const material of materials) material.dispose();
      glowTexture?.dispose();
      for (const texture of pulseTextures) texture?.dispose();
      renderer.dispose();
    },
  };
}

/* ---------------------------------------------------------------- stage */
function modeTargets(mode) {
  return {
    overlay: Number(mode === "overlay"),
    exploded: Number(mode === "exploded"),
    bodyOnly: Number(mode === "body-only"),
    morph: Number(mode === "morph"),
  };
}
const resolveMode = (mode) => (MODES.includes(mode) ? mode : MODE_ALIASES[mode] ?? null);

function autoTimeline(clock) {
  const period = 2 * (AUTO.hold + AUTO.rise);
  const c = ((clock % period) + period) % period;
  if (c < AUTO.hold) return 0;
  if (c < AUTO.hold + AUTO.rise) return (c - AUTO.hold) / AUTO.rise;
  if (c < 2 * AUTO.hold + AUTO.rise) return 1;
  return 1 - (c - 2 * AUTO.hold - AUTO.rise) / AUTO.rise;
}

function createCaption(document, key) {
  const spec = ARCH_SPECS[key];
  const medium = key === "med";
  const label = document.createElement("div");
  label.style.cssText = `display:flex;align-items:flex-start;gap:7px;min-width:0;color:${PALETTE.chalk}`;
  const glyph = document.createElement("i");
  glyph.setAttribute("aria-hidden", "true");
  glyph.style.cssText = `width:8px;height:8px;flex:none;margin-top:4px;border:1px ${medium ? "solid" : "dashed"} ${PALETTE[key]};border-radius:${medium ? "50%" : "0"};background:${medium ? PALETTE.med : "transparent"}`;
  const words = document.createElement("div");
  const body = document.createElement("div");
  body.textContent = `${medium ? "Med" : "Large"} · ${(spec.body / 1e6).toFixed(2)}M body · ${spec.nLayers} layers`;
  const lookup = document.createElement("div");
  lookup.style.color = css(TONES.dim);
  lookup.textContent = `${(spec.embeddings / 1e6).toFixed(2)}M lookup · ${spec.embPct.toFixed(1)}%`;
  words.append(body, lookup);
  label.append(glyph, words);
  return label;
}

export function createDitto3DStage(containerEl, opts = {}) {
  const document = containerEl.ownerDocument;
  const win = document.defaultView;
  const screenshot = new URLSearchParams(win.location?.search ?? "").get("screenshot") === "1";
  const preference = win.matchMedia?.("(prefers-reduced-motion: reduce)");
  let reduced = screenshot || Boolean(opts.reducedMotion ?? preference?.matches);
  let mode = resolveMode(opts.mode) ?? "side-by-side";
  const preset = Object.hasOwn(CAMERAS, opts.cameraPreset) ? CAMERAS[opts.cameraPreset] : CAMERAS.hero;
  let morphAuto = opts.morphAuto ?? !Number.isFinite(Number(opts.morph ?? NaN));
  const initialMorph = Number.isFinite(Number(opts.morph)) ? clamp(Number(opts.morph)) : 0;
  const state = { ...modeTargets(mode), ...preset, morphT: initialMorph };
  const target = { ...state };
  const velocity = Object.fromEntries(Object.keys(state).map((key) => [key, 0]));
  const phases = [0, 0.08];

  let disposed = false;
  let renderer = null;
  let webglCanvas;
  let lostContext;
  let frameId = 0;
  let lastTime = 0;
  let clock = 0;
  let autoClock = AUTO.hold + initialMorph * AUTO.rise;
  let visible = true;
  let update = 1;
  let width = 0;
  let height = 0;
  let pixelRatio = 1;
  let dragging = false;
  let orbitPauseUntil = 0;
  let manualOrbit = false;
  let hoverPointer = null;
  let hoverKey = null;
  let hoverSignature = "";
  let lastModel = null;
  let morphSignature = "";
  const stability = { med: 0.5, large: 0.5 };

  const root = document.createElement("div");
  root.tabIndex = 0;
  root.className = "ditto3d-stage";
  root.setAttribute("role", "group");
  root.setAttribute("aria-label", "3D architecture comparison. Drag or use arrow keys to orbit; hover a block to inspect it.");
  root.style.cssText = `position:relative;width:100%;height:100%;aspect-ratio:16/10;overflow:hidden;isolation:isolate;background:${PALETTE.background}`;
  const canvas = makeCanvas(document, "ditto3d-fallback");
  const context = canvas.getContext("2d");
  const caption = document.createElement("div");
  caption.style.cssText = `position:absolute;inset:auto 14px 11px;display:flex;justify-content:space-between;gap:12px;pointer-events:none;font:500 clamp(9px,1.5vw,13px)/1.35 system-ui,sans-serif;font-variant-numeric:tabular-nums;text-shadow:0 1px 4px ${PALETTE.background}`;
  caption.append(...TOWER_KEYS.map((key) => createCaption(document, key)));
  const unit = document.createElement("span");
  unit.textContent = `1 unit³ ≈ ${(1 / VOLUME_PER_MILLION).toFixed(2)}M parameters`;
  unit.style.cssText = `position:absolute;top:11px;left:14px;color:${css(TONES.dim)};pointer-events:none;font:500 clamp(9px,1.4vw,11px)/1.35 system-ui,sans-serif`;
  root.append(canvas, caption, unit);
  containerEl.append(root);

  function requestDraw() {
    if (!disposed && visible && !frameId) frameId = win.requestAnimationFrame(draw);
  }

  function resize() {
    if (disposed) return;
    const nextWidth = root.clientWidth;
    const nextHeight = root.clientHeight;
    if (!nextWidth || !nextHeight) {
      width = height = 0;
      return;
    }
    const nextRatio = Math.min(win.devicePixelRatio || 1, 2);
    if (nextWidth !== width || nextHeight !== height || nextRatio !== pixelRatio) {
      width = nextWidth;
      height = nextHeight;
      pixelRatio = nextRatio;
      canvas.width = Math.round(width * pixelRatio);
      canvas.height = Math.round(height * pixelRatio);
      renderer?.resize(width, height, pixelRatio);
    }
    requestDraw();
  }

  function metricsForUpdate() {
    return { u: update, med: ROWS.med[update - 1], large: ROWS.large[update - 1] };
  }

  let metrics;
  function setUpdate(value) {
    if (disposed || !Number.isFinite(Number(value))) return;
    update = clamp(Math.round(Number(value)), 1, MAX_UPDATE);
    metrics = metricsForUpdate();
    for (const key of TOWER_KEYS) stability[key] = scaleLoss(rollingLoss(ROWS[key], update));
    requestDraw();
    const onHudUpdate = opts.onHudUpdate ?? opts.onUpdate;
    onHudUpdate?.(metrics);
    return metrics;
  }

  function emitHover(info) {
    const handlers = new Set([opts.onHoverBlock, opts.onHoverLayer].filter((fn) => typeof fn === "function"));
    for (const handler of handlers) {
      try { handler(info); } catch { /* inspector errors never break the stage */ }
    }
  }
  function setHover(pick) {
    const key = pick ? `${pick.tower}:${pick.block}` : null;
    const tower = pick && lastModel?.[pick.tower];
    const info = tower ? blockInfo(tower, pick.block, state) : null;
    const signature = info ? `${key}|${Math.round(info.params / 2e3)}|${info.model}` : "";
    if (key !== hoverKey) {
      hoverKey = key;
      requestDraw();
    }
    if (signature !== hoverSignature) {
      hoverSignature = signature;
      emitHover(info);
    }
  }

  function morphInfo() {
    const arch = morphArchitecture(state.morphT);
    return {
      t: arch.t, eased: arch.s, auto: morphAuto, active: state.morph > 0.5, L: arch.L, d: arch.d, ffnMult: arch.m,
      ffnHidden: arch.ffnHidden, body: arch.body, embeddings: arch.embeddings, total: arch.total,
      bodyRatio: arch.bodyRatio, bodyPct: arch.bodyPct, embPct: arch.embPct,
    };
  }

  function useFallback() {
    renderer?.dispose();
    renderer = null;
    if (webglCanvas) {
      if (lostContext) webglCanvas.removeEventListener("webglcontextlost", lostContext);
      webglCanvas.remove();
      webglCanvas = null;
      lostContext = null;
    }
    canvas.style.visibility = "visible";
    requestDraw();
  }

  function draw(now) {
    frameId = 0;
    if (disposed || !visible || !width || !height || !metrics) return;
    const dt = lastTime ? Math.min((now - lastTime) / 1000, 0.05) : 1 / 60;
    lastTime = now;
    if (!reduced) clock += dt;
    if (morphAuto) {
      if (reduced) target.morphT = REDUCED_AUTO_T;
      else {
        if (state.morph > 0.01) autoClock += dt;
        target.morphT = autoTimeline(autoClock);
      }
    }
    let settling = false;
    const frequency = 13;
    const damp = Math.exp(-frequency * dt);
    for (const key of Object.keys(target)) {
      const delta = state[key] - target[key];
      if (reduced || (Math.abs(delta) < 0.001 && Math.abs(velocity[key]) < 0.012)) {
        state[key] = target[key];
        velocity[key] = 0;
      } else {
        const impulse = velocity[key] + frequency * delta;
        state[key] = target[key] + (delta + impulse * dt) * damp;
        velocity[key] = (velocity[key] - frequency * impulse * dt) * damp;
        settling = true;
      }
    }
    for (const key of ["overlay", "bodyOnly", "exploded", "morph", "morphT"]) state[key] = clamp(state[key]);
    for (const [i, key] of TOWER_KEYS.entries()) {
      if (reduced) continue;
      const stats = metrics[key];
      phases[i] = (phases[i] + dt * lerp(0.22, 0.81, scaleRate(stats.decPerSecond)) * lerp(1, 0.73, stability[key])) % 1;
    }
    const frame = cameraFrame(state, width, height);
    const model = buildModel(state, metrics, stability, phases, clock);
    lastModel = model;
    const overlay = buildOverlay(model, state, clock);
    if (renderer) {
      try {
        renderer.draw(frame, model, overlay, hoverKey, height);
        webglCanvas.style.visibility = "visible";
        canvas.style.visibility = "hidden";
        if (hoverPointer && !dragging) setHover(renderer.pick((hoverPointer.x / width) * 2 - 1, 1 - (hoverPointer.y / height) * 2));
      } catch {
        useFallback();
      }
    }
    if (!renderer && context) {
      context.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
      const hit = paintFallback(context, width, height, frame, model, overlay, hoverKey, dragging ? null : hoverPointer);
      if (hoverPointer && !dragging) setHover(hit);
    }
    if (state.morph > 0.01 && typeof opts.onMorphUpdate === "function") {
      const info = morphInfo();
      const signature = `${info.t.toFixed(3)}|${info.auto}|${info.active}`;
      if (signature !== morphSignature) {
        morphSignature = signature;
        try { opts.onMorphUpdate(info); } catch { /* ignore consumer errors */ }
      }
    }
    if (!reduced || settling) requestDraw();
  }

  const input = {
    start() { dragging = manualOrbit = true; },
    end() { dragging = false; orbitPauseUntil = win.performance.now() + 900; },
    move(yaw, pitch) {
      if (!manualOrbit) return;
      state.yaw = target.yaw = yaw;
      state.pitch = target.pitch = clamp(pitch, 0.06, Math.PI / 2 - 0.12);
      velocity.yaw = velocity.pitch = 0;
      requestDraw();
    },
  };

  let pointer = null;
  canvas.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || pointer) return;
    pointer = { id: event.pointerId, x: event.clientX, y: event.clientY };
    canvas.setPointerCapture?.(event.pointerId);
    input.start();
  });
  canvas.addEventListener("pointermove", (event) => {
    if (pointer?.id !== event.pointerId) return;
    input.move(state.yaw - (event.clientX - pointer.x) * 0.009, state.pitch + (event.clientY - pointer.y) * 0.007);
    pointer.x = event.clientX;
    pointer.y = event.clientY;
  });
  for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) {
    canvas.addEventListener(type, (event) => {
      if (pointer?.id !== event.pointerId) return;
      pointer = null;
      input.end();
    });
  }
  const onHoverMove = (event) => {
    const rect = root.getBoundingClientRect();
    hoverPointer = { x: event.clientX - rect.left, y: event.clientY - rect.top };
    requestDraw();
  };
  const onHoverLeave = () => {
    hoverPointer = null;
    setHover(null);
  };
  root.addEventListener("pointermove", onHoverMove);
  root.addEventListener("pointerleave", onHoverLeave);
  root.addEventListener("keydown", (event) => {
    const offsets = { ArrowLeft: [-0.13, 0], ArrowRight: [0.13, 0], ArrowUp: [0, 0.11], ArrowDown: [0, -0.11] };
    if (!Object.hasOwn(offsets, event.key)) return;
    event.preventDefault();
    const [yaw, pitch] = offsets[event.key];
    input.start();
    input.move(state.yaw + yaw, state.pitch + pitch);
    input.end();
  });

  function pointCamera(next) {
    const tau = Math.PI * 2;
    const difference = next.yaw - state.yaw;
    target.yaw = state.yaw + ((((difference + Math.PI) % tau) + tau) % tau - Math.PI);
    target.pitch = next.pitch;
    target.zoom = next.zoom;
    manualOrbit = false;
    requestDraw();
  }

  async function loadThree() {
    if (opts.three?.THREE && opts.three?.OrbitControls) return [opts.three.THREE, opts.three.OrbitControls];
    const sources = [
      ["three", "three/addons/controls/OrbitControls.js"],
      ["https://esm.sh/three@0.170.0", "https://esm.sh/three@0.170.0/examples/jsm/controls/OrbitControls.js"],
    ];
    let failure;
    for (const [core, addon] of sources) {
      try {
        const [THREE, controls] = await Promise.all([import(core), import(addon)]);
        return [THREE, controls.OrbitControls];
      } catch (error) {
        failure = error;
      }
    }
    throw failure;
  }

  async function startWebGL() {
    if (opts.force2D) return;
    const candidate = makeCanvas(document, "ditto3d-webgl");
    try {
      const gl = candidate.getContext("webgl2", { alpha: true, premultipliedAlpha: true, antialias: true, powerPreference: "low-power" });
      if (!gl) return;
      const [THREE, OrbitControls] = await loadThree();
      if (disposed || gl.isContextLost()) return;
      webglCanvas = candidate;
      webglCanvas.style.visibility = "hidden";
      root.insertBefore(webglCanvas, caption);
      renderer = buildWebGL(THREE, OrbitControls, candidate, gl, document, input);
      lostContext = (event) => {
        event.preventDefault();
        useFallback();
      };
      webglCanvas.addEventListener("webglcontextlost", lostContext);
      if (width && height) renderer.resize(width, height, pixelRatio);
      requestDraw();
    } catch {
      useFallback();
    }
  }

  const observer = win.ResizeObserver ? new win.ResizeObserver(resize) : null;
  observer?.observe(root);
  const intersection = win.IntersectionObserver ? new win.IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    if (visible) requestDraw();
  }) : null;
  intersection?.observe(root);
  win.addEventListener("resize", resize);
  const onPreference = (event) => {
    reduced = screenshot || Boolean(event.matches);
    requestDraw();
  };
  if (opts.reducedMotion === undefined) preference?.addEventListener?.("change", onPreference);
  resize();
  setUpdate(opts.update ?? 1);
  const ready = startWebGL().then(() => {
    if (!disposed) {
      try { opts.onReady?.({ webgl: Boolean(renderer) }); } catch { /* ignore consumer errors */ }
    }
  });

  return {
    ready,
    setMode(next) {
      const resolved = resolveMode(next);
      if (disposed || !resolved) return;
      mode = resolved;
      Object.assign(target, modeTargets(resolved));
      requestDraw();
    },
    getMode() { return mode; },
    setUpdate,
    setMorph(t) {
      if (disposed || !Number.isFinite(Number(t))) return undefined;
      morphAuto = false;
      target.morphT = clamp(Number(t));
      requestDraw();
      return morphArchitecture(target.morphT);
    },
    setMorphAuto(flag = true) {
      if (disposed) return;
      const next = Boolean(flag);
      if (next && !morphAuto) autoClock = AUTO.hold + state.morphT * AUTO.rise;
      morphAuto = next;
      requestDraw();
    },
    getMorph() { return morphInfo(); },
    setScrollCamera(chapterProgress) {
      if (disposed || dragging || win.performance.now() < orbitPauseUntil || !Number.isFinite(chapterProgress)) return;
      const position = clamp(chapterProgress) * (SCROLL_CAMERAS.length - 1);
      const index = Math.min(Math.floor(position), SCROLL_CAMERAS.length - 2);
      const blend = position - index;
      const a = CAMERAS[SCROLL_CAMERAS[index]];
      const b = CAMERAS[SCROLL_CAMERAS[index + 1]];
      pointCamera({ yaw: lerp(a.yaw, b.yaw, blend), pitch: lerp(a.pitch, b.pitch, blend), zoom: lerp(a.zoom, b.zoom, blend) });
    },
    setCameraPreset(name) {
      if (!disposed && Object.hasOwn(CAMERAS, name)) pointCamera(CAMERAS[name]);
    },
    resize,
    setReducedMotion(flag) {
      if (disposed) return;
      reduced = screenshot || Boolean(flag);
      requestDraw();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      win.cancelAnimationFrame(frameId);
      win.removeEventListener("resize", resize);
      preference?.removeEventListener?.("change", onPreference);
      root.removeEventListener("pointermove", onHoverMove);
      root.removeEventListener("pointerleave", onHoverLeave);
      observer?.disconnect();
      intersection?.disconnect();
      useFallback();
      root.remove();
    },
    isWebGL() { return Boolean(renderer); },
  };
}
