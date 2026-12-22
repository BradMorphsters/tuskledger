/** Cash flow: the forecast and the calendar, one at a time. */
import { useState } from 'react';
import { View } from 'react-native';
import type { CashFlowDoc } from '../docs/types';
import { localToday } from '../spending/months';
import { space } from '../theme';
import Segmented from '../wealth/Segmented';
import CalendarPane from './CalendarPane';
import ForecastPane from './ForecastPane';

const VIEWS = [
  { key: 'forecast', label: 'Forecast' },
  { key: 'calendar', label: 'Calendar' },
] as const;

export default function CashFlowBody({ data }: { data: CashFlowDoc }) {
  const [view, setView] = useState<'forecast' | 'calendar'>('forecast');
  const today = localToday();
  return (
    <View>
      <Segmented options={VIEWS} value={view} onChange={setView} style={{ marginBottom: space(4) }} />
      {view === 'forecast' ? <ForecastPane data={data} today={today} /> : <CalendarPane data={data} today={today} />}
    </View>
  );
}
