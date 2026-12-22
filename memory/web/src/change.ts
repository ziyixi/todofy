/** Runs a change, tells what went wrong, and reads the page again when it went well. */
import { useChange as useAnyChange } from '@ziyixi/query-kit';
import { useKit } from '@ziyixi/ui-kit';
import { errorMessage } from './api.ts';

export function useChange<T, V = void>(change: (input: V) => Promise<T>, done: (result: T) => void) {
  const { toast } = useKit();
  return useAnyChange(change, done, (error) => toast({ message: errorMessage(error), tone: 'danger' }));
}
