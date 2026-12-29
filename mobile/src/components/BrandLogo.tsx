/** The app icon's artwork, already cut to its rounded shape. Decorative. */
import { Image } from 'react-native';

export const LOGO_SIZE = 112;

export default function BrandLogo({ size = LOGO_SIZE }: { size?: number }) {
  return (
    <Image
      source={require('../../assets/brand-mark.png')}
      style={{ width: size, height: size }}
      fadeDuration={0}
      accessible={false}
    />
  );
}
