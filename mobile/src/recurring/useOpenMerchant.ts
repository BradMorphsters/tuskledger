/** Open a document's merchant under the name the mirror knows it by. */
import { useCallback } from 'react';
import { useOpen } from '../spending/useOpen';
import { mirrorMerchant, type Known } from './queries';

export function useOpenMerchant(): (k: Known) => void {
  const open = useOpen();
  return useCallback(
    (k: Known) => {
      const go = (name: string | null) => open.merchant(name ?? k.name, { flow: k.income ? 'income' : 'spending' });
      mirrorMerchant(k).then(go, () => go(null));
    },
    [open],
  );
}
