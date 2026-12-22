/**
 * MaskedText — a Text for sentences and labels that contain money or
 * percentages. (A lone figure should use MoneyText.)
 *
 * With "Hide amounts" on, the children are joined and masked as one
 * string, so a sign or symbol written as a separate child still masks
 * with its number, and VoiceOver hears words instead of dots. Children
 * must therefore be plain strings and numbers.
 */
import { Text, type TextProps } from 'react-native';
import { useMask } from '../privacy';

type Piece = string | number | false | null | undefined;

interface Props extends Omit<TextProps, 'children'> {
  children: Piece | Piece[];
}

export default function MaskedText({ children, ...rest }: Props) {
  const { hidden, mask, say } = useMask();
  if (!hidden) return <Text {...rest}>{children}</Text>;
  const text = [children].flat().filter((c) => c != null && c !== false).join('');
  return (
    <Text accessibilityLabel={say(text)} {...rest}>
      {mask(text)}
    </Text>
  );
}
