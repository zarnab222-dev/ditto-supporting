// ambient 3d live neural telemetry stage for the ditto 6 live tracker hero.
// zero-build vanilla es module: three + OrbitControls come from the page import map
// ("three", "three/addons/"), falling back to esm.sh, then to a 2d canvas renderer.

export const PALETTE = Object.freeze({
  obsidian: "#070A0F",
  cobalt: "#4F8BE8", // Med
  gold: "#F5D04C", // Large
  chalk: "#EDF2F8", // brackets, rings, labels
  slate: "#2E3746", // lookup embeddings
});

// parameter counts mirror dashboard/ditto6-3d/js/data.js ARCH_SPECS.
export const ARCHS = Object.freeze({
  large: Object.freeze({
    key: "large", name: "Large", layers: 6, d: 384, ffn: 4, heads: 8,
    total: 20686674, body: 10646784, embeddings: 7607040, color: PALETTE.gold,
  }),
  med: Object.freeze({
    key: "med", name: "Med", layers: 4, d: 256, ffn: 3, heads: 8,
    total: 9668978, body: 2633728, embeddings: 5705280, color: PALETTE.cobalt,
  }),
});

const THREE_VERSION = "0.170.0";
const TAU = Math.PI * 2;
const SMOOTH_TAU = 0.8; // seconds; exponential smoothing horizon for every telemetry channel
const FONT_STACK = '"Allo", "IBM Plex Sans", system-ui, sans-serif';

const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const finite = (x) => typeof x === "number" && Number.isFinite(x);
const fmtM = (n) => `${(n / 1e6).toFixed(2)}M`;
const archList = (arch) => (arch === "compare" ? [ARCHS.med, ARCHS.large] : [ARCHS[arch] || ARCHS.large]);
const normArch = (arch) => (arch === "med" || arch === "compare" ? arch : "large");

