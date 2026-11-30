"use client";
// CaliTerrain: the model's read of the trend drawn as a 3D dotted landscape, seen from one fixed angle.
// Time runs along the front edge, price recedes into depth (higher prices further back), and the sheet
// rises into hills where the model reads up (activation) and sinks into valleys where it reads down
// (inhibition). The white line is each candle's close, walking across the landscape.
//
// Calibrated reads usually sit close to 50%, so the height is magnified automatically until the
// strongest read in view is clearly visible; the panel always shows the unscaled numbers.
import { useEffect, useMemo, useRef, useState } from "react";
import * as THREE from "three";
import { Line2 } from "three/examples/jsm/lines/Line2.js";
import { LineGeometry } from "three/examples/jsm/lines/LineGeometry.js";
import { LineMaterial } from "three/examples/jsm/lines/LineMaterial.js";
import { Activity, Bell, ChevronDown, ChevronUp, History, Loader2 } from "lucide-react";
import { selectTf } from "@/lib/data";
import { useStore } from "@/lib/store";
import { decimalsOf, fx, TFL } from "@/lib/format";
import {
  activationAt, CHART_TYPES, loadReadings, readingsForBars, setChartType, startBackfill, useReadings,
  type ChartType, type NCandle, type Reading, type Readings,
} from "@/lib/readings";

const UP = new THREE.Color("#3ddc97"), UP_HI = new THREE.Color("#b8fce2");
const DN = new THREE.Color("#8b7bff"), DN_HI = new THREE.Color("#d2c8ff");
const NONE = new THREE.Color("#8d94a0"), BASE = new THREE.Color("#7f8796");
const W = 16, D = 8.5, HMAX = 1.7;  // world: time span (x), price depth (z), max hill height (y)
const ROWS = 64, SUB = 4, MAX_BARS = 160;
// the one fixed view: from the front-left, above, looking down across the landscape
// (front-right, ~20 degrees off the time axis, ~32 degrees down: the newest bars come toward you at the bottom right)
const CAM_LOOK = new THREE.Vector3(0.4, -0.2, -0.2);
const CAM_POS = CAM_LOOK.clone().add(new THREE.Vector3(5.6, 10.6, 15.6).normalize().multiplyScalar(25));

type Bar = { time: number; open: number; high: number; low: number; close: number };
type Model = {
  bars: Bar[]; pMin: number; pMax: number; cols: number;
  field: Float32Array;      // cols x ROWS, height in [-1, 1] after relief
  env: Float32Array;        // cols x ROWS, closeness to where price was (1 = at it)
  has: Uint8Array;          // cols: 1 when a model read covers the column
  lineH: number[];          // landscape height under each bar's close
  readAt: { r: Reading | null; kind: NCandle["kind"] }[];
  gain: number;             // height magnification (1 = true scale)
  covered: number;          // bars with their own read
};

