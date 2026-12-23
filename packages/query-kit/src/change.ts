import { useQueryClient } from '@tanstack/react-query';
import { useMutation } from './mutation.ts';

/** A change the page sends: when it went well everything shown is read anew before `done`, else `failed` says why. */
export function useChange<TData, TInput = void>(
  change: (input: TInput) => Promise<TData>,
  done: (result: TData) => void,
  failed: (error: Error) => void,
) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: change,
    onSuccess: async (result) => {
      await client.invalidateQueries();
      done(result);
    },
    onError: failed,
  });
}
