/**
 * Chart scales, tick labels and spoken summaries — pure math, no RN.
 *
 * Kept free of any React Native import so it can be unit-tested with
 * plain Node (see scripts/test-charts.mjs), the same split as db/pace.ts.
 *
 * Two Y-domain policies, picked by what the numbers mean:
 *   - Level series (net worth, a balance): fitDomain / niceDomain hug the
 *     data. Anchored at zero, a normal month's move is a flat line.
 *   - Flow series (bars, cumulative spend): includeZero, because there the
 *     length itself is the value.
 */

export interface Domain {
  min: number;
  max: number;
}

export interface NiceDomain extends Domain {
  step: number;
  ticks: number[];
}

const finite = (vs: readonly (number | null | undefined)[]): number[] =>
  vs.filter((v): v is number => typeof v === 'number' && Number.isFinite(v));

/** Shave float dust (0.30000000000000004) and turn -0 into 0. */
const clean = (v: number): number => Number(v.toPrecision(12)) + 0;

/** Smallest and largest finite value, or null when there are none. */
export function extent(vs: readonly (number | null | undefined)[]): Domain | null {
  const xs = finite(vs);
  if (xs.length === 0) return null;
  let min = xs[0];
  let max = xs[0];
  for (const v of xs) {
    if (v < min) min = v;
    if (v > max) max = v;
  }
  return { min, max };
}

/** Domain → range. A zero-width domain maps everything to the range midpoint. */
export function linearScale(
  d0: number,
  d1: number,
  r0: number,
  r1: number,
): (v: number) => number {
  const span = d1 - d0;
  if (!Number.isFinite(span) || span === 0) return () => (r0 + r1) / 2;
  return (v) => r0 + ((v - d0) / span) * (r1 - r0);
}

/**
 * Data range plus a little air, for charts without an axis. All-equal data
 * still gets a real span so the line sits mid-chart. Padding never pushes
 * the domain across zero when the data itself doesn't cross it.
 */
export function fitDomain(
  min: number,
  max: number,
  opts: { includeZero?: boolean; pad?: number } = {},
): Domain {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return { min: 0, max: 1 };
  let lo = Math.min(min, max);
  let hi = Math.max(min, max);
  if (opts.includeZero) {
    lo = Math.min(lo, 0);
    hi = Math.max(hi, 0);
  }
  const flat = hi - lo <= Math.max(Math.abs(lo), Math.abs(hi)) * 1e-9;
  const pad = flat ? Math.abs(hi) * 0.05 || 1 : (hi - lo) * (opts.pad ?? 0.05);
  // With a zero anchor the zero edge stays exact; only the far edge gets air.
  const anchoredLo = opts.includeZero && lo === 0;
  const anchoredHi = opts.includeZero && hi === 0 && !flat;
  return {
    min: anchoredLo ? 0 : lo >= 0 ? Math.max(0, lo - pad) : lo - pad,
    max: anchoredHi ? 0 : hi <= 0 && !flat ? Math.min(0, hi + pad) : hi + pad,
  };
}

/** Round a raw step up to 1 / 2 / 2.5 / 5 × 10^k. */
export function niceStep(raw: number): number {
  if (!Number.isFinite(raw) || raw <= 0) return 1;
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const lead = raw / mag;
  const nice = [1, 2, 2.5, 5, 10].find((n) => lead <= n + 1e-9) ?? 10;
  return clean(nice * mag);
}

/** fitDomain widened out to round tick values. Yields 3 to 7 ticks. */
export function niceDomain(
  min: number,
  max: number,
  opts: { includeZero?: boolean; target?: number } = {},
): NiceDomain {
  const fit = fitDomain(min, max, { includeZero: opts.includeZero });
  const target = Math.max(2, opts.target ?? 4);
  const step = niceStep((fit.max - fit.min) / target);
  const first = Math.floor(fit.min / step + 1e-9);
  const last = Math.ceil(fit.max / step - 1e-9);
  const ticks: number[] = [];
  for (let i = first; i <= last; i++) ticks.push(clean(i * step));
  return { min: ticks[0], max: ticks[ticks.length - 1], step, ticks };
}

// ── Labels ───────────────────────────────────────────────────────────

const UNITS: [number, string][] = [
  [1, ''],
  [1e3, 'k'],
  [1e6, 'M'],
  [1e9, 'B'],
];

/**
 * "$340", "$1.2k", "−$2.5M". Pass the axis `step` so neighbouring ticks
 * never collapse to the same label ($101.25k / $101.5k, not $101k / $102k).
 */
export function compactCurrency(
  v: number | null | undefined,
  opts: { step?: number } = {},
): string {
  if (v == null || !Number.isFinite(v)) return '—';
  const abs = Math.abs(v);
  const body = (u: number): string => {
    const size = UNITS[u][0];
    let d: number;
    if (opts.step && opts.step > 0) {
      const s = opts.step / size;
      const cap = u === 0 ? 2 : 3;
      d = 0;
      while (d < cap && Math.abs(s * 10 ** d - Math.round(s * 10 ** d)) > 1e-6) d++;
      if (u === 0 && d > 0) d = 2; // cents come in pairs
    } else if (u === 0) {
      d = abs < 100 && !Number.isInteger(abs) ? 2 : 0;
    } else {
      d = abs / size < 100 ? 1 : 0;
    }
    const s = (abs / size).toFixed(d);
    return u > 0 && s.includes('.') ? s.replace(/\.?0+$/, '') : s;
  };
  let u = 0;
  while (u < UNITS.length - 1 && abs >= UNITS[u + 1][0]) u++;
  let s = body(u);
  // 999,960 rounds to "1000k"; promote it to "$1M".
  if (Number(s) >= 1000 && u < UNITS.length - 1) s = body(++u);
  const sign = v < 0 && Number(s) !== 0 ? '−' : '';
  return `${sign}$${s}${UNITS[u][1]}`;
}

