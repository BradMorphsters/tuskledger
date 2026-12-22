/**
 * SVG path geometry for the chart layer — pure math, no RN.
 *
 * Every builder takes pixel coordinates and returns a `d` string; '' means
 * "nothing to draw". Null / NaN values split a line into separate runs, so
 * a hole in the data shows as a hole and never as a made-up straight line.
 *
 * Functions marked 'worklet' also run on the UI thread. The worklets Babel
 * plugin rewrites those declarations into consts, which are not hoisted:
 * keep each helper ABOVE the worklet that calls it.
 */

export interface Pt {
  x: number;
  y: number;
}

export interface MaybePt {
  x: number;
  y: number | null | undefined;
}

export interface Arc {
  /** Position in the input array (zero and invalid values are dropped). */
  index: number;
  /** Radians, clockwise from 12 o'clock. */
  start: number;
  end: number;
}

const TAU = Math.PI * 2;

/** Two decimals is below a physical pixel at 3x and keeps strings short. */
function fmt(v: number): string {
  'worklet';
  return String(Math.round(v * 100) / 100);
}

// ── Lines and areas ──────────────────────────────────────────────────

/** Split into runs of drawable points. */
export function toRuns(pts: readonly MaybePt[]): Pt[][] {
  const runs: Pt[][] = [];
  let run: Pt[] = [];
  for (const p of pts) {
    if (p.y != null && Number.isFinite(p.y) && Number.isFinite(p.x)) {
      run.push({ x: p.x, y: p.y });
    } else if (run.length) {
      runs.push(run);
      run = [];
    }
  }
  if (run.length) runs.push(run);
  return runs;
}

/** A lone point: a hair-length segment, which round caps render as a dot. */
const dot = (p: Pt) => `M${fmt(p.x)},${fmt(p.y)}L${fmt(p.x + 0.01)},${fmt(p.y)}`;

function straightRun(run: Pt[]): string {
  if (run.length === 1) return dot(run[0]);
  return run.map((p, i) => `${i ? 'L' : 'M'}${fmt(p.x)},${fmt(p.y)}`).join('');
}

/**
 * Tangents for a monotone cubic (Steffen 1990, the method behind d3's
 * curveMonotoneX). Each is limited by its neighbouring slopes, so the
 * curve cannot pass a data point's value: no invented peaks or dips.
 */
function tangents(run: Pt[]): number[] {
  const n = run.length;
  const h: number[] = [];
  const s: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    h.push(run[i + 1].x - run[i].x);
    s.push(h[i] > 0 ? (run[i + 1].y - run[i].y) / h[i] : 0);
  }
  const t = new Array<number>(n).fill(0);
  for (let i = 1; i < n - 1; i++) {
    const width = h[i - 1] + h[i];
    if (!(width > 0)) continue;
    const p = (s[i - 1] * h[i] + s[i] * h[i - 1]) / width;
    t[i] =
      (Math.sign(s[i - 1]) + Math.sign(s[i])) *
      Math.min(Math.abs(s[i - 1]), Math.abs(s[i]), 0.5 * Math.abs(p));
  }
  if (n === 2) {
    t[0] = t[1] = s[0];
  } else {
    t[0] = (3 * s[0] - t[1]) / 2;
    t[n - 1] = (3 * s[n - 2] - t[n - 2]) / 2;
  }
  return t;
}

function smoothRun(run: Pt[]): string {
  if (run.length < 3) return straightRun(run);
  const t = tangents(run);
  let d = `M${fmt(run[0].x)},${fmt(run[0].y)}`;
  for (let i = 1; i < run.length; i++) {
    const a = run[i - 1];
    const b = run[i];
    const third = (b.x - a.x) / 3;
    d +=
      third > 0
        ? `C${fmt(a.x + third)},${fmt(a.y + third * t[i - 1])}` +
          `,${fmt(b.x - third)},${fmt(b.y - third * t[i])}` +
          `,${fmt(b.x)},${fmt(b.y)}`
        : `L${fmt(b.x)},${fmt(b.y)}`; // same x twice: a vertical step
  }
  return d;
}

export function polylinePath(pts: readonly MaybePt[]): string {
  return toRuns(pts).map(straightRun).join('');
}

/** Smoothed line through every point that never overshoots the data. */
export function monotonePath(pts: readonly MaybePt[]): string {
  return toRuns(pts).map(smoothRun).join('');
}

/** The closed region between the line and `yBase`; lone points have none. */
export function areaPath(pts: readonly MaybePt[], yBase: number, smooth = true): string {
  return toRuns(pts)
    .filter((run) => run.length > 1)
    .map((run) => {
      const last = run[run.length - 1];
      return (
        (smooth ? smoothRun(run) : straightRun(run)) +
        `L${fmt(last.x)},${fmt(yBase)}L${fmt(run[0].x)},${fmt(yBase)}Z`
      );
    })
    .join('');
}

