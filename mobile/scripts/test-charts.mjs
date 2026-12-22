/**
 * Pure-function unit tests for the chart layer (src/charts/scale.ts,
 * path.ts, color.ts).
 *
 * Not jest — plain Node. Run from the mobile/ dir:
 *   node scripts/test-charts.mjs
 * (Node >= 22.18 strips the TS types; see test-pace.mjs for older Node.)
 *
 * All series here are synthetic. The random ones use a fixed seed, so a
 * failure reproduces.
 */
import * as S from '../src/charts/scale.ts';
import * as P from '../src/charts/path.ts';
import { donutRamp, mixHex } from '../src/charts/color.ts';

let failures = 0;
let passes = 0;
function ok(label, cond, detail = '') {
  if (cond) passes++;
  else {
    failures++;
    console.log(`FAIL  ${label} ${detail}`);
  }
}
const eq = (label, got, want) => {
  const [g, w] = [JSON.stringify(got), JSON.stringify(want)];
  ok(label, g === w, `got ${g}, want ${w}`);
};
const near = (label, got, want, tol = 1e-9) =>
  ok(label, Math.abs(got - want) <= tol, `got ${got}, want ${want}`);

let seed = 42;
const rand = () => {
  seed = (seed * 1664525 + 1013904223) % 4294967296;
  return seed / 4294967296;
};

// ── scale.ts: domains ────────────────────────────────────────────────
eq('extent skips null and NaN', S.extent([null, 3, NaN, -2, undefined]), { min: -2, max: 3 });
eq('extent of nothing', S.extent([null, NaN]), null);

const lin = S.linearScale(0, 10, 100, 0);
eq('linear scale, inverted range', [lin(0), lin(5), lin(10)], [100, 50, 0]);
eq('linear scale, zero-width domain → midpoint', S.linearScale(7, 7, 0, 80)(7), 40);

{
  const d = S.fitDomain(500000, 510000);
  ok('level series is not zero-anchored', d.min > 490000 && d.min < 500000 && d.max > 510000);
  const f = S.fitDomain(250, 250);
  ok('all-equal gets a real span around the value', f.min < 250 && f.max > 250);
  const z = S.fitDomain(0, 0);
  ok('all-zero gets a real span', z.max > z.min);
  ok('padding never crosses zero from above', S.fitDomain(1, 100).min >= 0);
  ok('padding never crosses zero from below', S.fitDomain(-100, -1).max <= 0);
  eq('includeZero pins the floor exactly', S.fitDomain(40, 100, { includeZero: true }).min, 0);
  eq('includeZero, all negative, pins the top', S.fitDomain(-90, -10, { includeZero: true }).max, 0);
  eq('non-finite input is safe', S.fitDomain(NaN, 5), { min: 0, max: 1 });
}

eq('niceStep', [0.7, 1, 12, 23, 30, 730, 0].map(S.niceStep), [1, 1, 20, 25, 50, 1000, 1]);

eq('niceDomain 0..100 from zero', S.niceDomain(3, 95, { includeZero: true }).ticks, [0, 25, 50, 75, 100]);
for (let i = 0; i < 500; i++) {
  const mag = 10 ** (rand() * 8 - 1);
  const a = (rand() - 0.4) * mag;
  const b = a + rand() * mag * (i % 7 ? 1 : 0); // every 7th is flat
  const includeZero = i % 2 === 0;
  const d = S.niceDomain(a, b, { includeZero });
  const tag = `nice #${i} [${a}, ${b}]`;
  ok(`${tag} covers the data`, d.min <= a && d.max >= b, JSON.stringify(d));
  ok(`${tag} tick count`, d.ticks.length >= 3 && d.ticks.length <= 7, String(d.ticks.length));
  ok(`${tag} ends on ticks`, d.ticks[0] === d.min && d.ticks.at(-1) === d.max);
  const labels = d.ticks.map((t) => S.compactCurrency(t, { step: d.step }));
  // Below a cent-sized step two labels may legitimately match.
  if (d.step >= 0.01) ok(`${tag} labels are distinct`, new Set(labels).size === labels.length, labels.join(' '));
  if (includeZero) ok(`${tag} has a zero tick`, d.ticks.includes(0));
}