/** Resample the per-bar scenario curves onto one (time x price) grid. */
function buildModel(bars: Bar[], data: Readings, tfMin: number): Model | null {
  const shown = bars.slice(-MAX_BARS);
  if (shown.length < 2) return null;
  const byT = new Map(data.readings.map((r) => [Math.floor(r.t / 1000), r]));
  const readAt = readingsForBars(shown, byT, tfMin);

  let pMin = Infinity, pMax = -Infinity;
  for (const b of shown) { pMin = Math.min(pMin, b.low); pMax = Math.max(pMax, b.high); }
  const pad = (pMax - pMin) * 0.18 || pMax * 0.01;
  pMin -= pad; pMax += pad;
  const halfBand = (pMax - pMin) / 3.2;

  const nb = shown.length, cols = (nb - 1) * SUB + 1;
  const raw = new Float32Array(cols * ROWS), env = new Float32Array(cols * ROWS), has = new Uint8Array(cols);
  const val = (r: Reading, close: number, p: number) => activationAt(r, r.price + (p - close)) - 0.5;
  for (let c = 0; c < cols; c++) {
    const i = Math.floor(c / SUB), f = (c % SUB) / SUB, j = Math.min(nb - 1, i + 1);
    const close = shown[i].close * (1 - f) + shown[j].close * f;
    const a = readAt[i].r, b = readAt[j].r;
    has[c] = a || b ? 1 : 0;
    for (let k = 0; k < ROWS; k++) {
      const p = pMin + ((pMax - pMin) * k) / (ROWS - 1);
      const d = (p - close) / halfBand;
      const e = Math.exp(-d * d * 0.8);
      env[c * ROWS + k] = e;
      let v = 0;
      if (a && b) v = val(a, close, p) * (1 - f) + val(b, close, p) * f;
      else if (a || b) v = val((a || b)!, close, p);
      raw[c * ROWS + k] = v * (0.3 + 0.7 * e);
    }
  }
  // smooth in time and price so it reads as a landscape
  const sm = new Float32Array(raw.length);
  for (let c = 0; c < cols; c++) for (let k = 0; k < ROWS; k++) {
    let s = 0, w = 0;
    for (let dc = -4; dc <= 4; dc++) for (let dk = -2; dk <= 2; dk++) {
      const cc = c + dc, kk = k + dk;
      if (cc < 0 || cc >= cols || kk < 0 || kk >= ROWS) continue;
      const ww = (5 - Math.abs(dc)) * (3 - Math.abs(dk));
      s += raw[cc * ROWS + kk] * ww; w += ww;
    }
    sm[c * ROWS + k] = s / w;
  }
  let mx = 0;
  for (let q = 0; q < sm.length; q++) mx = Math.max(mx, Math.abs(sm[q]));
  const gain = Math.max(1, Math.min(14, mx > 1e-6 ? 0.9 / (2 * mx) : 1));
  for (let q = 0; q < sm.length; q++) sm[q] = Math.max(-1, Math.min(1, sm[q] * 2 * gain));

  const lineH = shown.map((b, i) => {
    const c = i * SUB, k = ((b.close - pMin) / (pMax - pMin)) * (ROWS - 1);
    const k0 = Math.max(0, Math.min(ROWS - 1, Math.floor(k))), k1 = Math.min(ROWS - 1, k0 + 1), t = k - k0;
    return (sm[c * ROWS + k0] * (1 - t) + sm[c * ROWS + k1] * t) * HMAX;
  });
  return { bars: shown, pMin, pMax, cols, field: sm, env, has, lineH, readAt, gain, covered: readAt.filter((x) => x.kind === "own").length };
}

const xOf = (m: Model, c: number) => -W / 2 + (W * c) / (m.cols - 1);
const zOf = (m: Model, p: number) => D / 2 - (D * (p - m.pMin)) / (m.pMax - m.pMin);  // higher price = further back

/** The chart's bars with the forming one following the live price (throttled, so the sheet is not rebuilt every tick). */
function useLiveBars(): Bar[] | null {
  const mkt = useStore((s) => s.mkt);
  const last = useStore((s) => (s.symbol ? s.ticks[s.symbol]?.last : undefined));
  const [px, setPx] = useState<number | null>(null);
  const lastSet = useRef(0);
  useEffect(() => {
    const n = Number(last);
    if (!Number.isFinite(n) || n <= 0) return;
    const now = Date.now();
    if (now - lastSet.current < 2500) return;
    lastSet.current = now;
    setPx(n);
  }, [last]);
  return useMemo(() => {
    const b: Bar[] | undefined = mkt?.bars;
    if (!b?.length) return null;
    if (px === null) return b;
    const l = b[b.length - 1];
    return [...b.slice(0, -1), { ...l, close: px, high: Math.max(l.high, px), low: Math.min(l.low, px) }];
  }, [mkt, px]);
}