function hexRgb(hex) {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
const RAMP = [hexRgb(PALETTE.cobalt), hexRgb(PALETTE.chalk), hexRgb(PALETTE.gold)];

// cobalt (0) -> chalk (0.5) -> solar gold (1): blue-yellow axis stays legible for deutan vision.
export function rampRgb(t) {
  t = clamp(finite(t) ? t : 0.5, 0, 1);
  const [a, b, u] = t < 0.5 ? [RAMP[0], RAMP[1], t * 2] : [RAMP[1], RAMP[2], (t - 0.5) * 2];
  return a.map((v, i) => Math.round(v + (b[i] - v) * u));
}
const rgbCss = ([r, g, b], a = 1) => `rgba(${r},${g},${b},${a})`;

// ---------------------------------------------------------------------------
// telemetry model: raw targets in, smoothed render channels out (shared by gl + 2d).

function sanitizeTelemetry(prev, s = {}) {
  const next = { ...prev };
  if (typeof s.mode === "string") next.mode = s.mode;
  if (typeof s.active === "boolean") next.active = s.active;
  for (const k of ["anc", "vfLoss", "dps", "winProb"]) {
    if (k in s) next[k] = finite(s[k]) ? s[k] : null;
  }
  if ("stateLabel" in s) next.stateLabel = s.stateLabel == null ? "" : String(s.stateLabel).slice(0, 56);
  return next;
}

function targetsFor(t, vfLossScale) {
  const active = t.active !== false && t.mode !== "idle";
  const dps = active && finite(t.dps) ? Math.max(0, t.dps) : 0;
  // arc pulse frequency (hz): log-compressed so 1 dps and 400 dps both read clearly.
  const rate = active ? clamp(0.35 + 0.55 * Math.log10(1 + dps), 0.35, 2.2) : 0.16;
  let crownT = 0.5;
  let stability = 0.55;
  let aura = 0.55;
  const useWin = finite(t.winProb) && (t.mode === "ranked" || !finite(t.vfLoss));
  if (useWin) {
    crownT = clamp(t.winProb, 0, 1);
    stability = 0.85;
    aura = 0.7 + 0.6 * crownT; // redundant size cue alongside the colour ramp
  } else if (finite(t.vfLoss)) {
    const q = clamp(1 - Math.max(0, t.vfLoss) / vfLossScale, 0, 1);
    crownT = 0.5 + 0.5 * q; // chalk -> gold as value loss falls
    stability = q;
    aura = 0.6 + 0.6 * q;
  }
  return {
    rate,
    intensity: active ? clamp(0.55 + 0.15 * Math.log10(1 + dps), 0.55, 1) : 0.32,
    crownT,
    stability,
    aura,
    anc: finite(t.anc) ? clamp(t.anc, 0, 1) : 0,
  };
}

function createChannels() {
  return { rate: 0.16, intensity: 0.32, crownT: 0.5, stability: 0.55, aura: 0.55, anc: 0, phase: 0, time: 0 };
}

function stepChannels(ch, target, dt, snap) {
  const k = snap ? 1 : 1 - Math.exp(-dt / SMOOTH_TAU);
  for (const key of ["rate", "intensity", "crownT", "stability", "aura", "anc"]) {
    ch[key] += (target[key] - ch[key]) * k;
  }
  ch.phase = (ch.phase + ch.rate * dt) % 1; // integrate phase so rate changes never jump
  ch.time += dt;
}

// ---------------------------------------------------------------------------
// three loader

async function loadThree(opts) {
  if (opts.three?.THREE && opts.three?.OrbitControls) return [opts.three.THREE, opts.three.OrbitControls];
  const sources = [
    ["three", "three/addons/controls/OrbitControls.js"],
    [`https://esm.sh/three@${THREE_VERSION}`, `https://esm.sh/three@${THREE_VERSION}/examples/jsm/controls/OrbitControls.js`],
  ];
  let lastErr;
  for (const [core, addon] of sources) {
    try {
      const [THREE, oc] = await Promise.all([import(core), import(addon)]);
      if (THREE?.WebGLRenderer && oc?.OrbitControls) return [THREE, oc.OrbitControls];
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error("three unavailable");
}

// ---------------------------------------------------------------------------
// layout shared by both renderers (world units)

function towerLayout(spec, scale = 1) {
  const slabH = 0.24 * scale;
  const gap = 0.13 * scale;
  const width = (spec.d / 160) * scale; // 384d -> 2.4, 256d -> 1.6
  const depth = width * 0.5;
  // slate plinth height tracks the lookup-embedding share of the parameter budget.
  const baseH = (0.18 + 0.5 * (spec.embeddings / spec.total)) * scale;
  const stackH = spec.layers * slabH + (spec.layers - 1) * gap;
  const crownR = 0.3 * scale;
  const crownY = baseH + gap + stackH + 0.42 * scale + crownR;
  return { slabH, gap, width, depth, baseH, stackH, crownR, crownY, top: crownY + crownR * 1.4, scale };
}

// ---------------------------------------------------------------------------
// webgl renderer

function makeTextCanvas(lines, { color = PALETTE.chalk, size = 30, weight = 500, align = "left" } = {}) {
  const pad = 8;
  const c = document.createElement("canvas");
  const ctx = c.getContext("2d");
  const font = `${weight} ${size}px ${FONT_STACK}`;
  ctx.font = font;
  const w = Math.ceil(Math.max(...lines.map((l) => ctx.measureText(l).width), 1)) + pad * 2;
  const lh = Math.round(size * 1.2);
  c.width = w;
  c.height = lh * lines.length + pad * 2;
  ctx.font = font;
  ctx.fillStyle = color;
  ctx.textBaseline = "top";
  ctx.textAlign = align;
  lines.forEach((l, i) => ctx.fillText(l, align === "center" ? w / 2 : pad, pad + i * lh));
  return c;
}

function buildGL(THREE, OrbitControls, host, ctx) {
  const { opts, getState } = ctx;
  const renderer = new THREE.WebGLRenderer({
    antialias: true,
    alpha: true,
    powerPreference: "low-power",
    premultipliedAlpha: true,
    preserveDrawingBuffer: false,
  });
  renderer.setClearColor(0x000000, 0);
  renderer.setPixelRatio(Math.min(globalThis.devicePixelRatio || 1, opts.maxDpr));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  const canvas = renderer.domElement;
  canvas.setAttribute("aria-hidden", "true");
  Object.assign(canvas.style, { position: "absolute", inset: "0", width: "100%", height: "100%", display: "block", touchAction: "pan-y" });
  host.appendChild(canvas);

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(32, 1, 0.1, 100);
  camera.position.set(6, 3.2, 8);

  const controls = new OrbitControls(camera, canvas);
  controls.enableZoom = false;
  controls.enablePan = false;
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.rotateSpeed = 0.55;
  controls.minPolarAngle = 0.95;
  controls.maxPolarAngle = 1.42;
  controls.autoRotateSpeed = 0.55;
  controls.enabled = opts.interactive;
  canvas.style.touchAction = "pan-y"; // OrbitControls sets "none"; keep vertical page scroll on touch
  canvas.style.cursor = opts.interactive ? "grab" : "default";

  let resumeTimer = 0;
  let interacting = false;
  const onStart = () => {
    interacting = true;
    controls.autoRotate = false;
    canvas.style.cursor = "grabbing";
    clearTimeout(resumeTimer);
    ctx.wake();
  };
  const onEnd = () => {
    interacting = false;
    canvas.style.cursor = opts.interactive ? "grab" : "default";
    clearTimeout(resumeTimer);
    resumeTimer = setTimeout(() => { controls.autoRotate = opts.autoRotate && !ctx.isReduced(); }, 3500);
  };
  const onChange = () => { if (!ctx.isAnimating()) ctx.requestFrame(); };
  controls.addEventListener("start", onStart);
  controls.addEventListener("end", onEnd);
  controls.addEventListener("change", onChange);

  const disposables = [];
  const track = (x) => (disposables.push(x), x);
  const col = (hex) => new THREE.Color(hex);

  // --- floor: polar rings + spokes + faint cartesian grid, radially faded ---
  const floorMat = track(new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    uniforms: { uColor: { value: col(PALETTE.chalk) }, uR: { value: 4.6 }, uOpacity: { value: 0.22 } },
    vertexShader: `attribute float aW; varying float vR; varying float vW;
      void main(){ vR = length(position.xz); vW = aW; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }`,
    fragmentShader: `uniform vec3 uColor; uniform float uR; uniform float uOpacity; varying float vR; varying float vW;
      void main(){ float a = uOpacity * vW * (1.0 - smoothstep(uR*0.35, uR, vR)); gl_FragColor = vec4(uColor, a);
      #include <colorspace_fragment>
      }`,
  }));
  function buildFloor(R) {
    const pts = [];
    const w = [];
    const seg = (a, b, weight) => { pts.push(...a, ...b); w.push(weight, weight); };
    for (let ring = 1; ring <= 6; ring++) {
      const r = (R * ring) / 6;
      const weight = ring % 2 === 0 ? 1 : 0.55;
      for (let i = 0; i < 96; i++) {
        const a0 = (i / 96) * TAU, a1 = ((i + 1) / 96) * TAU;
        seg([Math.cos(a0) * r, 0, Math.sin(a0) * r], [Math.cos(a1) * r, 0, Math.sin(a1) * r], weight);
      }
    }
    for (let i = 0; i < 12; i++) {
      const a = (i / 12) * TAU;
      seg([Math.cos(a) * 0.35, 0, Math.sin(a) * 0.35], [Math.cos(a) * R, 0, Math.sin(a) * R], i % 3 === 0 ? 0.8 : 0.4);
    }
    const step = R / 6;
    for (let x = -R; x <= R + 1e-6; x += step) {
      seg([x, -0.002, -R], [x, -0.002, R], 0.22);
      seg([-R, -0.002, x], [R, -0.002, x], 0.22);
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.Float32BufferAttribute(pts, 3));
    g.setAttribute("aW", new THREE.Float32BufferAttribute(w, 1));
    return g;
  }
  const floor = new THREE.LineSegments(buildFloor(4.6), floorMat);
  scene.add(floor);

  // anc progress arc on the polar floor (chalk, drawn as a partial ring).
  const ANC_SEG = 160;
  const ancPts = [];
  for (let i = 0; i <= ANC_SEG; i++) {
    const a = -Math.PI / 2 + (i / ANC_SEG) * TAU;
    ancPts.push(Math.cos(a), 0.003, Math.sin(a));
  }
  const ancGeo = track(new THREE.BufferGeometry());
  ancGeo.setAttribute("position", new THREE.Float32BufferAttribute(ancPts, 3));
  const ancMat = track(new THREE.LineBasicMaterial({ color: col(PALETTE.chalk), transparent: true, opacity: 0.75, depthWrite: false }));
  const ancLine = new THREE.Line(ancGeo, ancMat);
  ancLine.scale.setScalar(2.2);
  scene.add(ancLine);

  // --- shared sprite texture for glows ---
  const glowCanvas = document.createElement("canvas");
  glowCanvas.width = glowCanvas.height = 128;
  {
    const g = glowCanvas.getContext("2d");
    const grd = g.createRadialGradient(64, 64, 0, 64, 64, 64);
    grd.addColorStop(0, "rgba(255,255,255,1)");
    grd.addColorStop(0.25, "rgba(255,255,255,0.55)");
    grd.addColorStop(1, "rgba(255,255,255,0)");
    g.fillStyle = grd;
    g.fillRect(0, 0, 128, 128);
  }
  const glowTex = track(new THREE.CanvasTexture(glowCanvas));
  glowTex.colorSpace = THREE.SRGBColorSpace;

  const arcVS = `attribute float aT; varying float vT; void main(){ vT = aT; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }`;
  const arcFS = `uniform vec3 uColor; uniform float uPhase; uniform float uI; varying float vT;
    void main(){ float d = fract(vT - uPhase); d = min(d, 1.0 - d);
      float a = uI * (0.3 + 0.7 * exp(-d*d*60.0)); gl_FragColor = vec4(uColor, a);
      #include <colorspace_fragment>
    }`;

  // --- towers ---
  let towers = [];
  const towerRoot = new THREE.Group();
  scene.add(towerRoot);
  let labelSprite = null;

  function textSprite(lines, style, worldH) {
    const c = makeTextCanvas(lines, style);
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.minFilter = THREE.LinearFilter;
    tex.generateMipmaps = false;
    const mat = new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false, depthWrite: false });
    const s = new THREE.Sprite(mat);
    s.scale.set((worldH * c.width) / c.height, worldH, 1);
    s.renderOrder = 10;
    s.userData.dispose = () => { tex.dispose(); mat.dispose(); };
    return s;
  }

  function buildTower(spec, scale, offsetX) {
    const L = towerLayout(spec, scale);
    const group = new THREE.Group();
    group.position.x = offsetX;
    const local = [];
    const own = (x) => (local.push(x), x);
    const color = col(spec.color);

    // slate embedding plinth
    const baseGeo = own(new THREE.BoxGeometry(L.width * 1.08, L.baseH, L.depth * 1.3));
    const baseMat = own(new THREE.MeshBasicMaterial({ color: col(PALETTE.slate), transparent: true, opacity: 0.82 }));
    const base = new THREE.Mesh(baseGeo, baseMat);
    base.position.y = L.baseH / 2;
    group.add(base);
    const baseEdgeGeo = own(new THREE.EdgesGeometry(baseGeo));
    const baseEdgeMat = own(new THREE.LineBasicMaterial({ color: col(PALETTE.chalk), transparent: true, opacity: 0.28 }));
    const baseEdge = new THREE.LineSegments(baseEdgeGeo, baseEdgeMat);
    baseEdge.position.copy(base.position);
    group.add(baseEdge);

    // transformer layer slabs with ffn cores
    const slabGeo = own(new THREE.BoxGeometry(L.width, L.slabH, L.depth));
    const slabEdgeGeo = own(new THREE.EdgesGeometry(slabGeo));
    const coreGeo = own(new THREE.BoxGeometry(L.width * 0.92, L.slabH * 0.34, L.depth * Math.min(0.95, (0.2 * spec.ffn))));
    const slabMat = own(new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.16, depthWrite: false }));
    const slabEdgeMat = own(new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.95 }));
    const coreMat = own(new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.5, blending: THREE.AdditiveBlending, depthWrite: false }));
    const slabYs = [];
    for (let i = 0; i < spec.layers; i++) {
      const y = L.baseH + L.gap + L.slabH / 2 + i * (L.slabH + L.gap);
      slabYs.push(y);
      const slab = new THREE.Mesh(slabGeo, slabMat);
      slab.position.y = y;
      const edge = new THREE.LineSegments(slabEdgeGeo, slabEdgeMat);
      edge.position.y = y;
      const core = new THREE.Mesh(coreGeo, coreMat);
      core.position.y = y;
      group.add(slab, edge, core);
    }

    // 8 attention heads: cubic bezier arcs looping out from the stack, one per head azimuth
    const arcs = [];
    const arcColor = color.clone().lerp(col(PALETTE.chalk), 0.35);
    const yLo = slabYs[0];
    const yHi = slabYs[slabYs.length - 1];
    const rx = L.width * 0.5;
    const rz = L.depth * 0.5;
    for (let h = 0; h < spec.heads; h++) {
      const a = (h / spec.heads) * TAU + Math.PI / spec.heads;
      const ca = Math.cos(a), sa = Math.sin(a);
      const edgeX = ca * rx, edgeZ = sa * rz;
      const out = (0.75 + 0.25 * (h % 2)) * scale * 1.15;
      const curve = new THREE.CubicBezierCurve3(
        new THREE.Vector3(edgeX, yLo, edgeZ),
        new THREE.Vector3(edgeX + ca * out, yLo + (yHi - yLo) * 0.15, edgeZ + sa * out),
        new THREE.Vector3(edgeX + ca * out * 1.1, yHi + 0.3 * scale, edgeZ + sa * out * 1.1),
        new THREE.Vector3(edgeX * 0.6, yHi + L.slabH * 0.5, edgeZ * 0.6),
      );
      const pts = curve.getPoints(64);
      const g = own(new THREE.BufferGeometry().setFromPoints(pts));
      g.setAttribute("aT", new THREE.Float32BufferAttribute(pts.map((_, i) => i / 64), 1));
      const m = own(new THREE.ShaderMaterial({
        transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
        uniforms: { uColor: { value: arcColor }, uPhase: { value: 0 }, uI: { value: 0.5 } },
        vertexShader: arcVS, fragmentShader: arcFS,
      }));
      group.add(new THREE.Line(g, m));
      arcs.push({ curve, mat: m, offset: h / spec.heads });
    }
    const beadGeo = own(new THREE.BufferGeometry());
    beadGeo.setAttribute("position", new THREE.Float32BufferAttribute(new Float32Array(spec.heads * 3), 3));
    const beadMat = own(new THREE.PointsMaterial({
      map: glowTex, color: col(PALETTE.chalk), size: 0.34 * scale, sizeAttenuation: true, transparent: true,
      depthWrite: false, blending: THREE.AdditiveBlending,
    }));
    const beads = new THREE.Points(beadGeo, beadMat);
    group.add(beads);

    // value-head crystal crown + aura
    const crownGeo = own(new THREE.OctahedronGeometry(L.crownR, 0));
    const crownMat = own(new THREE.MeshBasicMaterial({ color: col(PALETTE.chalk), transparent: true, opacity: 0.35, depthWrite: false }));
    const crown = new THREE.Mesh(crownGeo, crownMat);
    crown.scale.y = 1.4;
    crown.position.y = L.crownY;
    const crownEdgeGeo = own(new THREE.EdgesGeometry(crownGeo));
    const crownEdgeMat = own(new THREE.LineBasicMaterial({ color: col(PALETTE.chalk), transparent: true, opacity: 1 }));
    crown.add(new THREE.LineSegments(crownEdgeGeo, crownEdgeMat));
    const auraMat = own(new THREE.SpriteMaterial({ map: glowTex, color: col(PALETTE.chalk), transparent: true, opacity: 0.5, depthWrite: false, blending: THREE.AdditiveBlending }));
    const aura = new THREE.Sprite(auraMat);
    aura.position.y = L.crownY;
    group.add(crown, aura);

    // 3b1b chalk dimension brackets, billboarded to the camera's right of the monolith
    const br = new THREE.Group();
    const brPts = [];
    const tick = 0.09 * scale;
    const bx = 0;
    const y0 = slabYs[0] - L.slabH / 2;
    const y1 = yHi + L.slabH / 2;
    const ym = (y0 + y1) / 2;
    // vertical curly-ish bracket for L (straight segments + centre notch)
    brPts.push(bx, y0, 0, bx + tick, y0, 0, bx + tick, y0, 0, bx + tick, ym - tick, 0, bx + tick, ym - tick, 0, bx + tick * 2, ym, 0,
      bx + tick * 2, ym, 0, bx + tick, ym + tick, 0, bx + tick, ym + tick, 0, bx + tick, y1, 0, bx + tick, y1, 0, bx, y1, 0);
    const brGeo = own(new THREE.BufferGeometry());
    brGeo.setAttribute("position", new THREE.Float32BufferAttribute(brPts, 3));
    const brMat = own(new THREE.LineBasicMaterial({ color: col(PALETTE.chalk), transparent: true, opacity: 0.92, depthTest: false }));
    const brLines = new THREE.LineSegments(brGeo, brMat);
    brLines.renderOrder = 9;
    br.add(brLines);
    const labelH = 0.3 * Math.max(scale, 0.8);
    const lblL = textSprite([`L = ${spec.layers}`], { size: 34, weight: 600 }, labelH);
    lblL.center.set(0, 0.5);
    lblL.position.set(bx + tick * 3, ym + labelH * 0.55, 0);
    const lblD = textSprite([`d = ${spec.d}`, `${fmtM(spec.body)} body`], { size: 30 }, labelH * 2);
    lblD.center.set(0, 0.5);
    lblD.position.set(bx + tick * 3, ym - labelH * 0.75, 0);
    br.add(lblL, lblD);
    // horizontal d bracket under the stack (in tower space, faces +z then billboarded too)
    const name = textSprite([`${spec.name} · ${spec.layers}L × ${spec.d}d × ${spec.ffn}× FFN`], { size: 30, color: spec.color, weight: 600 }, 0.24 * Math.max(scale, 0.8));
    name.center.set(0.5, 1);
    scene.add(name);
    scene.add(br);

    towerRoot.add(group);
    const sprites = [lblL, lblD, name];
    return {
      spec, L, group, name, arcs, beads, crown, crownMat, crownEdgeMat, aura, auraMat, brackets: br, ym,
      halfW: Math.max(L.width * 0.5, L.depth * 0.65),
      dispose() {
        towerRoot.remove(group);
        scene.remove(br, name);
        sprites.forEach((s) => s.userData.dispose());
        local.forEach((x) => x.dispose());
      },
    };
  }

  function rebuild(arch) {
    towers.forEach((t) => t.dispose());
    const specs = archList(arch);
    if (specs.length === 2) {
      towers = [buildTower(specs[0], 0.72, -1.95), buildTower(specs[1], 0.72, 1.95)];
    } else {
      towers = [buildTower(specs[0], 1, 0)];
    }
    rebuildLabel();
    fit();
  }

  let lastLabel = null;
  function rebuildLabel() {
    const text = opts.showStateLabel ? getState().telemetry.stateLabel || "" : "";
    if (text === lastLabel && labelSprite) return;
    lastLabel = text;
    if (labelSprite) { scene.remove(labelSprite); labelSprite.userData.dispose(); labelSprite = null; }
    if (!text) return;
    labelSprite = textSprite([text.toLowerCase()], { size: 30, color: PALETTE.chalk }, 0.22);
    labelSprite.center.set(0.5, 1);
    labelSprite.material.opacity = 0.72;
    scene.add(labelSprite);
  }

  // exact frustum fit of a yaw-invariant cylinder (towers + arcs + brackets) so auto-orbit never clips.
  const fitDir = new THREE.Vector3();
  const fitR = new THREE.Vector3();
  const fitU = new THREE.Vector3();
  const fitP = new THREE.Vector3();
  function fit() {
    const w = host.clientWidth || 1;
    const h = host.clientHeight || 1;
    camera.aspect = w / h;
    let x0 = Infinity, x1 = -Infinity, yTop = 0, reach = 0;
    for (const t of towers) {
      const r = t.halfW + 1.45 * t.L.scale;
      x0 = Math.min(x0, t.group.position.x - r);
      x1 = Math.max(x1, t.group.position.x + r);
      yTop = Math.max(yTop, t.L.top);
      reach = Math.max(reach, r);
    }
    const yBot = -0.62; // name + state captions under the floor line
    const cx = (x0 + x1) / 2;
    const radius = Math.max(reach, (x1 - x0) / 2);
    const center = new THREE.Vector3(cx, (yTop + yBot) / 2, 0);
    fitDir.copy(camera.position).sub(controls.target);
    if (!(fitDir.lengthSq() > 1e-9)) fitDir.set(0.6, 0.32, 0.8);
    fitDir.normalize();
    fitR.set(0, 1, 0).cross(fitDir).normalize();
    fitU.copy(fitDir).cross(fitR).normalize();
    const tanV = Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2);
    const tanH = tanV * camera.aspect;
    const pad = opts.fitPadding;
    let dist = 0;
    for (let i = 0; i < 24; i++) {
      const a = (i / 24) * TAU;
      for (const y of [yBot, yTop]) {
        fitP.set(cx + Math.cos(a) * radius, y, Math.sin(a) * radius).sub(center);
        const along = fitP.dot(fitDir);
        dist = Math.max(dist, along + Math.abs(fitP.dot(fitR)) / (tanH * pad), along + Math.abs(fitP.dot(fitU)) / (tanV * pad));
      }
    }
    controls.target.copy(center);
    camera.position.copy(center).addScaledVector(fitDir, dist);
    camera.near = Math.max(0.05, dist - radius * 2);
    camera.far = dist + radius * 3;
    camera.updateProjectionMatrix();
    controls.update();
  }

  function resize() {
    const w = host.clientWidth;
    const h = host.clientHeight;
    if (!w || !h) return;
    renderer.setPixelRatio(Math.min(globalThis.devicePixelRatio || 1, opts.maxDpr));
    renderer.setSize(w, h, false);
    fit();
  }

  const tmp = new THREE.Vector3();
  const right = new THREE.Vector3();
  const crownColor = new THREE.Color();
  function render(dt, ch) {
    controls.update(dt);
    rebuildLabel();
    const [r, g, b] = rampRgb(ch.crownT);
    crownColor.setRGB(r / 255, g / 255, b / 255, THREE.SRGBColorSpace);
    // yaw-only billboard keeps brackets world-vertical, parallel to the monolith edges
    const yaw = Math.atan2(camera.position.x - controls.target.x, camera.position.z - controls.target.z);
    right.set(Math.cos(yaw), 0, -Math.sin(yaw));
    const breathe = 0.5 + 0.5 * Math.sin(ch.time * TAU * 0.12);
    for (const t of towers) {
      for (const a of t.arcs) {
        a.mat.uniforms.uPhase.value = (ch.phase + a.offset * 0.5) % 1;
        a.mat.uniforms.uI.value = ch.intensity * (0.85 + 0.15 * breathe);
      }
      const pos = t.beads.geometry.attributes.position;
      t.arcs.forEach((a, i) => {
        a.curve.getPoint((ch.phase + a.offset * 0.5) % 1, tmp);
        pos.setXYZ(i, tmp.x, tmp.y, tmp.z);
      });
      pos.needsUpdate = true;
      t.beads.material.opacity = 0.35 + 0.65 * ch.intensity;

      // crown: steadier + crisper as stability rises; jitter amplitude shrinks with value loss
      const wobble = (1 - ch.stability) * 0.12;
      t.crown.rotation.y += dt * (0.25 + 0.4 * (1 - ch.stability));
      t.crown.rotation.z = Math.sin(ch.time * 2.3) * wobble;
      t.crown.position.y = t.L.crownY + Math.sin(ch.time * 1.1) * 0.03 * t.L.scale;
      t.crownMat.color.copy(crownColor);
      t.crownMat.opacity = 0.22 + 0.4 * ch.stability;
      t.crownEdgeMat.color.copy(crownColor);
      t.auraMat.color.copy(crownColor);
      t.auraMat.opacity = 0.25 + 0.35 * ch.stability + 0.08 * breathe;
      const s = t.L.crownR * 5 * ch.aura;
      t.aura.scale.set(s, s, 1);
      t.aura.position.y = t.crown.position.y;

      // billboard brackets to the screen-right of the monolith
      t.brackets.rotation.set(0, yaw, 0);
      const front = t.L.depth * 0.65 + 0.08;
      t.name.position.set(t.group.position.x + Math.sin(yaw) * front, -0.04, Math.cos(yaw) * front);
      t.brackets.position.set(t.group.position.x, 0, 0).addScaledVector(right, t.halfW + 0.6 * t.L.scale);
    }
    if (labelSprite) {
      const mid = towers.length ? (towers[0].group.position.x + towers[towers.length - 1].group.position.x) / 2 : 0;
      const front = Math.max(...towers.map((t) => t.L.depth * 0.65), 0) + 0.08;
      labelSprite.position.set(mid + Math.sin(yaw) * front, -0.34, Math.cos(yaw) * front);
    }
    ancLine.geometry.setDrawRange(0, Math.round(ch.anc * ANC_SEG) + 1);
    ancLine.visible = ch.anc > 0.004;
    renderer.render(scene, camera);
  }

  return {
    canvas,
    rebuild,
    resize,
    render,
    setReduced(reduced) {
      controls.autoRotate = opts.autoRotate && !reduced && !interacting;
      controls.enableDamping = !reduced;
    },
    dispose() {
      clearTimeout(resumeTimer);
      controls.removeEventListener("start", onStart);
      controls.removeEventListener("end", onEnd);
      controls.removeEventListener("change", onChange);
      controls.dispose();
      towers.forEach((t) => t.dispose());
      towers = [];
      if (labelSprite) labelSprite.userData.dispose();
      floor.geometry.dispose();
      disposables.forEach((x) => x.dispose());
      renderer.dispose();
      renderer.forceContextLoss?.();
      canvas.remove();
    },
  };
}

