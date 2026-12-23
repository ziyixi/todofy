import { useCallback } from 'react';
import { TOAST_MS, useKit } from '@ziyixi/ui-kit';

/** The longest notices are three sentences: a tenth of a second for each character reads them. */
const readingTime = (words: string) => Math.max(TOAST_MS, words.length * 100);

/** Says how an action ended at the foot of the screen, wherever the page is scrolled to. */
export function useTell() {
  const { toast } = useKit();
  return useCallback(
    (message: string, tone: 'ok' | 'danger' = 'ok') => toast({ message, tone, duration: readingTime(message) }),
    [toast],
  );
}
