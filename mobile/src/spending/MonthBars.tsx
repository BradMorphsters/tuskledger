/** Monthly totals as bars, with the finished months' average line. */
import { useMemo } from 'react';
import { BarChart, compactCurrency, plainCurrency } from '../charts';
import { useMask } from '../privacy';
import { useTheme } from '../theme';
import { finishedAverage, fullMonth, monthValues, shortMonth, type MonthTotals } from './months';
import type { Flow } from './sql';

interface Props {
  rows: readonly MonthTotals[];
  months: string[];
  first: string;
  current: string;
  selected: string;
  onSelect(month: string): void;
  flow?: Flow;
  height?: number;
}

const NAMES: Record<Flow, string> = { spending: 'Spending', income: 'Income', transfers: 'Transfers' };

export default function MonthBars({
  rows, months, first, current, selected, onSelect, flow = 'spending', height = 150,
}: Props) {
  const { colors } = useTheme();
  const { hidden, mask } = useMask();
  const values = useMemo(() => monthValues(rows, months, first, current), [rows, months, first, current]);
  const data = useMemo(
    () => months.map((m, i) => ({ key: m, label: shortMonth(m), value: values[i] })),
    [months, values],
  );
  const average = finishedAverage(values, months, current);
  const index = months.indexOf(selected);

  const label = useMemo(() => {
    const name = `${NAMES[flow]} by month, bar chart`;
    if (hidden) return `${name}, amounts hidden`;
    const known = months.flatMap((m, i) => {
      const v = values[i];
      return v == null ? [] : [`${fullMonth(m)} ${plainCurrency(v)}`];
    });
    const avg = average == null ? '' : ` Average ${plainCurrency(average)}.`;
    return `${name}. ${known.join(', ') || 'No data'}.${avg}`;
  }, [flow, hidden, months, values, average]);

  return (
    <BarChart
      data={data}
      height={height}
      color={flow === 'income' ? colors.income : colors.accent}
      selectedIndex={index < 0 ? null : index}
      // Tapping the selected bar asks to clear it; one is always selected.
      onSelect={(i) => {
        if (i != null) onSelect(months[i]);
      }}
      average={average ?? false}
      labelWidth={26}
      formatValue={(v) => mask(compactCurrency(v))}
      accessibilityLabel={label}
    />
  );
}