/* ================================================================ the 3D view */
export function CaliTerrain() {
  const data = useReadings((x) => x.data);
  const loading = useReadings((x) => x.loading);
  const mkt = useStore((s) => s.mkt);
  const decTf = String(useStore((s) => s.ov?.settings?.decision_tf_minutes) ?? data?.tf ?? "5");
  const bars = useLiveBars();
  const wrap = useRef<HTMLDivElement>(null);
  const labels = useRef<HTMLDivElement>(null);
  const three = useRef<{
    renderer: THREE.WebGLRenderer; scene: THREE.Scene; camera: THREE.PerspectiveCamera; group: THREE.Group;
    mats: LineMaterial[]; pts: THREE.ShaderMaterial | null; raf: number; ro: ResizeObserver; t0: number; spot: THREE.Mesh | null; ring: THREE.Mesh | null;
  } | null>(null);
  const modelRef = useRef<Model | null>(null);
  const [hover, setHover] = useState<{ x: number; y: number; i: number } | null>(null);
  const [opacity, setOpacity] = useState(0.85);

  useEffect(() => { loadReadings().catch(() => {}); }, [mkt?.symbol]);

  const sameTf = !!data && !!mkt && Number(data.tf) === Number(mkt.tf);
  const model = useMemo(() => (sameTf && bars && data ? buildModel(bars, data, Number(mkt.tf) || 5) : null), [sameTf, bars, data, mkt?.tf]);
  const pd = Math.max(decimalsOf(mkt?.ticker?.lastPrice), 0);

  // renderer and the fixed camera: once
  useEffect(() => {
    const el = wrap.current!;
    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: "high-performance" });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.setClearColor(0x000000, 0);
    el.prepend(renderer.domElement);
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(30, 1, 0.1, 200);
    const group = new THREE.Group();
    scene.add(group);
    const st = {
      renderer, scene, camera, group, mats: [] as LineMaterial[], pts: null as THREE.ShaderMaterial | null, raf: 0,
      ro: null as unknown as ResizeObserver, t0: performance.now(), spot: null as THREE.Mesh | null, ring: null as THREE.Mesh | null,
    };
    const size = () => {
      const w = el.clientWidth, h = el.clientHeight;
      if (!w || !h) return;
      renderer.setSize(w, h, false);
      renderer.domElement.style.width = w + "px";
      renderer.domElement.style.height = h + "px";
      camera.aspect = w / h;
      // keep the whole landscape in frame on narrow panels: back the camera off along its own line of sight
      const k = Math.max(1, 1.9 / camera.aspect);
      camera.position.copy(CAM_LOOK).addScaledVector(CAM_POS.clone().sub(CAM_LOOK), k);
      camera.lookAt(CAM_LOOK);
      camera.updateProjectionMatrix();
      st.mats.forEach((m) => m.resolution.set(w, h));
    };
    st.ro = new ResizeObserver(size);
    st.ro.observe(el);
    three.current = st;
    size();
    const frame = () => {
      st.raf = requestAnimationFrame(frame);
      if (document.hidden) return;
      const now = performance.now();
      const k = Math.min(1, (now - st.t0) / 1100), e = 1 - Math.pow(1 - k, 3);
      group.scale.y = 0.02 + 0.98 * e;  // the landscape rises in once
      if (st.pts) st.pts.uniforms.uTime.value = now / 1000;
      if (st.spot) { const s = 1 + 0.3 * Math.sin(now / 260); st.spot.scale.set(s, s, s); }
      if (st.ring) st.ring.quaternion.copy(camera.quaternion);
      renderer.render(scene, camera);
      placeLabels();
    };
    frame();
    return () => {
      cancelAnimationFrame(st.raf);
      st.ro.disconnect();
      disposeGroup(group);
      renderer.dispose();
      renderer.domElement.remove();
      three.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // geometry: whenever the readings or bars change
  const firstBuild = useRef(true);
  useEffect(() => {
    const st = three.current;
    modelRef.current = model;
    if (!st) return;
    disposeGroup(st.group);
    st.mats = []; st.pts = null; st.spot = null; st.ring = null;
    if (!model) return;
    const m = model;
    const w = st.renderer.domElement.clientWidth, h = st.renderer.domElement.clientHeight;

    // the dotted landscape
    const n = m.cols * ROWS;
    const pos = new Float32Array(n * 3), col = new Float32Array(n * 3), sz = new Float32Array(n);
    const c3 = new THREE.Color();
    let q = 0;
    for (let c = 0; c < m.cols; c++) for (let k = 0; k < ROWS; k++, q++) {
      const v = m.field[c * ROWS + k], e = m.env[c * ROWS + k];
      const p = m.pMin + ((m.pMax - m.pMin) * k) / (ROWS - 1);
      pos[q * 3] = xOf(m, c); pos[q * 3 + 1] = v * HMAX; pos[q * 3 + 2] = zOf(m, p);
      const s = Math.min(1, Math.abs(v));
      if (!m.has[c]) c3.copy(NONE);
      else if (v >= 0) c3.copy(BASE).lerp(UP, Math.min(1, 0.3 + s * 1.1)).lerp(UP_HI, Math.max(0, s - 0.7) * 1.8);
      else c3.copy(BASE).lerp(DN, Math.min(1, 0.3 + s * 1.1)).lerp(DN_HI, Math.max(0, s - 0.7) * 1.8);
      c3.multiplyScalar(0.4 + 0.6 * e);
      col[q * 3] = c3.r; col[q * 3 + 1] = c3.g; col[q * 3 + 2] = c3.b;
      sz[q] = (0.85 + 0.6 * s) * (0.7 + 0.3 * e);
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    g.setAttribute("color", new THREE.BufferAttribute(col, 3));
    g.setAttribute("size", new THREE.BufferAttribute(sz, 1));
    const ptsMat = new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, vertexColors: true,
      uniforms: { uScale: { value: st.renderer.getPixelRatio() * 3.2 }, uTime: { value: 0 }, uHover: { value: -999 }, uOpacity: { value: opacity } },
      vertexShader: `
        attribute float size; varying vec3 vColor; varying float vHi; varying float vFar;
        uniform float uScale; uniform float uTime; uniform float uHover;
        void main() {
          vColor = color;
          vHi = 1.0 - smoothstep(0.0, 0.18, abs(position.x - uHover));
          vec4 mv = modelViewMatrix * vec4(position, 1.0);
          float tw = 0.92 + 0.08 * sin(uTime * 1.1 + position.x * 1.3 + position.z * 2.1);
          vFar = clamp((-mv.z - 24.0) / 16.0, 0.0, 0.45);
          gl_PointSize = size * uScale * tw * (1.0 + 0.7 * vHi) * (25.0 / -mv.z);
          gl_Position = projectionMatrix * mv;
        }`,
      fragmentShader: `
        varying vec3 vColor; varying float vHi; varying float vFar; uniform float uOpacity;
        void main() {
          vec2 d = gl_PointCoord - 0.5; float r = dot(d, d);
          if (r > 0.25) discard;
          float a = smoothstep(0.25, 0.0, r);
          gl_FragColor = vec4(vColor * (1.0 - vFar) * (1.0 + 1.1 * vHi), a * uOpacity);
        }`,
    });
    st.group.add(new THREE.Points(g, ptsMat));
    st.pts = ptsMat;

    // the price line: a soft glow under a crisp white core, lying on the landscape
    const lp: number[] = [];
    m.bars.forEach((b, i) => lp.push(xOf(m, i * SUB), m.lineH[i] + 0.04, zOf(m, b.close)));
    for (const [width, opa] of [[7, 0.08], [3.4, 0.2], [1.7, 1]] as const) {
      const lg = new LineGeometry();
      lg.setPositions(lp);
      const lm = new LineMaterial({ color: 0xffffff, linewidth: width, transparent: true, opacity: opa, depthTest: false });
      lm.resolution.set(w, h);
      const line = new Line2(lg, lm);
      line.renderOrder = 5;
      st.group.add(line);
      st.mats.push(lm);
    }

    // markers: dotted stems from the line to the chip
    for (const mk of data?.markers || []) {
      const i = m.bars.findIndex((b) => b.time === Math.floor(mk.t / 1000));
      if (i < 0) continue;
      const x = xOf(m, i * SUB), z = zOf(m, mk.price), y = m.lineH[i];
      const dy = mk.kind === "top" ? 1.1 : -1.1;
      const sg = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(x, y, z), new THREE.Vector3(x, y + dy, z)]);
      const sl = new THREE.Line(sg, new THREE.LineDashedMaterial({ color: 0xe6e9ee, dashSize: 0.05, gapSize: 0.06, transparent: true, opacity: 0.75, depthTest: false }));
      sl.computeLineDistances();
      sl.renderOrder = 6;
      st.group.add(sl);
      const dot = new THREE.Mesh(new THREE.SphereGeometry(0.06, 12, 12), new THREE.MeshBasicMaterial({ color: 0xffffff, depthTest: false }));
      dot.position.set(x, y + dy, z);
      dot.renderOrder = 6;
      st.group.add(dot);
    }
    // the live spot and the flip ring
    const li = m.bars.length - 1;
    const spot = new THREE.Mesh(new THREE.SphereGeometry(0.08, 16, 16), new THREE.MeshBasicMaterial({ color: 0xffffff, depthTest: false }));
    spot.position.set(xOf(m, li * SUB), m.lineH[li] + 0.04, zOf(m, m.bars[li].close));
    spot.renderOrder = 7;
    st.group.add(spot);
    st.spot = spot;
    const flip = data?.summary?.flip;
    if (flip?.price) {
      const ring = new THREE.Mesh(new THREE.RingGeometry(0.15, 0.2, 48),
        new THREE.MeshBasicMaterial({ color: flip.dir === "up" ? 0x3ddc97 : 0x8b7bff, depthTest: false, transparent: true, side: THREE.DoubleSide }));
      ring.position.set(xOf(m, li * SUB) + 0.15, m.lineH[li] + 0.04, zOf(m, flip.price));
      ring.renderOrder = 7;
      st.group.add(ring);
      st.ring = ring;
    }
    if (firstBuild.current) { st.t0 = performance.now(); firstBuild.current = false; }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [model]);

  useEffect(() => { if (three.current?.pts) three.current.pts.uniforms.uOpacity.value = opacity; }, [opacity]);

  // HTML labels: price ticks along the right edge, dates along the front edge, spot / turn, markers
  const labelSpec = useMemo(() => {
    if (!model) return [];
    const m = model;
    const out: { key: string; pos: THREE.Vector3; text: string; cls: string }[] = [];
    for (let k = 0; k < 5; k++) {
      const p = m.pMin + ((m.pMax - m.pMin) * (k + 0.5)) / 5;
      out.push({ key: `p${k}`, pos: new THREE.Vector3(W / 2 + 0.5, 0, zOf(m, p)), text: `— ${fx(p, pd)}`, cls: "ns-axis" });
    }
    const tfm = Number(data?.tf) || 5;
    for (let k = 0; k < 6; k++) {
      const i = Math.round(((m.bars.length - 1) * (k + 0.2)) / 6);
      const b = m.bars[i];
      out.push({ key: `t${k}`, pos: new THREE.Vector3(xOf(m, i * SUB), -0.3, D / 2 + 0.9),
        text: new Date(b.time * 1000).toLocaleString("en-GB", tfm >= 240 ? { day: "numeric", month: "short" } : { hour: "2-digit", minute: "2-digit" }),
        cls: "ns-axis ns-time" });
    }
    const li = m.bars.length - 1, lb = m.bars[li];
    const flip = data?.summary?.flip;
    out.push({ key: "spot", pos: new THREE.Vector3(xOf(m, li * SUB), m.lineH[li], zOf(m, lb.close)), text: `spot ${fx(lb.close, pd)}`, cls: "ns-spot" });
    if (flip?.price) out.push({ key: "turn", pos: new THREE.Vector3(xOf(m, li * SUB) + 0.15, m.lineH[li], zOf(m, flip.price)),
      text: `turn ${fx(flip.price, pd)}`, cls: `ns-turn ${flip.dir}` });
    for (const mk of data?.markers || []) {
      const i = m.bars.findIndex((b) => b.time === Math.floor(mk.t / 1000));
      if (i < 0) continue;
      const tag = mk.ok === null ? "?" : mk.ok ? " ✓" : " ✗";
      out.push({ key: `m${mk.t}`, pos: new THREE.Vector3(xOf(m, i * SUB), m.lineH[i] + (mk.kind === "top" ? 1.1 : -1.1), zOf(m, mk.price)),
        text: `${mk.kind}${tag}`, cls: `ns-chip ${mk.kind} ${mk.ok === null ? "" : mk.ok ? "ok" : "bad"}` });
    }
    return out;
  }, [model, data, pd]);
  const specRef = useRef(labelSpec);
  specRef.current = labelSpec;

  const tmp = useMemo(() => new THREE.Vector3(), []);
  function placeLabels() {
    const st = three.current, host = labels.current;
    if (!st || !host) return;
    const w = st.renderer.domElement.clientWidth, h = st.renderer.domElement.clientHeight;
    st.group.updateMatrixWorld();
    const kids = host.children as HTMLCollectionOf<HTMLElement>;
    specRef.current.forEach((sp, i) => {
      const el = kids[i];
      if (!el) return;
      tmp.copy(sp.pos).applyMatrix4(st.group.matrixWorld).project(st.camera);
      const vis = tmp.z < 1 && Math.abs(tmp.x) < 1.1 && Math.abs(tmp.y) < 1.1;
      el.style.opacity = vis ? "1" : "0";
      el.style.transform = `translate(${((tmp.x + 1) / 2) * w}px, ${((1 - tmp.y) / 2) * h}px)`;
    });
  }

  // hover: the nearest bar on the price line lights its slice of the landscape
  const onMove = (e: React.PointerEvent) => {
    const st = three.current, m = modelRef.current;
    if (!st || !m) return;
    const r = st.renderer.domElement.getBoundingClientRect();
    const mx = e.clientX - r.left, my = e.clientY - r.top;
    let best = -1, bd = 70 * 70;
    for (let i = 0; i < m.bars.length; i++) {
      tmp.set(xOf(m, i * SUB), m.lineH[i], zOf(m, m.bars[i].close)).applyMatrix4(st.group.matrixWorld).project(st.camera);
      const sx = ((tmp.x + 1) / 2) * r.width, sy = ((1 - tmp.y) / 2) * r.height;
      const d = (sx - mx) ** 2 + ((sy - my) ** 2) * 0.15;
      if (d < bd) { bd = d; best = i; }
    }
    if (st.pts) st.pts.uniforms.uHover.value = best >= 0 ? xOf(m, best * SUB) : -999;
    setHover(best >= 0 ? { x: mx, y: my, i: best } : null);
  };
  const onLeave = () => {
    if (three.current?.pts) three.current.pts.uniforms.uHover.value = -999;
    setHover(null);
  };

  const hb = hover && model ? model.bars[hover.i] : null;
  const hr = hover && model ? model.readAt[hover.i] : null;
  const wrapW = wrap.current?.clientWidth || 0;
  return (
    <div className="ns-wrap" ref={wrap} onPointerMove={onMove} onPointerLeave={onLeave}>
      <div className="ns-labels" ref={labels}>
        {labelSpec.map((l) => <div key={l.key} className={`ns-lbl ${l.cls}`}><span>{l.text}</span></div>)}
      </div>

      {model && (
        <div className="ns-tools" onPointerMove={(e) => e.stopPropagation()}
          data-tip={`Hill height is magnified ${model.gain.toFixed(1)}x so small differences show. The panel's numbers are never scaled.`}>
          <i className="ns-sw up" aria-hidden="true" /><i className="ns-sw dn" aria-hidden="true" />
          <input type="range" min={0.2} max={1} step={0.05} value={opacity} aria-label="Surface opacity" onChange={(e) => setOpacity(Number(e.target.value))} />
          <span>{Math.round(opacity * 100)}% opacity</span>
        </div>
      )}

      {model && <CurrentCandle bar={model.bars[model.bars.length - 1]} pd={pd} />}

      {model && model.covered < model.bars.length * 0.6 && (
        <div className="ns-cover">
          <span><b>{model.covered}</b> of {model.bars.length} bars have a model read; the grey part has none.</span>
          <BackfillButton />
        </div>
      )}

      {hb && hover && (
        <div className="ns-tip" style={{ left: Math.min(hover.x + 16, Math.max(0, wrapW - 220)), top: hover.y + 16 }}>
          <div className="ns-tip-h">{new Date(hb.time * 1000).toLocaleString("en-GB", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" })}</div>
          <div className="ns-tip-r"><span>Close</span><b>{fx(hb.close, pd)}</b></div>
          {hr?.r ? <>
            <div className="ns-tip-r"><span>Activation</span><b className={hr.r.side === "up" ? "up" : "pu"}>{(hr.r.activation * 100).toFixed(1)}%</b></div>
            <div className="ns-tip-r"><span>Uncertainty</span><b>{hr.r.bits.toFixed(2)} bits</b></div>
            {hr.r.p_rev !== null && <div className="ns-tip-r"><span>Reversal</span><b>{Math.round(hr.r.p_rev * 100)}%</b></div>}
            <div className="ns-tip-f">{hr.kind === "own" ? (hr.r.backfill ? "backfilled read" : "read at this close") : hr.kind === "live" ? "forming bar · latest read" : "latest read, still in its horizon"}</div>
          </> : <div className="ns-tip-f">no model read on this bar</div>}
        </div>
      )}
      {!model && <SurfaceEmpty data={data} loading={loading} tfMismatch={!!data && !!mkt && !sameTf} decTf={decTf} />}
    </div>
  );
}

function CurrentCandle({ bar, pd }: { bar: Bar; pd: number }) {
  const chg = bar.open ? (100 * (bar.close - bar.open)) / bar.open : 0;
  const up = bar.close >= bar.open;
  const lo = bar.low, hi = bar.high, span = hi - lo || 1;
  const y = (p: number) => 6 + (1 - (p - lo) / span) * 168;
  return (
    <div className="ns-cur">
      <div className="ns-cur-h">Current candle</div>
      <div className={up ? "up" : "pu"}>{chg >= 0 ? "+" : ""}{chg.toFixed(2)}% from its open</div>
      <div className="ns-cur-b">
        <svg width="40" height="180" viewBox="0 0 40 180" aria-hidden="true">
          <line x1="20" x2="20" y1={y(hi)} y2={y(lo)} stroke="#cfd3da" strokeWidth="1.2" />
          <rect x="8" width="24" y={Math.min(y(bar.open), y(bar.close))} height={Math.max(2, Math.abs(y(bar.open) - y(bar.close)))}
            fill={up ? "#7fe6bd" : "#b1a6ff"} />
        </svg>
        <div className="ns-cur-l">
          <span style={{ top: y(up ? bar.close : bar.open) }}>– {up ? "C" : "O"} {fx(up ? bar.close : bar.open, pd)}</span>
          <span style={{ top: y(up ? bar.open : bar.close) }} className="muted">{up ? "O" : "C"} {fx(up ? bar.open : bar.close, pd)}</span>
          <span style={{ top: y(lo) }} className="muted">L {fx(lo, pd)}</span>
        </div>
      </div>
    </div>
  );
}

function disposeGroup(g: THREE.Group) {
  for (const o of [...g.children]) {
    g.remove(o);
    const any = o as unknown as { geometry?: { dispose?: () => void }; material?: { dispose?: () => void } | { dispose?: () => void }[] };
    any.geometry?.dispose?.();
    (Array.isArray(any.material) ? any.material : [any.material]).forEach((m) => m?.dispose?.());
  }
}

function SurfaceEmpty({ data, loading, tfMismatch, decTf }: { data: Readings | null; loading: boolean; tfMismatch: boolean; decTf: string }) {
  const symbol = useStore((s) => s.symbol);
  if (loading && !data) return <div className="ns-empty"><Loader2 size={16} className="spin" /> Loading readings…</div>;
  if (tfMismatch) return (
    <div className="ns-empty">
      <b>The model reads the {TFL[decTf] || decTf} timeframe</b>
      <span>Readings exist only on the decision timeframe.</span>
      <button className="mini" onClick={() => selectTf(decTf)}>Switch to {(TFL[decTf] || decTf).toLowerCase()}</button>
    </div>
  );
  return (
    <div className="ns-empty">
      <b>No readings yet for {symbol}</b>
      <span>The model reads every {TFL[decTf]?.toLowerCase() || decTf} bar close from now on. To draw the surface now, backfill past bars.</span>
      <BackfillButton />
    </div>
  );
}


/* ================================================================ reading panel (all model chart types) */
export function ReadingPanel() {
  const data = useReadings((x) => x.data);
  const ov = useStore((s) => s.ov);
  const mkt = useStore((s) => s.mkt);
  const [open, setOpen] = useState(true);
  const s = data?.summary;
  const pd = Math.max(decimalsOf(mkt?.ticker?.lastPrice), 0);
  if (!s) return null;
  const bull = s.side === "up";
  const hz = s.horizon_min >= 60 ? `${+(s.horizon_min / 60).toFixed(1)}h` : `${s.horizon_min}m`;
  const nets = Object.entries(s.nets || {});
  const acc = s.accuracy;
  const flip = s.flip;
  const modelLabel = ov?.kairos?.label || "Model";
  return (
    <div className={`rd-panel ${open ? "" : "closed"}`}>
      <button className="rd-head" onClick={() => setOpen(!open)} aria-expanded={open}>
        <Activity size={13} strokeWidth={1.8} /> <span>Model reading</span>
        {open ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
      </button>
      {open && <>
        <div className="rd-call">
          <span className={`rd-badge ${bull ? "up" : "dn"}`}>{bull ? "Bullish" : "Bearish"}</span>
          <span>{modelLabel} reads {bull ? "an up" : "a down"} trend at the latest close, over the next {hz}.</span>
        </div>
        <dl className="rd-rows">
          <dt data-tip="Calibrated chance the price is higher at the horizon. Above 50% the model reads up (activation), below it reads down (inhibition).">Activation</dt>
          <dd><span className="rd-meter"><i style={{ width: `${s.activation * 100}%` }} className={bull ? "up" : "dn"} /></span>{Math.round(s.activation * 100)}%</dd>
          <dt data-tip="Entropy of the activation: 1 bit is a coin flip, 0 is certain.">Uncertainty</dt>
          <dd>{s.bits.toFixed(2)} bits</dd>
          <dt data-tip={nets.length ? nets.map(([k, v]) => `${k}: ${Math.round(v * 100)}%`).join(" · ") : "Only one read on this bar"}>Models</dt>
          <dd>{s.agree === null ? "Single" : s.agree ? "Agree" : "Split"}</dd>
          <dt data-tip="How often the read's side matched the price move over the horizon, on live, labelled, non-overlapping windows for this symbol. Backfilled readings never count.">Signal accuracy</dt>
          <dd>{acc.rate === null ? <span className="muted">no labels yet</span> : <>{Math.round(acc.rate * 100)}% <span className="muted">({acc.n})</span></>}</dd>
          <dt data-tip="Firm, steady or shaky: how far the read is from flipping (its margin from 50%, whether the models agree, and how near the flip price is).">Hold</dt>
          <dd className={`rd-hold ${s.hold.toLowerCase()}`}>{s.hold}</dd>
          <dt data-tip="The close of the next bar at which the read would flip, from the hypothetical closes asked in the same request.">{flip?.dir === "up" ? "Turns bullish" : "Turns bearish"}</dt>
          <dd>{flip?.price ? <>{flip.dir === "up" ? "above" : "below"} {fx(flip.price, pd)} <span className="muted">({Math.abs(flip.pct!).toFixed(1)}%)</span></>
            : flip ? <span className="muted">beyond {flip.beyond_atr} ATR</span> : <span className="muted">no price grid</span>}</dd>
          <dt>Since</dt>
          <dd>{new Date(s.since).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}</dd>
        </dl>
        <div className="rd-foot">
          <BackfillButton compact />
          <button className="mini" disabled data-tip="Alerts on a flip are not built yet"><Bell size={12} /> Alert</button>
        </div>
      </>}
    </div>
  );
}

function BackfillButton({ compact }: { compact?: boolean }) {
  const bf = useReadings((x) => x.data?.backfill);
  const [err, setErr] = useState<string | null>(null);
  if (bf?.running) return (
    <span className="rd-bf"><Loader2 size={12} className="spin" /> {bf.waiting ? "waiting for budget" : "backfilling"} {bf.done}/{bf.total}</span>
  );
  return (
    <>
      <button className="mini" onClick={() => { setErr(null); startBackfill().catch((e) => setErr(String(e.message || e))); }}
        data-tip="Ask the model about up to 150 past bars that have no reading: one request each, one at a time, using at most half the hourly request budget so live decisions keep their room. Past bars have candles only (no order flow, book or derivatives) and never count in the accuracy.">
        <History size={12} /> {compact ? "Backfill" : "Backfill past bars"}
      </button>
      {err && <span className="rd-err">{err}</span>}
    </>
  );
}

/* ================================================================ legend */
export function ReadingLegend({ kind }: { kind: ChartType }) {
  const [open, setOpen] = useState(() => typeof window === "undefined" || window.innerHeight > 860);
  return (
    <div className={`rd-legend ${open ? "" : "closed"}`}>
      <button className="rd-head" onClick={() => setOpen(!open)} aria-expanded={open}>
        <span>Legend</span>{open ? <ChevronDown size={14} /> : <ChevronUp size={14} />}
      </button>
      {open && (kind === "caliterrain" ? (
        <ul>
          <li><i className="lg-line" />White line: each candle&apos;s close</li>
          <li><i className="lg-dot up" />Activation: the model reads up</li>
          <li><i className="lg-dot pu" />Inhibition: the model reads down</li>
          <li><i className="lg-dot none" />Grey: no model read on those bars</li>
          <li><i className="lg-pin" />top? / bottom?: calculated reversal (✓ right, ✗ wrong)</li>
          <li><i className="lg-ring" />Ring: the close that flips the call</li>
        </ul>
      ) : (
        <ul>
          <li><i className="lg-cells" />Cells: chance of a reversal (more lit, less likely to continue)</li>
          <li><i className="lg-live" />Glow: the forming candle, on the latest read</li>
          <li><i className="lg-soft" />Softer: the latest read, still inside its horizon</li>
          <li><i className="lg-ghost" />Plain grey: no model read on that bar</li>
          <li><i className="lg-pin" />top? / bottom?: calculated reversal (✓ right, ✗ wrong)</li>
          {kind === "caliashi" && <li><i className="lg-line" />Built like Heikin Ashi from the model&apos;s candles</li>}
        </ul>
      ))}
    </div>
  );
}

/* ================================================================ chart-type switch (chart header) */
export function ChartTypeSwitch() {
  const t = useReadings((x) => x.chartType);
  return (
    <span className="seg" role="group" aria-label="Chart type">
      {CHART_TYPES.map((c) => (
        <button key={c.id} type="button" className={c.id === t ? "on" : ""} aria-pressed={c.id === t} data-tip={c.help} onClick={() => setChartType(c.id)}>{c.label}</button>
      ))}
    </span>
  );
}
