"use client";
// Model readings (CaliTerrain / CaliCells / CaliAshi): the classifier's per-bar read, loaded from /api/readings and
// refreshed on every `reading` socket event. Also the chart type, remembered per browser.
import { useSyncExternalStore } from "react";
import { api, post } from "./api";
import { getState } from "./store";

export type SurfacePt = [price: number, activation: number, atrMult: number];
export type Reading = {
  id: number; t: number; ts: number; price: number; sl_bp: number; horizon_min: number;
  activation: number; bits: number; side: "up" | "down"; nets: Record<string, number>; agree: boolean | null;
  surface: SurfacePt[]; dist: [number, number, number][] | null; exp_ret_pct: number | null; p_rev: number | null;
  backfill: boolean; realized_ret_pct: number | null;
};
export type Flip = { dir: "up" | "down"; price: number | null; pct: number | null; beyond_atr?: number };
export type Summary = {
  t: number; price: number; activation: number; bits: number; side: "up" | "down"; agree: boolean | null; nets: Record<string, number>;
  hold: "Firm" | "Steady" | "Shaky"; flip: Flip | null; since: number; accuracy: { hits: number; n: number; rate: number | null };
  horizon_min: number; backfill: boolean;
};
export type Marker = { t: number; price: number; kind: "top" | "bottom"; flip_t: number; ok: boolean | null };
export type Backfill = { running: boolean; done: number; total: number; skipped: number; error: string | null; waiting: boolean };
export type Readings = {
  symbol: string; tf: string; model: string; readings: Reading[]; summary: Summary | null; markers: Marker[];
  scenarios: boolean; scenario_levels: number; backfill: Backfill | null;
};

export type ChartType = "candles" | "caliterrain" | "calicells" | "caliashi";
export const CHART_TYPES: { id: ChartType; label: string; help: string }[] = [
  { id: "candles", label: "Candles", help: "Plain price candles" },
  { id: "caliterrain", label: "CaliTerrain", help: "The model's read of the trend as a 3D surface: hills where it reads up, valleys where it reads down, the price a white line across them" },
  { id: "calicells", label: "CaliCells", help: "Candles drawn from the model's expected move, with the real wicks. Lit cells: chance of a reversal (more lit, less likely to continue)" },
  { id: "caliashi", label: "CaliAshi", help: "The model's candles built like Heikin Ashi. Lit cells: chance of a reversal" },
];

type S = { data: Readings | null; chartType: ChartType; loading: boolean; error: string | null };
const KEY = "ch.charttype.v2";
let s: S = { data: null, chartType: "candles", loading: false, error: null };
let loaded = false;
const subs = new Set<() => void>();
const emit = () => subs.forEach((f) => f());
const set = (p: Partial<S>) => { s = { ...s, ...p }; emit(); };
function load() {
  if (loaded || typeof window === "undefined") return;
  loaded = true;
  try {
    const v = localStorage.getItem(KEY) as ChartType | null;
    if (v && CHART_TYPES.some((c) => c.id === v)) s = { ...s, chartType: v };
  } catch { /* storage blocked: keep the default */ }
}
export function useReadings<T>(sel: (x: S) => T): T {
  load();
  return useSyncExternalStore((f) => { subs.add(f); return () => subs.delete(f); }, () => sel(s), () => sel(s));
}
export function setChartType(t: ChartType) {
  set({ chartType: t });
  try { localStorage.setItem(KEY, t); } catch { /* ignore */ }
  if (t !== "candles") loadReadings().catch(() => {});
}

let inflight = false, again = false;
export async function loadReadings() {
  const sym = getState().symbol;
  if (!sym) return;
  if (inflight) { again = true; return; }
  inflight = true;
  set({ loading: true });
  try {
    const d = await api<Readings>(`/api/readings?symbol=${sym}&limit=400`);
    if (getState().symbol === d.symbol) set({ data: d, error: null });
  } catch (e: any) {
    set({ error: String(e?.message || e) });
  } finally {
    inflight = false;
    set({ loading: false });
    if (again) { again = false; loadReadings().catch(() => {}); }
  }
}
let t: ReturnType<typeof setTimeout> | undefined;
/** Socket hook: a new reading (or backfill progress) for the symbol on screen. */
export function onReadingEvent(symbol: string) {
  if (s.chartType === "candles" || symbol !== getState().symbol) return;
  clearTimeout(t);
  t = setTimeout(() => loadReadings().catch(() => {}), 400);
}
export async function startBackfill(bars?: number) {
  const sym = getState().symbol;
  if (!sym) return;
  const res = await post<any>("/api/readings/backfill", { symbol: sym, bars });
  if (res?.ok === false) throw new Error(res.error || "backfill refused");
  await loadReadings();
}
export function clearReadings() { set({ data: null }); }
/** Current chart type outside React. */
export function currentChartType(): ChartType { load(); return s.chartType; }

