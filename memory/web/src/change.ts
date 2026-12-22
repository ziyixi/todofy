/** Runs a change, tells what went wrong, and reads the page again when it went well. */
import { useQueryClient } from '@tanstack/react-query';
import { useMutation } from '@ziyixi/query-kit';
import { useKit } from '@ziyixi/ui-kit';
import { errorMessage } from './api.ts';

export function useChange<T, V = void>(change: (input: V) => Promise<T>, done: (result: T) => void) {
  const client = useQueryClient();
  const { toast } = useKit();
  return useMutation({
    mutationFn: change,
    onSuccess: async (result) => {
      await client.invalidateQueries();
      done(result);
    },
    onError: (error) => toast({ message: errorMessage(error), tone: 'danger' }),
  });
}