// ── scale.ts: labels ─────────────────────────────────────────────────
for (const [v, want] of [
  [0, '$0'], [340, '$340'], [12.5, '$12.50'], [1200, '$1.2k'], [1000, '$1k'],
  [-2500000, '−$2.5M'], [123456, '$123k'], [999.6, '$1k'], [999960, '$1M'],
  [3.2e9, '$3.2B'], [-0.001, '$0.00'], [null, '—'], [NaN, '—'],
]) eq(`compactCurrency ${v}`, S.compactCurrency(v), want);
eq('step adds precision', S.compactCurrency(101250, { step: 250 }), '$101.25k');
eq('plainCurrency', [1234567.4, -1500, -0.2].map(S.plainCurrency), ['$1,234,567', '-$1,500', '$0']);

eq('labels thin from the newest end', S.labelIndices(12, 20, 50), [2, 5, 8, 11]);
eq('labels all fit', S.labelIndices(3, 60, 50), [0, 1, 2]);
eq('labels, nothing to show', [S.labelIndices(0, 20, 50), S.labelIndices(5, 0, 50)], [[], []]);

eq('band caps the bar at 24', S.bandLayout(4, 400), { slot: 100, bar: 24 });
{
  const b = S.bandLayout(60, 300);
  ok('narrow band keeps a 2pt gap at 5pt slots', b.slot - b.bar >= 1.8 && b.bar >= 1);
}
eq('band degenerate', S.bandLayout(0, 300), { slot: 0, bar: 0 });

// ── scale.ts: x positions ────────────────────────────────────────────
eq('numeric x kept', S.xValues([[1, 5, 9]]), [[1, 5, 9]]);
{
  const [d] = S.xValues([['2026-01-30', '2026-02-02', '2026-02-03']]);
  eq('dates are spaced by real days', [d[1] - d[0], d[2] - d[1]], [3, 1]);
  const [m] = S.xValues([['2026-01', '2026-02']]);
  eq('YYYY-MM dates', m[1] - m[0], 31);
}
eq('labels fall back to index', S.xValues([['Jan', 'Feb', 'Mar']]), [[0, 1, 2]]);
eq('out-of-order dates fall back to index', S.xValues([['2026-02-01', '2026-01-01']]), [[0, 1]]);
eq('impossible date falls back to index', S.xValues([['2026-13-01', '2026-14-01']]), [[0, 1]]);
eq('two series share one mode', S.xValues([[1, 2], ['a', 'b', 'c']]), [[0, 1], [0, 1, 2]]);
eq('empty series', S.xValues([[], []]), [[], []]);

// ── scale.ts: summaries ──────────────────────────────────────────────
eq('line up', S.lineSummary([1000, 1050, 1100]), 'Line chart, 3 points, from $1,000 to $1,100, up 10%');
eq('line down, nulls skipped', S.lineSummary([null, 200, 150, null]), 'Line chart, 2 points, from $200 to $150, down 25%');
eq('line flat', S.lineSummary([5, 5]), 'Line chart, 2 points, from $5 to $5, unchanged');
eq('line from zero has no percent', S.lineSummary([0, 50]), 'Line chart, 2 points, from $0 to $50, up');
eq('line across zero has no percent', S.lineSummary([-50, 50]), 'Line chart, 2 points, from -$50 to $50, up');
eq('debt shrinking reads as up', S.lineSummary([-200, -100]), 'Line chart, 2 points, from -$200 to -$100, up 50%');
eq('line tiny move', S.lineSummary([100000, 100001]), 'Line chart, 2 points, from $100,000 to $100,001, up less than 0.1%');
eq('line empty / single', [S.lineSummary([]), S.lineSummary([7])], ['Line chart, no data', 'Line chart, 1 point, $7']);
eq('line custom format', S.lineSummary([1, 2], (v) => `${v}%`), 'Line chart, 2 points, from 1% to 2%, up 100%');
eq('bar', S.barSummary([{ label: 'Jan', value: 10 }, { label: 'Feb', value: -20 }, { label: 'Mar', value: 90 }]),
  'Bar chart, 3 bars, highest $90 in Mar, lowest -$20 in Feb');