/**
 * Largest-Triangle-Three-Buckets: thin a run to at most `n` points while
 * keeping its visual shape. LTTB alone can drop the single highest or
 * lowest point, which on a money chart is the one people look for, so
 * those two are reserved (from n = 4 up). First and last always stay.
 */
export function downsample(pts: readonly Pt[], n: number): Pt[] {
  const len = pts.length;
  const limit = Math.max(2, Math.floor(n));
  if (!(n > 0) || len <= limit) return pts.slice();
  const budget = limit >= 4 ? limit - 2 : limit;
  const keep = new Set<number>([0, len - 1]);
  const size = (len - 2) / Math.max(1, budget - 2);
  let prev = 0;
  for (let b = 0; b < budget - 2; b++) {
    const from = 1 + Math.floor(b * size);
    const to = Math.min(len - 1, 1 + Math.floor((b + 1) * size));
    // Average of the next bucket is the triangle's third corner.
    const nextTo = Math.min(len, Math.max(to + 1, 1 + Math.floor((b + 2) * size)));
    let ax = 0;
    let ay = 0;
    for (let i = to; i < nextTo; i++) {
      ax += pts[i].x;
      ay += pts[i].y;
    }
    ax /= nextTo - to;
    ay /= nextTo - to;
    const p = pts[prev];
    let best = -1;
    let pick = from;
    for (let i = from; i < to; i++) {
      const area = Math.abs(
        (p.x - ax) * (pts[i].y - p.y) - (p.x - pts[i].x) * (ay - p.y),
      );
      if (area > best) {
        best = area;
        pick = i;
      }
    }
    keep.add(pick);
    prev = pick;
  }
  if (limit >= 4) {
    let lo = 0;
    let hi = 0;
    for (let i = 1; i < len; i++) {
      if (pts[i].y < pts[lo].y) lo = i;
      if (pts[i].y > pts[hi].y) hi = i;
    }
    keep.add(lo).add(hi);
  }
  return [...keep].sort((a, b) => a - b).map((i) => pts[i]);
}

/** Index of the closest value in ascending `xs`; -1 when there is none. */
export function nearestIndex(xs: readonly number[], x: number): number {
  'worklet';
  if (xs.length === 0 || x !== x) return -1;
  let lo = 0;
  let hi = xs.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (xs[mid] <= x) lo = mid;
    else hi = mid;
  }
  return x - xs[lo] <= xs[hi] - x ? lo : hi;
}

// ── Bars ─────────────────────────────────────────────────────────────

/**
 * Column from the zero line (`yBase`) to `yEnd`, rounded only at the data
 * end. `yEnd` below the base draws a negative bar with its bottom rounded.
 */
export function barPath(
  x: number,
  width: number,
  yBase: number,
  yEnd: number,
  radius = 4,
): string {
  const h = Math.abs(yEnd - yBase);
  if (![x, width, yBase, yEnd].every(Number.isFinite) || !(width > 0) || h === 0) return '';
  const r = Math.max(0, Math.min(radius, width / 2, h));
  const dir = yEnd < yBase ? 1 : -1; // toward the base, in screen y
  const sweep = dir === 1 ? 1 : 0;
  const right = x + width;
  return (
    `M${fmt(x)},${fmt(yBase)}L${fmt(x)},${fmt(yEnd + dir * r)}` +
    `A${fmt(r)},${fmt(r)},0,0,${sweep},${fmt(x + r)},${fmt(yEnd)}` +
    `L${fmt(right - r)},${fmt(yEnd)}` +
    `A${fmt(r)},${fmt(r)},0,0,${sweep},${fmt(right)},${fmt(yEnd + dir * r)}` +
    `L${fmt(right)},${fmt(yBase)}Z`
  );
}

// ── Donut ────────────────────────────────────────────────────────────

/**
 * Angles for each positive value. Gaps plus arcs always add up to a full
 * turn; a lone segment closes the ring with no gap. Slivers are widened to
 * `minSweep` so they stay visible, paid for by the larger segments.
 */
export function donutLayout(
  values: readonly (number | null | undefined)[],
  opts: { gap?: number; minSweep?: number } = {},
): Arc[] {
  const items: { index: number; value: number }[] = [];
  values.forEach((v, index) => {
    if (v != null && Number.isFinite(v) && v > 0) items.push({ index, value: v });
  });
  const n = items.length;
  if (n === 0) return [];
  if (n === 1) return [{ index: items[0].index, start: 0, end: TAU }];

  const gap = Math.min(opts.gap ?? 0.04, Math.PI / n); // gaps never pass half the ring
  const room = TAU - n * gap;
  const least = Math.min(opts.minSweep ?? 0.03, room / n);
  // Widening one sliver shrinks the rest, which can create another; repeat
  // until nothing new falls under the minimum.
  const small = new Set<number>();
  let sweeps: number[] = [];
  for (;;) {
    const left = room - small.size * least;
    const total = items.reduce((t, it, i) => (small.has(i) ? t : t + it.value), 0);
    sweeps = items.map((it, i) => (small.has(i) ? least : (it.value / total) * left));
    const next = sweeps.findIndex((s, i) => !small.has(i) && s < least - 1e-12);
    if (next < 0 || small.size >= n - 1) break;
    small.add(next);
  }

  let at = gap / 2;
  return items.map((it, i) => {
    const arc = { index: it.index, start: at, end: at + sweeps[i] };
    at = arc.end + gap;
    return arc;
  });
}

