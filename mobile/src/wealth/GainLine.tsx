/**
 * Unrealized gain on the whole portfolio, plus how much of it the figure
 * covers. No day change: the mirror keeps no price history.
 */
import { View } from 'react-native';
import Chip from '../components/Chip';
import MaskedText from '../components/MaskedText';
import { formatDelta, space, useTheme } from '../theme';
import { percent, type PortfolioGain, signedPercent } from './math';

export default function GainLine({ gain }: { gain: PortfolioGain | null }) {
  const { type } = useTheme();
  if (!gain) return null;
  return (
    <View style={{ marginTop: space(2), gap: space(2) }}>
      <Chip
        label={`${formatDelta(gain.gain)} (${signedPercent(gain.pct)}) unrealized`}
        tone={gain.gain >= 0 ? 'income' : 'expense'}
        small
        money
      />
      {gain.coverage < 0.99 ? (
        <MaskedText style={type.small}>
          {`Based on the ${percent(gain.coverage)} of investments with a known cost.`}
        </MaskedText>
      ) : null}
    </View>
  );
}