eq('bar empty / single', [S.barSummary([]), S.barSummary([{ label: 'Jan', value: 5 }])],
  ['Bar chart, no data', 'Bar chart, 1 bar, $5 in Jan']);
eq('donut', S.donutSummary([{ label: 'Food', value: 30 }, { label: 'Rent', value: 50 }, { label: 'Fun', value: 20 }]),
  'Donut chart, 3 segments, total $100. Rent 50%, Food 30%, Fun 20%');
ok('donut caps the list', S.donutSummary(Array.from({ length: 8 }, (_, i) => ({ label: `C${i}`, value: 1 + i }))).endsWith('and 3 more'));
eq('donut empty', S.donutSummary([{ label: 'x', value: 0 }]), 'Donut chart, no data');

// ── path.ts: lines ───────────────────────────────────────────────────
const nums = (s) => (s.match(/-?\d+(\.\d+)?/g) ?? []).map(Number);
const pts = (ys, dx = 10) => ys.map((y, i) => ({ x: i * dx, y }));

for (const fn of ['polylinePath', 'monotonePath']) {
  eq(`${fn} empty`, P[fn]([]), '');
  eq(`${fn} all null`, P[fn](pts([null, NaN])), '');
  eq(`${fn} one point is a dot`, P[fn]([{ x: 4, y: 5 }]), 'M4,5L4.01,5');
  eq(`${fn} two points`, P[fn](pts([1, 3])), 'M0,1L10,3');
  eq(`${fn} gap makes two runs`, (P[fn](pts([1, 2, 3, null, 5, 6, 7])).match(/M/g) ?? []).length, 2);
}
eq('polyline', P.polylinePath(pts([0, 5, 2])), 'M0,0L10,5L20,2');
ok('monotone flat stays flat', nums(P.monotonePath(pts([4, 4, 4, 4]))).filter((_, i) => i % 2).every((y) => y === 4));
ok('monotone survives repeated x', !/NaN|Infinity/.test(P.monotonePath([{ x: 0, y: 0 }, { x: 5, y: 3 }, { x: 5, y: 9 }, { x: 8, y: 1 }])));

/** Walk every cubic in `d` and check it stays between its two endpoints. */
function overshoot(d) {
  let worst = 0;
  let cur = null;
  for (const m of d.matchAll(/([MLC])([^MLCZ]*)/g)) {
    const n = nums(m[2]);
    if (m[1] === 'C') {
      const [x0, y0] = cur;
      const [x1, y1, x2, y2, x3, y3] = n;
      const [lo, hi] = [Math.min(y0, y3), Math.max(y0, y3)];
      let px = x0;
      let py = y0;
      const dir = Math.sign(y3 - y0);
      for (let k = 1; k <= 25; k++) {
        const t = k / 25;
        const u = 1 - t;
        const bez = (a, b, c, e) => u * u * u * a + 3 * u * u * t * b + 3 * u * t * t * c + t * t * t * e;
        const [x, y] = [bez(x0, x1, x2, x3), bez(y0, y1, y2, y3)];
        worst = Math.max(worst, lo - y, y - hi, px - x, dir * (py - y));
        [px, py] = [x, y];
      }
    }
    cur = n.slice(-2);
  }
  return worst;
}
for (let i = 0; i < 300; i++) {
  let x = 0;
  let y = 100;
  const series = Array.from({ length: 3 + Math.floor(rand() * 40) }, () => {
    x += 0.5 + rand() * 20;
    y += (rand() - 0.5) * (rand() < 0.1 ? 400 : 20);
    return { x, y };
  });
  const over = overshoot(P.monotonePath(series));
  ok(`monotone #${i} never overshoots or doubles back`, over <= 0.011, `by ${over}`);
}