// ------------------------------------------------------------------ derived series
export const entropy = (p: number) => (p <= 0 || p >= 1 ? 0 : -(p * Math.log2(p) + (1 - p) * Math.log2(1 - p)));

/** The model's read at price `p` for one reading: the scenario curve interpolated (flat beyond its ends). */
export function activationAt(r: Reading, p: number): number {
  const s = r.surface;
  if (!s || s.length < 2) return r.activation;
  if (p <= s[0][0]) return s[0][1];
  if (p >= s[s.length - 1][0]) return s[s.length - 1][1];
  for (let i = 1; i < s.length; i++) {
    if (p <= s[i][0]) {
      const a = s[i - 1], b = s[i];
      return a[1] + ((p - a[0]) / (b[0] - a[0])) * (b[1] - a[1]);
    }
  }
  return r.activation;
}

export type NCandle = {
  time: number; open: number; high: number; low: number; close: number; pRev: number | null; side: "up" | "down" | null;
  /** own: read on this bar; carried: the latest read, still inside its horizon; live: the forming bar; none: no read */
  kind: "own" | "carried" | "live" | "none"; backfill: boolean;
};
type C = { time: number; open: number; high: number; low: number; close: number };
const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

/** The reading that applies to each bar: its own, else the latest earlier one while it is still inside its horizon.
 *  The last bar is the forming one: it takes the latest reading and moves with the price until it closes. */
export function readingsForBars(bars: C[], byT: Map<number, Reading>, tfMinutes: number): { r: Reading | null; kind: NCandle["kind"] }[] {
  const out: { r: Reading | null; kind: NCandle["kind"] }[] = [];
  let last: Reading | null = null, lastI = -1;
  bars.forEach((b, i) => {
    const own = byT.get(b.time);
    if (own) { last = own; lastI = i; out.push({ r: own, kind: "own" }); return; }
    const live = i === bars.length - 1;
    const within = last && (i - lastI) * tfMinutes <= (last.horizon_min || 0);
    if (last && (within || live)) out.push({ r: last, kind: live ? "live" : "carried" });
    else out.push({ r: null, kind: "none" });
  });
  return out;
}

/** CaliCells: body from the model's expected close (clamped inside the real range), open = previous model close; real wicks. */
export function caliCells(bars: C[], byT: Map<number, Reading>, tfMinutes: number): NCandle[] {
  const rs = readingsForBars(bars, byT, tfMinutes);
  const out: NCandle[] = [];
  let prev: number | null = null;
  bars.forEach((b, i) => {
    const { r, kind } = rs[i];
    const nc = r && r.exp_ret_pct !== null ? clamp(b.close * (1 + r.exp_ret_pct / 100), b.low, b.high) : b.close;
    const no = clamp(prev ?? b.open, b.low, b.high);
    out.push({ time: b.time, open: no, high: b.high, low: b.low, close: nc, pRev: r?.p_rev ?? null, side: r ? r.side : null, kind, backfill: !!r?.backfill });
    prev = nc;
  });
  return out;
}

/** CaliAshi: Heikin Ashi recursion over the model's candles. */
export function caliAshi(n: NCandle[]): NCandle[] {
  const out: NCandle[] = [];
  let po: number | null = null, pc: number | null = null;
  for (const x of n) {
    const c = (x.open + x.high + x.low + x.close) / 4;
    const o: number = po === null || pc === null ? (x.open + x.close) / 2 : (po + pc) / 2;
    out.push({ ...x, open: o, close: c, high: Math.max(x.high, o, c), low: Math.min(x.low, o, c) });
    po = o; pc = c;
  }
  return out;
}
