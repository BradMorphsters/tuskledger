/**
 * Categorical colours for the donut — pure, no RN.
 *
 * Order is fixed (accent, link, income, warning, expense) and repeats as
 * lighter tints after five. On the light scheme `accent` and `warning` are
 * both dark browns, close to indistinguishable side by side, so warning is
 * drawn as its tint there.
 *
 * Slots go by position. If a filter can reorder or drop segments, pass each
 * segment its own `color` so a category keeps its colour.
 */

export interface RampPalette {
  accent: string;
  link: string;
  income: string;
  warning: string;
  expense: string;
  surface: string;
}

/** Blend two #rrggbb colours; `t` = 0 is `a`. Other formats return `a`. */
export function mixHex(a: string, b: string, t: number): string {
  const parse = (h: string) =>
    /^#[0-9a-f]{6}$/i.test(h) ? [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16)) : null;
  const ca = parse(a);
  const cb = parse(b);
  if (!ca || !cb) return a;
  const k = Math.min(1, Math.max(0, t));
  return (
    '#' +
    ca
      .map((v, i) => Math.round(v + (cb[i] - v) * k).toString(16).padStart(2, '0'))
      .join('')
  );
}

export function donutRamp(c: RampPalette, count: number, light = false): string[] {
  const base = [
    c.accent,
    c.link,
    c.income,
    light ? mixHex(c.warning, c.surface, 0.4) : c.warning,
    c.expense,
  ];
  const out: string[] = [];
  for (let i = 0; i < count; i++) {
    const tier = Math.min(2, Math.floor(i / base.length));
    out.push(mixHex(base[i % base.length], c.surface, tier * 0.3));
  }
  return out;
}
