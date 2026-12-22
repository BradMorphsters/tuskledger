/**
 * Measured width for a chart container. 0 until the first layout pass, and
 * every chart draws nothing at 0. Rounded so sub-pixel layout noise can't
 * rebuild the paths.
 */
import { useCallback, useState } from 'react';
import type { LayoutChangeEvent } from 'react-native';

export function useChartWidth(): [number, (e: LayoutChangeEvent) => void] {
  const [width, setWidth] = useState(0);
  const onLayout = useCallback((e: LayoutChangeEvent) => {
    setWidth(Math.round(e.nativeEvent.layout.width));
  }, []);
  return [width, onLayout];
}