function polar(cx: number, cy: number, r: number, a: number): string {
  'worklet';
  return `${fmt(cx + r * Math.sin(a))},${fmt(cy - r * Math.cos(a))}`;
}

/**
 * Filled ring segment between radii r0 and r1 with rounded corners. The
 * default corner (half the thickness) gives full round caps, tucked inside
 * the arc's own angles so they can't eat the gap. The corner shrinks for
 * slivers. A full turn becomes a plain closed ring.
 */
export function donutArcPath(
  cx: number,
  cy: number,
  r0: number,
  r1: number,
  start: number,
  end: number,
  corner?: number,
): string {
  'worklet';
  const sweep = end - start;
  if (!(sweep > 0) || !(r0 >= 0) || !(r1 > r0)) return '';
  const at = (r: number, a: number) => polar(cx, cy, r, a);
  const arc = (r: number, large: number, dir: number, to: string) =>
    `A${fmt(r)},${fmt(r)},0,${large},${dir},${to}`;

  if (sweep >= Math.PI * 2 - 1e-6) {
    // One SVG arc can't span 360°, so two halves; the inner circle runs
    // backwards, which makes it a hole under the default fill rule.
    const outer = `M${at(r1, 0)}${arc(r1, 0, 1, at(r1, Math.PI))}${arc(r1, 0, 1, at(r1, 0))}Z`;
    if (r0 === 0) return outer;
    return `${outer}M${at(r0, 0)}${arc(r0, 0, 0, at(r0, Math.PI))}${arc(r0, 0, 0, at(r0, 0))}Z`;
  }

  const thick = r1 - r0;
  const s = Math.sin(Math.min(sweep / 2, Math.PI / 2));
  // Largest corner whose two circles still fit side by side in the wedge.
  let c = Math.min(corner ?? thick / 2, thick / 2, (r1 * s) / (1 + s));
  if (s < 1) c = Math.min(c, (r0 * s) / (1 - s));
  if (!(c > 0.05)) {
    const large = sweep > Math.PI ? 1 : 0;
    return (
      `M${at(r1, start)}${arc(r1, large, 1, at(r1, end))}` +
      `L${at(r0, end)}${r0 > 0 ? arc(r0, large, 0, at(r0, start)) : ''}Z`
    );
  }
  const a1 = Math.asin(Math.min(1, c / (r1 - c)));
  const a0 = Math.asin(Math.min(1, c / (r0 + c)));
  const d1 = Math.sqrt(Math.max(0, (r1 - c) * (r1 - c) - c * c));
  const d0 = Math.sqrt(Math.max(0, (r0 + c) * (r0 + c) - c * c));
  const large1 = sweep - 2 * a1 > Math.PI ? 1 : 0;
  const large0 = sweep - 2 * a0 > Math.PI ? 1 : 0;
  return (
    `M${at(d1, start)}${arc(c, 0, 1, at(r1, start + a1))}` +
    `${arc(r1, large1, 1, at(r1, end - a1))}${arc(c, 0, 1, at(d1, end))}` +
    `L${at(d0, end)}${arc(c, 0, 1, at(r0, end - a0))}` +
    `${arc(r0, large0, 0, at(r0, start + a0))}${arc(c, 0, 1, at(d0, start))}Z`
  );
}

/**
 * Which arc a tap belongs to, as a position in `arcs`; -1 for the hole or
 * well outside. `slop` widens the ring both ways for fingers, and a tap in
 * a gap goes to the closer neighbour.
 */
export function donutHit(
  dx: number,
  dy: number,
  r0: number,
  r1: number,
  arcs: readonly Arc[],
  slop = 10,
): number {
  const r = Math.sqrt(dx * dx + dy * dy);
  if (!(r >= r0 - slop && r <= r1 + slop) || r === 0) return -1;
  const a = (Math.atan2(dx, -dy) + TAU) % TAU;
  let best = -1;
  let bestGap = Infinity;
  arcs.forEach((arc, i) => {
    const off = (t: number) => {
      const d = Math.abs(a - t) % TAU;
      return Math.min(d, TAU - d);
    };
    const miss = a >= arc.start && a <= arc.end ? 0 : Math.min(off(arc.start), off(arc.end));
    if (miss < bestGap) {
      bestGap = miss;
      best = i;
    }
  });
  return best;
}
