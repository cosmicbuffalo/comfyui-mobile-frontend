import { useEffect, useRef, useState } from 'react';

type BrowserState<T> = { path: string | null; listing: T | null; error: string; busy: boolean };
type BrowserOptions<T> = {
  pending?: (path: string, previous: T | null) => T | null;
  errorMessage: (error: unknown) => string;
  onError?: (message: string) => void;
};

/** Owns folder requests and ignores results after navigation, closing or unmount. */
export function useFolderBrowser<T>(fetchFolder: (path: string, signal: AbortSignal) => Promise<T>, options: BrowserOptions<T>) {
  const [state, setState] = useState<BrowserState<T>>({ path: null, listing: null, error: '', busy: false });
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const close = () => {
    request.current?.abort();
    setState({ path: null, listing: null, error: '', busy: false });
  };
  const browse = async (path: string) => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setState(previous => ({ path, listing: options.pending?.(path, previous.listing) ?? null, error: '', busy: true }));
    try {
      const listing = await fetchFolder(path, controller.signal);
      if (!controller.signal.aborted) setState({ path, listing, error: '', busy: false });
    } catch (error) {
      if (!controller.signal.aborted) {
        const message = options.errorMessage(error);
        options.onError?.(message);
        setState(previous => ({ ...previous, error: message, busy: false }));
      }
    }
  };
  return { ...state, browse, close };
}