/** Whole dollars with separators, for spoken summaries. */
export function plainCurrency(v: number): string {
  const n = Math.round(Math.abs(v));
  const s = String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${v < 0 && n !== 0 ? '-' : ''}$${s}`;
}

/**
 * Which X labels to draw when each needs `labelWidth` and slots are
 * `slot` wide. Counts back from the newest so the last is always kept.
 */
export function labelIndices(count: number, slot: number, labelWidth: number): number[] {
  if (count <= 0 || !(slot > 0)) return [];
  const every = Math.max(1, Math.ceil(labelWidth / slot));
  const out: number[] = [];
  for (let i = count - 1; i >= 0; i -= every) out.push(i);
  return out.reverse();
}

// ── X positions ──────────────────────────────────────────────────────

function dateToDays(s: string): number {
  const m = /^(\d{4})-(\d{2})(?:-(\d{2}))?$/.exec(s);
  if (m) {
    const [mo, d] = [Number(m[2]), Number(m[3] ?? 1)];
    if (mo < 1 || mo > 12 || d < 1 || d > 31) return NaN;
    return Date.UTC(Number(m[1]), mo - 1, d) / 86400000;
  }
  return /^\d{4}-\d{2}-\d{2}T/.test(s) ? Date.parse(s) / 86400000 : NaN;
}

/**
 * Numeric X for one or more series that share an axis. Numbers are used
 * as they are, ISO dates become day numbers (so a gap in the data is a gap
 * on the axis). Anything else, or data out of order, falls back to index.
 */
export function xValues(series: readonly (readonly (number | string)[])[]): number[][] {
  const all = series.flat();
  const convert = all.every((x) => typeof x === 'number')
    ? (x: number | string) => x as number
    : all.every((x) => typeof x === 'string')
      ? (x: number | string) => dateToDays(x as string)
      : () => NaN;
  const out = series.map((s) => s.map(convert));
  const usable = out.every((s) =>
    s.every((x, i) => Number.isFinite(x) && (i === 0 || x >= s[i - 1])),
  );
  return usable ? out : series.map((s) => s.map((_, i) => i));
}

/** Column geometry: slot per bar, bar capped at 24pt with a gap of 2pt or more. */
export function bandLayout(count: number, width: number): { slot: number; bar: number } {
  if (count <= 0 || !(width > 0)) return { slot: 0, bar: 0 };
  const slot = width / count;
  return { slot, bar: Math.max(1, Math.min(24, slot * 0.64, slot - 2)) };
}

// ── Spoken summaries (VoiceOver) ─────────────────────────────────────

type Format = (v: number) => string;

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** "Line chart, 90 points, from $1,000 to $1,100, up 10%". */
export function lineSummary(
  values: readonly (number | null | undefined)[],
  format: Format = plainCurrency,
): string {
  const vs = finite(values);
  if (vs.length === 0) return 'Line chart, no data';
  if (vs.length === 1) return `Line chart, 1 point, ${format(vs[0])}`;
  const a = vs[0];
  const b = vs[vs.length - 1];
  const head = `Line chart, ${plural(vs.length, 'point')}, from ${format(a)} to ${format(b)}`;
  if (a === b) return `${head}, unchanged`;
  const dir = b > a ? 'up' : 'down';
  // From zero, or across it, a percentage is undefined or misleading.
  if (a === 0 || a < 0 !== b < 0) return `${head}, ${dir}`;
  const pct = Math.abs(((b - a) / a) * 100);
  const shown = pct < 0.1 ? 'less than 0.1' : String(Number(pct.toFixed(pct < 10 ? 1 : 0)));
  return `${head}, ${dir} ${shown}%`;
}

/** "Bar chart, 12 bars, highest $900 in Mar, lowest -$200 in Jun". */
export function barSummary(
  bars: readonly { label: string; value: number | null }[],
  format: Format = plainCurrency,
): string {
  const ok = bars.filter(
    (b): b is { label: string; value: number } => b.value != null && Number.isFinite(b.value),
  );
  if (ok.length === 0) return 'Bar chart, no data';
  const say = (b: { label: string; value: number }) =>
    b.label ? `${format(b.value)} in ${b.label}` : format(b.value);
  if (ok.length === 1) return `Bar chart, 1 bar, ${say(ok[0])}`;
  const hi = ok.reduce((m, b) => (b.value > m.value ? b : m));
  const lo = ok.reduce((m, b) => (b.value < m.value ? b : m));
  return `Bar chart, ${ok.length} bars, highest ${say(hi)}, lowest ${say(lo)}`;
}

/** "Donut chart, 3 segments, total $100. Rent 50%, Food 30%, Fun 20%". */
export function donutSummary(
  segments: readonly { label: string; value: number }[],
  format: Format = plainCurrency,
): string {
  const ok = segments
    .filter((s) => Number.isFinite(s.value) && s.value > 0)
    .sort((a, b) => b.value - a.value);
  if (ok.length === 0) return 'Donut chart, no data';
  const total = ok.reduce((t, s) => t + s.value, 0);
  const share = (v: number) => {
    const p = (v / total) * 100;
    return p < 1 ? 'under 1%' : `${Math.round(p)}%`;
  };
  const top = ok.slice(0, 5).map((s) => `${s.label} ${share(s.value)}`);
  const more = ok.length > 5 ? `, and ${ok.length - 5} more` : '';
  return `Donut chart, ${plural(ok.length, 'segment')}, total ${format(total)}. ${top.join(', ')}${more}`;
}
