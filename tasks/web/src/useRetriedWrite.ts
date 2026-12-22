import { useMemo, useRef } from 'react';
import { RpcStatusError } from '@ziyixi/proto/http-client';

/** What a form sent under `requestId`, over `original` (or as something new), until its answer comes. */
export interface Attempt<Form, Saved> {
  form: Form;
  original: Saved | undefined;
  requestId: string;
}
type Send<Form, Saved> = (form: Form, original: Saved | undefined, requestId: string) => Promise<Saved>;

/**
 * A form's write that survives a lost answer. The same form is sent again under its first request ID, so the server
 * does it once. A form that changed since is not sent under that ID, which the server would refuse: what was sent is
 * sent again first, and the form then goes over its answer. A refusal wrote nothing, so the next save starts over.
 * `kept` is what `lost` answered when the same form was closed.
 */
export function useRetriedWrite<Form, Saved>(kept?: Attempt<Form, Saved>) {
  const lost = useRef(kept);
  /** What a lost write turned out to have saved, while the form's own changes are not written over it yet. */
  const landed = useRef<Saved>(undefined);
  return useMemo(() => {
    async function deliver(attempt: Attempt<Form, Saved>, send: Send<Form, Saved>) {
      lost.current = attempt;
      try {
        const saved = await send(attempt.form, attempt.original, attempt.requestId);
        lost.current = undefined;
        return saved;
      } catch (reason) {
        if (reason instanceof RpcStatusError && reason.status.httpStatus < 500) lost.current = undefined;
        throw reason;
      }
    }
    return {
      async write(form: Form, original: Saved | undefined, send: Send<Form, Saved>): Promise<Saved> {
        const before = lost.current;
        if (before && JSON.stringify(before.form) !== JSON.stringify(form))
          landed.current = await deliver(before, send);
        const saved = await deliver(
          lost.current ?? { form, original: landed.current ?? original, requestId: crypto.randomUUID() },
          send,
        );
        landed.current = undefined;
        return saved;
      },
      /** The write whose answer was lost, if there is one. */
      lost: () => lost.current,
      /** The form was given up: the next one is something else. */
      forget() {
        lost.current = undefined;
        landed.current = undefined;
      },
    };
  }, []);
}