// ---------------------------------------------------------------------------
// 2d canvas fallback: same composition in a fixed oblique projection

function build2D(host, ctx) {
  const { opts, getState } = ctx;
  const canvas = document.createElement("canvas");
  canvas.setAttribute("aria-hidden", "true");
  Object.assign(canvas.style, { position: "absolute", inset: "0", width: "100%", height: "100%", display: "block" });
  host.appendChild(canvas);
  const g = canvas.getContext("2d");
  if (!g) throw new Error("2d canvas unavailable");
  let W = 1, H = 1, dpr = 1;
  let arch = "large";

  function resize() {
    W = host.clientWidth || 1;
    H = host.clientHeight || 1;
    dpr = Math.min(globalThis.devicePixelRatio || 1, opts.maxDpr);
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
  }

  function render(dt, ch) {
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, W, H);
    const specs = archList(arch);
    const compare = specs.length === 2;
    const sc = compare ? 0.72 : 1;
    const layouts = specs.map((s) => towerLayout(s, sc));
    const worldW = compare ? 8.2 : 5.6;
    const worldH = Math.max(...layouts.map((l) => l.top)) + 1.2;
    const u = Math.min(W / worldW, H / worldH) * 0.92; // px per world unit
    const cx = W / 2;
    const floorY = H / 2 + (worldH / 2 - 0.75) * u;
    const P = (x, y, z) => [cx + (x + z * 0.35) * u, floorY - (y - z * 0.18) * u]; // oblique projection
    const spin = ctx.isReduced() ? 0 : ch.time * 0.12;

    // polar floor (ellipses) + spokes
    g.lineWidth = 1;
    const fr = (compare ? 3.6 : 2.6) * u;
    for (let i = 1; i <= 5; i++) {
      g.strokeStyle = rgbCss(hexRgb(PALETTE.chalk), (i % 2 ? 0.1 : 0.2) * (1 - i / 7));
      g.beginPath();
      g.ellipse(cx, floorY, (fr * i) / 5, (fr * i) / 5 * 0.3, 0, 0, TAU);
      g.stroke();
    }
    for (let i = 0; i < 12; i++) {
      const a = (i / 12) * TAU + spin;
      g.strokeStyle = rgbCss(hexRgb(PALETTE.chalk), 0.08);
      g.beginPath();
      g.moveTo(cx, floorY);
      g.lineTo(cx + Math.cos(a) * fr, floorY + Math.sin(a) * fr * 0.3);
      g.stroke();
    }
    if (ch.anc > 0.004) {
      g.strokeStyle = rgbCss(hexRgb(PALETTE.chalk), 0.75);
      g.lineWidth = 2;
      g.beginPath();
      g.ellipse(cx, floorY, fr * 0.42, fr * 0.42 * 0.3, 0, -Math.PI / 2, -Math.PI / 2 + ch.anc * TAU);
      g.stroke();
    }

    const crown = rampRgb(ch.crownT);
    let labelY = floorY;
    specs.forEach((spec, idx) => {
      const L = layouts[idx];
      const ox = compare ? (idx === 0 ? -1.95 : 1.95) : 0;
      const rgb = hexRgb(spec.color);
      const box = (x0, y0, w, h, d, fill, stroke, lw = 1) => {
        const f = [P(x0, y0, d / 2), P(x0 + w, y0, d / 2), P(x0 + w, y0 + h, d / 2), P(x0, y0 + h, d / 2)];
        const top = [P(x0, y0 + h, d / 2), P(x0 + w, y0 + h, d / 2), P(x0 + w, y0 + h, -d / 2), P(x0, y0 + h, -d / 2)];
        const side = [P(x0 + w, y0, d / 2), P(x0 + w, y0, -d / 2), P(x0 + w, y0 + h, -d / 2), P(x0 + w, y0 + h, d / 2)];
        for (const poly of [f, top, side]) {
          g.beginPath();
          poly.forEach(([px, py], i) => (i ? g.lineTo(px, py) : g.moveTo(px, py)));
          g.closePath();
          if (fill) { g.fillStyle = fill; g.fill(); }
          if (stroke) { g.strokeStyle = stroke; g.lineWidth = lw; g.stroke(); }
        }
      };
      const x0 = ox - L.width / 2;
      box(ox - (L.width * 1.08) / 2, 0, L.width * 1.08, L.baseH, L.depth * 1.3, rgbCss(hexRgb(PALETTE.slate), 0.85), rgbCss(hexRgb(PALETTE.chalk), 0.25));
      const ys = [];
      for (let i = 0; i < spec.layers; i++) {
        const y = L.baseH + L.gap + i * (L.slabH + L.gap);
        ys.push(y + L.slabH / 2);
        box(x0, y, L.width, L.slabH, L.depth, rgbCss(rgb, 0.16), rgbCss(rgb, 0.95), 1.2);
      }
      // attention arcs: quadratic curves fanning out, with a travelling bead per head
      const yLo = ys[0], yHi = ys[ys.length - 1];
      g.save();
      g.globalCompositeOperation = "lighter";
      for (let h = 0; h < spec.heads; h++) {
        const a = (h / spec.heads) * TAU + spin;
        const side = Math.cos(a);
        const reach = (0.6 + 0.35 * Math.abs(Math.sin(a))) * sc * 1.3;
        const ex = ox + side * L.width * 0.5;
        const s0 = P(ex, yLo, Math.sin(a) * L.depth * 0.5);
        const c0 = P(ex + side * reach, (yLo + yHi) / 2 + 0.3 * sc, Math.sin(a) * reach);
        const e0 = P(ox + side * L.width * 0.3, yHi, Math.sin(a) * L.depth * 0.3);
        g.strokeStyle = rgbCss(rgb, 0.2 * ch.intensity + 0.08);
        g.lineWidth = 1.2;
        g.beginPath();
        g.moveTo(...s0);
        g.quadraticCurveTo(...c0, ...e0);
        g.stroke();
        const t = (ch.phase + (h / spec.heads) * 0.5) % 1;
        const q = (i) => (1 - t) * (1 - t) * s0[i] + 2 * (1 - t) * t * c0[i] + t * t * e0[i];
        const bx = q(0), by = q(1);
        const r = 7 * sc * (0.6 + 0.4 * ch.intensity);
        const grd = g.createRadialGradient(bx, by, 0, bx, by, r);
        grd.addColorStop(0, rgbCss(rgb, 0.95 * ch.intensity));
        grd.addColorStop(1, rgbCss(rgb, 0));
        g.fillStyle = grd;
        g.fillRect(bx - r, by - r, r * 2, r * 2);
      }
      // crown aura + diamond
      const wob = (1 - ch.stability) * 0.12 * Math.sin(ch.time * 2.3);
      const [kx, ky] = P(ox, L.crownY + Math.sin(ch.time * 1.1) * 0.03 * sc, 0);
      const ar = L.crownR * 2.6 * ch.aura * u;
      const aura = g.createRadialGradient(kx, ky, 0, kx, ky, ar);
      aura.addColorStop(0, rgbCss(crown, 0.35 + 0.35 * ch.stability));
      aura.addColorStop(1, rgbCss(crown, 0));
      g.fillStyle = aura;
      g.fillRect(kx - ar, ky - ar, ar * 2, ar * 2);
      g.restore();
      const cr = L.crownR * u;
      g.save();
      g.translate(kx, ky);
      g.rotate(wob);
      g.beginPath();
      g.moveTo(0, -cr * 1.4); g.lineTo(cr, 0); g.lineTo(0, cr * 1.4); g.lineTo(-cr, 0); g.closePath();
      g.fillStyle = rgbCss(crown, 0.25 + 0.4 * ch.stability);
      g.fill();
      g.strokeStyle = rgbCss(crown, 1);
      g.lineWidth = 1.4;
      g.stroke();
      g.restore();

      // chalk brackets + labels to the right
      const [rx0, ry0] = P(ox + L.width / 2 + 0.35 * sc + L.depth * 0.25, ys[0] - L.slabH / 2, 0);
      const [, ry1] = P(0, yHi + L.slabH / 2, 0);
      const tk = 6;
      const ym = (ry0 + ry1) / 2;
      g.strokeStyle = PALETTE.chalk;
      g.lineWidth = 1.4;
      g.beginPath();
      g.moveTo(rx0, ry0); g.lineTo(rx0 + tk, ry0); g.lineTo(rx0 + tk, ym + tk); g.lineTo(rx0 + tk * 2, ym);
      g.lineTo(rx0 + tk, ym - tk); g.lineTo(rx0 + tk, ry1); g.lineTo(rx0, ry1);
      g.stroke();
      const fs = Math.max(11, Math.round(13 * Math.min(1.25, u / 90) * (compare ? 0.9 : 1)));
      g.fillStyle = PALETTE.chalk;
      g.textBaseline = "middle";
      g.textAlign = "left";
      g.font = `600 ${fs}px ${FONT_STACK}`;
      g.fillText(`L = ${spec.layers}`, rx0 + tk * 3, ym - fs * 1.1);
      g.font = `500 ${fs}px ${FONT_STACK}`;
      g.fillText(`d = ${spec.d}`, rx0 + tk * 3, ym + fs * 0.1);
      g.fillText(`${fmtM(spec.body)} body`, rx0 + tk * 3, ym + fs * 1.3);
      g.textAlign = "center";
      g.fillStyle = spec.color;
      g.font = `600 ${fs}px ${FONT_STACK}`;
      const [nx, ny] = P(ox, 0, L.depth * 0.65);
      g.fillText(`${spec.name} · ${spec.layers}L × ${spec.d}d × ${spec.ffn}× FFN`, nx, ny + fs * 1.4);
      labelY = Math.max(labelY, ny + fs * 3.1);
    });

    const label = opts.showStateLabel ? getState().telemetry.stateLabel : "";
    if (label) {
      g.textAlign = "center";
      g.fillStyle = rgbCss(hexRgb(PALETTE.chalk), 0.72);
      g.font = `500 12px ${FONT_STACK}`;
      g.fillText(label.toLowerCase(), cx, Math.min(H - 10, labelY));
    }
  }

  return {
    canvas,
    rebuild(a) { arch = a; },
    resize,
    render,
    setReduced() {},
    dispose() { canvas.remove(); },
  };
}

