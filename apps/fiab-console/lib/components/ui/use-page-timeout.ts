import { useCallback, useEffect, useRef } from 'react';

/** `setTimeout` that ends with the component: nothing runs, or is set, after the unmount. */
export function usePageTimeout(): (work: () => void, ms: number) => void {
  const timers = useRef<Set<ReturnType<typeof setTimeout>> | null>(null);
  useEffect(() => {
    const mine = new Set<ReturnType<typeof setTimeout>>();
    timers.current = mine;
    return () => { timers.current = null; mine.forEach(clearTimeout); };
  }, []);
  return useCallback((work, ms) => {
    const mine = timers.current;
    if (!mine) return;
    const timer = setTimeout(() => { mine.delete(timer); work(); }, ms);
    mine.add(timer);
  }, []);
}
