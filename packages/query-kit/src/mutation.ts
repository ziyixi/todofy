/**
 * TanStack Query's useMutation, except that a mutation always runs the options of the latest committed render.
 *
 * TanStack applies a render's options in a passive effect (useEffect), so `mutate()` called after a commit but before
 * that effect ran (a click right after a query settled, an etag arrived or a lookup confirmed a row) ran the previous
 * render's mutationFn and callbacks, with the state that render saw. Here every function option is read from a ref that
 * a layout effect updates within the commit, before the browser can deliver the next event. Every web UI imports
 * useMutation from here instead of from TanStack.
 */
import { useLayoutEffect, useRef } from 'react';
import {
  useMutation as useQueryMutation,
  type DefaultError,
  type UseMutationOptions,
  type UseMutationResult,
} from '@tanstack/react-query';

type Options<TData, TError, TVariables, TContext> = UseMutationOptions<TData, TError, TVariables, TContext>;

export function useMutation<TData = unknown, TError = DefaultError, TVariables = void, TContext = unknown>(
  options: Options<TData, TError, TVariables, TContext>,
): UseMutationResult<TData, TError, TVariables, TContext> {
  const latest = useRef(options);
  useLayoutEffect(() => {
    latest.current = options;
  });
  return useQueryMutation<TData, TError, TVariables, TContext>({
    ...options,
    mutationFn: (variables, context) => {
      const run = latest.current.mutationFn;
      if (run === undefined) throw new Error('useMutation: no mutationFn');
      return run(variables, context);
    },
    onMutate: (variables, context) => latest.current.onMutate?.(variables, context) as TContext,
    onSuccess: (data, variables, result, context) => latest.current.onSuccess?.(data, variables, result, context),
    onError: (error, variables, result, context) => latest.current.onError?.(error, variables, result, context),
    onSettled: (data, error, variables, result, context) =>
      latest.current.onSettled?.(data, error, variables, result, context),
  });
}
