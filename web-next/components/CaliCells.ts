// Custom lightweight-charts series for CaliCells / CaliAshi: real wicks, a model body built from a grid of cells,
// and the share of lit cells = the model's chance of a reversal (more lit, less likely the move continues).
// Bars read by the model are solid; a carried read (still inside its horizon) is softer; the forming bar
// takes the latest read and gets a halo; bars with no read at all are drawn as quiet plain candles.
import {
  customSeriesDefaultOptions, type CustomData, type CustomSeriesOptions, type CustomSeriesPricePlotValues,
  type CustomSeriesWhitespaceData, type ICustomSeriesPaneRenderer, type ICustomSeriesPaneView, type PaneRendererCustomData,
  type PriceToCoordinateConverter, type Time,
} from "lightweight-charts";

export interface NCData extends CustomData<Time> {
  open: number; high: number; low: number; close: number;
  pRev: number | null; kind: "own" | "carried" | "live" | "none"; backfill: boolean;
}
export interface NCOptions extends CustomSeriesOptions {
  upColor: string; downColor: string; noneColor: string;
}
const defaults: NCOptions = { ...customSeriesDefaultOptions, upColor: "#3ddc97", downColor: "#ff6b6b", noneColor: "#7d838d" } as NCOptions;

const rgbCache = new Map<string, [number, number, number]>();
function rgba(hex: string, a: number) {
  let c = rgbCache.get(hex);
  if (!c) {
    const h = hex.replace("#", "");
    const n = parseInt(h.length === 3 ? h.split("").map((x) => x + x).join("") : h, 16);
    c = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
    rgbCache.set(hex, c);
  }
  return `rgba(${c[0]},${c[1]},${c[2]},${a})`;
}
function rrect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  const rr = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

type Scope = { context: CanvasRenderingContext2D; horizontalPixelRatio: number; verticalPixelRatio: number };
type Target = { useBitmapCoordinateSpace: (f: (s: Scope) => void) => void };

class Renderer implements ICustomSeriesPaneRenderer {
  data: PaneRendererCustomData<Time, NCData> | null = null;
  opts: NCOptions = defaults;

