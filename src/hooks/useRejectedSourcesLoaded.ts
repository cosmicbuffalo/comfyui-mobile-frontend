import { useEffect, useState } from 'react';
import { loadRejectedSources } from '@/utils/rejectedSources';

/**
 * True once every source's reject index has loaded. "Delete rejected" is only
 * offered then: after a cold start the temp index is not read by anything else,
 * so the count and the delete would silently skip temp files.
 *
 * A failed read is retried when the connection returns or when `retryKey`
 * changes (the menu opening), so a transient failure at mount cannot hide the
 * action for the rest of the panel's life.
 */
export function useRejectedSourcesLoaded(retryKey?: unknown): boolean {
  const [loaded, setLoaded] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (loaded) return;
    let cancelled = false;
    void loadRejectedSources().then((ok) => {
      if (!cancelled && ok) setLoaded(true);
    });
    return () => {
      cancelled = true;
    };
  }, [loaded, attempt, retryKey]);
  useEffect(() => {
    if (loaded) return;
    const retry = () => setAttempt((n) => n + 1);
    window.addEventListener('online', retry);
    return () => window.removeEventListener('online', retry);
  }, [loaded]);
  return loaded;
}
