import { useEffect, useEffectEvent, useLayoutEffect, useRef } from 'react';

/** While `unsaved` answers that something typed would go, the browser asks before the page is left or reloaded. */
export function useUnloadQuestion(unsaved: () => boolean) {
  const holds = useEffectEvent(unsaved);
  useEffect(() => {
    const ask = (event: BeforeUnloadEvent) => {
      if (holds()) event.preventDefault();
    };
    window.addEventListener('beforeunload', ask);
    return () => window.removeEventListener('beforeunload', ask);
  }, []);
}

/**
 * Runs `leave` when the component goes, as with its page: a line or a form in a list then saves what is typed in it.
 * Answers whether it has gone, so that a failure is told elsewhere.
 */
export function useOnLeave(leave: () => void) {
  const gone = useRef(false);
  const run = useEffectEvent(leave);
  // A layout effect: the pickers inside still answer.
  useLayoutEffect(() => {
    gone.current = false;
    return () => {
      gone.current = true;
      run();
    };
  }, []);
  return gone;
}