{
  const a = P.areaPath(pts([5, 2, 8]), 50);
  ok('area closes on the baseline', a.startsWith('M0,5') && a.endsWith('L20,50L0,50Z'), a);
  eq('area straight', P.areaPath(pts([5, 2]), 50, false), 'M0,5L10,2L10,50L0,50Z');
  eq('area ignores lone points', P.areaPath(pts([5, null, 6]), 50), '');
  eq('area per run', (P.areaPath(pts([1, 2, null, 3, 4]), 9).match(/Z/g) ?? []).length, 2);
}

// ── path.ts: downsample / nearest ────────────────────────────────────
for (const len of [5, 50, 365, 2000]) {
  for (const n of [2, 3, 4, 10, 120]) {
    const src = Array.from({ length: len }, (_, i) => ({ x: i, y: Math.sin(i / 9) * 50 + rand() * 10 }));
    src[Math.floor(len * 0.37)].y = 900; // one-day spikes LTTB could miss
    src[Math.floor(len * 0.71)].y = -900;
    const out = P.downsample(src, n);
    const tag = `downsample ${len}→${n}`;
    ok(`${tag} size`, out.length === Math.min(len, out.length) && out.length <= Math.max(n, 2));
    ok(`${tag} keeps the ends`, out[0] === src[0] && out.at(-1) === src.at(-1));
    ok(`${tag} ascending`, out.every((p, i) => i === 0 || p.x > out[i - 1].x));
    if (n >= 4) ok(`${tag} keeps extremes`, out.some((p) => p.y === 900) && out.some((p) => p.y === -900));
  }
}
eq('downsample short input is a copy', P.downsample(pts([1, 2]), 10), pts([1, 2]));
eq('downsample empty', P.downsample([], 10), []);

eq('nearest', [-5, 0, 4, 6, 14, 99].map((x) => P.nearestIndex([0, 10, 20], x)), [0, 0, 0, 1, 1, 2]);
eq('nearest tie goes left', P.nearestIndex([0, 10], 5), 0);
eq('nearest single / empty / NaN', [P.nearestIndex([7], 1), P.nearestIndex([], 1), P.nearestIndex([1, 2], NaN)], [0, -1, -1]);
for (let i = 0; i < 200; i++) {
  const xs = Array.from({ length: 1 + Math.floor(rand() * 30) }, () => rand() * 100).sort((a, b) => a - b);
  const x = rand() * 120 - 10;
  const best = Math.min(...xs.map((v) => Math.abs(v - x)));
  near(`nearest #${i} matches brute force`, Math.abs(xs[P.nearestIndex(xs, x)] - x), best);
}

// ── path.ts: bars ────────────────────────────────────────────────────
eq('bar up', P.barPath(0, 10, 100, 40, 4), 'M0,100L0,44A4,4,0,0,1,4,40L6,40A4,4,0,0,1,10,44L10,100Z');
eq('bar down', P.barPath(0, 10, 100, 160, 4), 'M0,100L0,156A4,4,0,0,0,4,160L6,160A4,4,0,0,0,10,156L10,100Z');
ok('short bar clamps its radius', P.barPath(0, 10, 100, 98, 4).includes('A2,2'));
eq('bar degenerate', [P.barPath(0, 10, 5, 5), P.barPath(0, 0, 5, 1), P.barPath(0, 10, 5, NaN)], ['', '', '']);

// ── path.ts: donut ───────────────────────────────────────────────────
const TAU = Math.PI * 2;
eq('donut layout empty', P.donutLayout([0, null, NaN, -5]), []);
eq('donut layout single closes the ring', P.donutLayout([0, 12]), [{ index: 1, start: 0, end: TAU }]);
for (const vals of [[1, 1], [50, 30, 20], [1000, 1, 1, 1], [1e9, 1e-6], Array(40).fill(1), [5, 0, 5, -3, 9]]) {
  const gap = 0.04;
  const arcs = P.donutLayout(vals, { gap });
  const n = vals.filter((v) => v > 0).length;
  const used = Math.min(gap, Math.PI / n);
  const tag = `donut [${vals.slice(0, 5)}…]`;
  near(`${tag} arcs + gaps = 2π`, arcs.reduce((t, a) => t + a.end - a.start, 0) + n * used, TAU, 1e-9);
  ok(`${tag} in order, gap apart`, arcs.every((a, i) => a.end > a.start && (i === 0 || Math.abs(a.start - arcs[i - 1].end - used) < 1e-9)));
  ok(`${tag} slivers stay visible`, arcs.every((a) => a.end - a.start >= Math.min(0.03, (TAU - n * used) / n) - 1e-9));
}
{
  const [a, b] = P.donutLayout([75, 25], { gap: 0.02 });
  near('donut proportions', (a.end - a.start) / (b.end - b.start), 3, 1e-9);
}