  draw(target: unknown, toY: PriceToCoordinateConverter): void {
    const d = this.data;
    if (!d || !d.visibleRange) return;
    (target as Target).useBitmapCoordinateSpace((scope) => {
      const ctx = scope.context;
      const hr = scope.horizontalPixelRatio, vr = scope.verticalPixelRatio;
      const spacing = d.barSpacing * (d.conflationFactor || 1) * hr;
      const bodyW = Math.max(1, Math.floor(spacing * 0.74));
      const wickW = Math.max(1, Math.round(hr));
      const t = performance.now() / 1000;
      for (let i = d.visibleRange!.from; i < d.visibleRange!.to; i++) {
        const bar = d.bars[i];
        const v = bar?.originalData;
        if (!v || v.close === undefined) continue;
        const yO = toY(v.open), yC = toY(v.close), yH = toY(v.high), yL = toY(v.low);
        if (yO === null || yC === null || yH === null || yL === null) continue;
        const up = v.close >= v.open;
        const read = v.kind !== "none";
        const col = read ? (up ? this.opts.upColor : this.opts.downColor) : this.opts.noneColor;
        const strength = v.kind === "own" || v.kind === "live" ? 1 : v.kind === "carried" ? 0.72 : 0.5;
        const k = strength * (v.backfill ? 0.8 : 1);
        const x = Math.round(bar.x * hr);
        const left = x - Math.floor(bodyW / 2);
        const top = Math.round(Math.min(yO, yC) * vr), bot = Math.round(Math.max(yO, yC) * vr);
        const h = Math.max(Math.round(2 * vr), bot - top);
        const radius = Math.min(3 * hr, bodyW / 4);

        // wick (real high / low)
        ctx.fillStyle = rgba(col, read ? 0.7 * k : 0.45);
        ctx.fillRect(x - Math.floor(wickW / 2), Math.round(yH * vr), wickW, Math.max(1, Math.round(yL * vr) - Math.round(yH * vr)));

        if (!read) {  // no model read: a quiet plain candle
          ctx.fillStyle = rgba(col, 0.28);
          rrect(ctx, left, top, bodyW, h, radius);
          ctx.fill();
          continue;
        }

        // live bar: a soft breathing halo
        if (v.kind === "live") {
          const a = 0.18 + 0.1 * Math.sin(t * 2.4);
          ctx.save();
          ctx.shadowColor = rgba(col, 0.9);
          ctx.shadowBlur = 14 * hr;
          ctx.fillStyle = rgba(col, a);
          rrect(ctx, left - 2 * hr, top - 2 * hr, bodyW + 4 * hr, h + 4 * hr, radius + 2 * hr);
          ctx.fill();
          ctx.restore();
        }

        // body shell
        ctx.fillStyle = rgba(col, 0.08 * k);
        rrect(ctx, left, top, bodyW, h, radius);
        ctx.fill();
        ctx.strokeStyle = rgba(col, 0.55 * k);
        ctx.lineWidth = Math.max(1, Math.round(hr * 0.8));
        rrect(ctx, left + 0.5, top + 0.5, bodyW - 1, h - 1, radius);
        ctx.stroke();

        // cells
        const gap = Math.max(1, Math.round(hr));
        const cols = bodyW >= 15 * hr ? 3 : bodyW >= 7 * hr ? 2 : 1;
        const cell = Math.max(1, Math.floor((bodyW - (cols + 1) * gap) / cols));
        const rows = Math.floor((h - gap) / (cell + gap));
        if (rows < 1 || cell < 2) {  // too small for cells: one shade for the reversal chance
          ctx.fillStyle = rgba(col, (0.3 + 0.65 * (v.pRev ?? 0.5)) * k);
          rrect(ctx, left, top, bodyW, h, radius);
          ctx.fill();
          continue;
        }
        const total = rows * cols;
        const lit = v.pRev === null ? 0 : Math.round(v.pRev * total);
        const gridW = cols * cell + (cols - 1) * gap, gridH = rows * cell + (rows - 1) * gap;
        const ox = left + Math.floor((bodyW - gridW) / 2), oy = top + Math.floor((h - gridH) / 2);
        const cr = Math.min(1.5 * hr, cell / 3);
        // unlit cells first, then the lit ones with a glow, filling from the open side toward the close
        ctx.fillStyle = rgba(col, 0.13 * k);
        for (let n = lit; n < total; n++) {
          const r = Math.floor(n / cols), c = n % cols, row = up ? rows - 1 - r : r;
          rrect(ctx, ox + c * (cell + gap), oy + row * (cell + gap), cell, cell, cr);
          ctx.fill();
        }
        if (lit > 0) {
          ctx.save();
          ctx.shadowColor = rgba(col, 0.85 * k);
          ctx.shadowBlur = 6 * hr;
          ctx.fillStyle = rgba(col, 0.95 * k);
          for (let n = 0; n < lit; n++) {
            const r = Math.floor(n / cols), c = n % cols, row = up ? rows - 1 - r : r;
            rrect(ctx, ox + c * (cell + gap), oy + row * (cell + gap), cell, cell, cr);
            ctx.fill();
          }
          ctx.restore();
        }
      }
    });
  }
}

export class CaliCellsView implements ICustomSeriesPaneView<Time, NCData, NCOptions> {
  private r = new Renderer();
  renderer() { return this.r; }
  update(data: PaneRendererCustomData<Time, NCData>, options: NCOptions) { this.r.data = data; this.r.opts = options; }
  priceValueBuilder(d: NCData): CustomSeriesPricePlotValues { return [d.low, d.high, d.close]; }
  isWhitespace(d: NCData | CustomSeriesWhitespaceData<Time>): d is CustomSeriesWhitespaceData<Time> {
    return (d as NCData).close === undefined;
  }
  defaultOptions(): NCOptions { return defaults; }
}