// ---------------------------------------------------------------------------
// public entry

/**
 * mount the ambient 3d telemetry stage into `container`.
 * container: positioned (relative/absolute) block with a non-zero size; the stage appends one
 * absolutely-positioned full-bleed transparent <canvas> and never touches other children.
 *
 * opts: { arch = "large" | "med" | "compare", three = { THREE, OrbitControls }, forceFallback = false,
 *         autoRotate = true, interactive = true, maxDpr = 1.75, reducedMotion (bool, overrides media query),
 *         showStateLabel = true, vfLossScale = 1, fitPadding = 0.94 (fraction of frustum used), telemetry (initial state),
 *         onFallback(err) }
 */
export function createTracker3DHero(container, opts = {}) {
  if (!container || typeof container.appendChild !== "function") throw new TypeError("createTracker3DHero: container element required");
  const cfg = {
    autoRotate: opts.autoRotate !== false,
    interactive: opts.interactive !== false,
    maxDpr: clamp(finite(opts.maxDpr) ? opts.maxDpr : 1.75, 0.5, 1.75),
    showStateLabel: opts.showStateLabel !== false,
    vfLossScale: finite(opts.vfLossScale) && opts.vfLossScale > 0 ? opts.vfLossScale : 1,
    fitPadding: finite(opts.fitPadding) ? clamp(opts.fitPadding, 0.5, 1) : 0.94,
  };
  const state = {
    arch: normArch(opts.arch),
    telemetry: sanitizeTelemetry({ mode: "idle", active: false, anc: null, vfLoss: null, dps: null, winProb: null, stateLabel: "" }, opts.telemetry),
  };
  const ch = createChannels();
  let target = targetsFor(state.telemetry, cfg.vfLossScale);
  let impl = null;
  let isWebGL = false;
  let disposed = false;
  let raf = 0;
  let pending = 0;
  let last = 0;
  let onScreen = true;
  let snapNext = true;

  const mql = globalThis.matchMedia?.("(prefers-reduced-motion: reduce)");
  let reducedOverride = typeof opts.reducedMotion === "boolean" ? opts.reducedMotion : null;
  const isReduced = () => (reducedOverride ?? !!mql?.matches);
  const docHidden = () => !!globalThis.document?.hidden;
  const shouldAnimate = () => !disposed && !!impl && onScreen && !docHidden() && !isReduced();
  const now = () => globalThis.performance?.now?.() ?? Date.now();
  const raFn = globalThis.requestAnimationFrame?.bind(globalThis) ?? ((f) => setTimeout(() => f(now()), 16));
  const cafFn = globalThis.cancelAnimationFrame?.bind(globalThis) ?? clearTimeout;

  function frame(ts) {
    raf = 0;
    if (!impl || disposed) return;
    const dt = last ? clamp((ts - last) / 1000, 0, 0.1) : 1 / 60;
    last = ts;
    const reduced = isReduced();
    stepChannels(ch, target, reduced ? 0 : dt, snapNext || reduced);
    snapNext = false;
    impl.render(reduced ? 0 : dt, ch);
    if (shouldAnimate()) raf = raFn(frame);
    else last = 0;
  }
  function wake() {
    if (!raf && shouldAnimate()) { last = 0; raf = raFn(frame); }
  }
  // one-off render (reduced motion / offscreen updates / orbit drags while paused)
  function requestFrame() {
    if (raf || pending || disposed || !impl) return;
    pending = raFn((ts) => { pending = 0; if (!raf) frame(ts); });
  }
  function refresh() {
    if (shouldAnimate()) wake();
    else if (onScreen && !docHidden()) requestFrame();
  }

  const ctx = { opts: cfg, getState: () => state, isReduced, isAnimating: () => !!raf, requestFrame, wake };

  const onVisibility = () => { if (docHidden()) { if (raf) cafFn(raf); raf = 0; last = 0; } else refresh(); };
  const onMotion = () => { impl?.setReduced(isReduced()); refresh(); };
  globalThis.document?.addEventListener?.("visibilitychange", onVisibility);
  mql?.addEventListener?.("change", onMotion);

  let io = null;
  if (typeof globalThis.IntersectionObserver === "function") {
    io = new IntersectionObserver((entries) => {
      onScreen = entries[entries.length - 1].isIntersecting;
      if (!onScreen && raf) { cafFn(raf); raf = 0; last = 0; }
      refresh();
    }, { threshold: 0 });
    io.observe(container);
  }
  let ro = null;
  const onWinResize = () => api.resize();
  if (typeof globalThis.ResizeObserver === "function") {
    ro = new ResizeObserver(onWinResize);
    ro.observe(container);
  } else {
    globalThis.addEventListener?.("resize", onWinResize);
  }

  function mount(next, gl) {
    impl = next;
    isWebGL = gl;
    impl.setReduced(isReduced());
    impl.rebuild(state.arch);
    impl.resize();
    snapNext = true;
    refresh();
  }

  function fallback(err) {
    if (disposed) return;
    try { impl?.dispose(); } catch { /* already torn down */ }
    impl = null;
    try {
      mount(build2D(container, ctx), false);
    } catch (e2) {
      impl = null; // no canvas at all (e.g. headless); api stays a safe no-op
    }
    opts.onFallback?.(err);
  }

  const ready = (async () => {
    const hasDom = typeof globalThis.document?.createElement === "function";
    if (!hasDom) return { isWebGL: false };
    if (opts.forceFallback) { fallback(new Error("forceFallback")); return { isWebGL }; }
    try {
      const [THREE, OrbitControls] = await loadThree(opts);
      if (disposed) return { isWebGL: false };
      if (globalThis.document?.fonts?.ready) {
        await Promise.race([globalThis.document.fonts.ready, new Promise((r) => setTimeout(r, 800))]);
      }
      if (disposed) return { isWebGL: false };
      const gl = buildGL(THREE, OrbitControls, container, ctx);
      gl.canvas.addEventListener("webglcontextlost", (e) => { e.preventDefault(); fallback(new Error("webgl context lost")); }, { once: true });
      mount(gl, true);
    } catch (err) {
      fallback(err);
    }
    return { isWebGL };
  })();

  const api = {
    ready,
    get isWebGL() { return isWebGL; },
    get arch() { return state.arch; },
    get telemetry() { return { ...state.telemetry }; },
    setTelemetry(next) {
      if (disposed || !next || typeof next !== "object") return;
      state.telemetry = sanitizeTelemetry(state.telemetry, next);
      target = targetsFor(state.telemetry, cfg.vfLossScale);
      refresh();
    },
    setArch(arch) {
      const a = normArch(arch);
      if (disposed || a === state.arch) return;
      state.arch = a;
      impl?.rebuild(a);
      refresh();
    },
    setReducedMotion(reduced) {
      reducedOverride = typeof reduced === "boolean" ? reduced : null;
      if (raf && isReduced()) { cafFn(raf); raf = 0; last = 0; }
      onMotion();
    },
    resize() {
      if (disposed || !impl) return;
      impl.resize();
      requestFrame();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      if (raf) cafFn(raf);
      if (pending) cafFn(pending);
      raf = pending = 0;
      io?.disconnect();
      ro?.disconnect();
      globalThis.removeEventListener?.("resize", onWinResize);
      globalThis.document?.removeEventListener?.("visibilitychange", onVisibility);
      mql?.removeEventListener?.("change", onMotion);
      try { impl?.dispose(); } catch { /* best effort */ }
      impl = null;
    },
  };
  return api;
}

export default createTracker3DHero;