/** Every vertex of an arc path must sit inside its own ring and wedge. */
function insideWedge(d, r0, r1, start, end) {
  const ends = [...d.matchAll(/[ML]([-\d.]+),([-\d.]+)|A[-\d.]+,[-\d.]+,0,\d,\d,([-\d.]+),([-\d.]+)/g)]
    .map((m) => [Number(m[1] ?? m[3]), Number(m[2] ?? m[4])]);
  return ends.length > 3 && ends.every(([x, y]) => {
    const r = Math.hypot(x, y);
    const a = (Math.atan2(x, -y) + TAU) % TAU;
    const e = 0.02 / Math.max(r0, 1) + 1e-3;
    return r >= r0 - 0.02 && r <= r1 + 0.02 && a >= start - e && a <= end + e;
  });
}
for (const [s, e] of [[0.1, 0.13], [0.1, 0.4], [0.1, 1.5], [0.1, 3.3], [0.1, 6.2]]) {
  const d = P.donutArcPath(0, 0, 60, 80, s, e);
  ok(`arc ${s}..${e} stays in its wedge`, !d.includes('NaN') && insideWedge(d, 60, 80, s, e), d);
}
{
  const ring = P.donutArcPath(0, 0, 60, 80, 0, TAU);
  eq('full ring is two closed circles', [(ring.match(/Z/g) ?? []).length, (ring.match(/A/g) ?? []).length], [2, 4]);
  eq('arc degenerate', [P.donutArcPath(0, 0, 60, 80, 1, 1), P.donutArcPath(0, 0, 80, 60, 0, 1), P.donutArcPath(0, 0, 60, 80, NaN, 1)], ['', '', '']);
  ok('pie (no hole) is finite', !/NaN|Infinity/.test(P.donutArcPath(0, 0, 0, 80, 0, 2)));
}
{
  const arcs = P.donutLayout([1, 1, 1, 1]);
  const at = (a, r) => P.donutHit(r * Math.sin(a), -r * Math.cos(a), 60, 80, arcs);
  eq('hit each quarter', [0.7, 2.3, 3.9, 5.5].map((a) => at(a, 70)), [0, 1, 2, 3]);
  eq('hit in the hole / outside', [at(0.7, 20), at(0.7, 120)], [-1, -1]);
  eq('hit in a gap goes to a neighbour', [at(0.001, 70), at(TAU - 0.001, 70)], [0, 3]);
  eq('hit with no arcs', P.donutHit(70, 0, 60, 80, []), -1);
}

// ── color.ts ─────────────────────────────────────────────────────────
eq('mixHex', [mixHex('#000000', '#ffffff', 0.5), mixHex('rgba(0,0,0,1)', '#ffffff', 0.5)], ['#808080', 'rgba(0,0,0,1)']);
{
  const pal = { accent: '#aa0000', link: '#0000aa', income: '#00aa00', warning: '#aaaa00', expense: '#aa00aa', surface: '#ffffff' };
  eq('ramp starts with the palette', donutRamp(pal, 5), ['#aa0000', '#0000aa', '#00aa00', '#aaaa00', '#aa00aa']);
  eq('ramp of 15 has no repeats', new Set(donutRamp(pal, 15)).size, 15);
  ok('light scheme shifts warning', donutRamp(pal, 4, true)[3] !== '#aaaa00');
}

console.log(`${passes} passed, ${failures} failed`);
console.log(failures === 0 ? 'ALL PASS' : `${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
