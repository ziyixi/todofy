/**
 * One at a time: `serial()` answers a function that runs each work it is given once every work given before has ended,
 * fulfilled or rejected, and answers that work's result. The LinksBackup object (backup-alarm.ts) runs its Alarm and
 * runOp through one: both decide on state.json, and while one waits for R2 the object lets another call in.
 * test/ops-catalog.test.ts holds it to that order.
 */
export function serial(): <T>(work: () => Promise<T>) => Promise<T> {
  // eslint-disable-next-line house/no-shared-promise -- only the LinksBackup object calls this, and its requests share one context
  let turn: Promise<void> = Promise.resolve();
  return <T>(work: () => Promise<T>): Promise<T> => {
    const result = turn.then(work);
    turn = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };
}
