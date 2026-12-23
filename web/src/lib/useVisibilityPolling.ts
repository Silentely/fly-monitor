import { useEffect, useRef } from 'react';

/**
 * Visibility-aware sequential polling hook.
 * - Uses a ref for the callback so changing closures never tear down and recreate timers.
 * - Schedules the next tick only after the previous execution settles (prevents request pile-up).
 * - Pauses while the tab is hidden (`document.hidden`) and immediately catches up when visible again.
 */
export function useVisibilityPolling(
  callback: (signal: AbortSignal) => Promise<void> | void,
  intervalMs: number,
  enabled: boolean,
): void {
  const callbackRef = useRef(callback);
  callbackRef.current = callback;

  useEffect(() => {
    if (!enabled || intervalMs <= 0) return;

    let stopped = false;
    let timerId: number | null = null;
    let activeController: AbortController | null = null;

    const clearScheduled = () => {
      if (timerId !== null) {
        window.clearTimeout(timerId);
        timerId = null;
      }
    };

    const scheduleNext = () => {
      clearScheduled();
      if (stopped) return;
      if (typeof document !== 'undefined' && document.hidden) return;
      timerId = window.setTimeout(() => {
        timerId = null;
        void runTick();
      }, intervalMs);
    };

    const runTick = async () => {
      if (stopped) return;
      if (typeof document !== 'undefined' && document.hidden) return;

      activeController?.abort();
      const controller = new AbortController();
      activeController = controller;

      try {
        await callbackRef.current(controller.signal);
      } catch {
        // Callers handle their own errors; keep polling resilient.
      } finally {
        if (activeController === controller) {
          activeController = null;
          if (!stopped) {
            scheduleNext();
          }
        }
      }
    };

    const onVisibilityChange = () => {
      if (stopped) return;
      if (document.hidden) {
        clearScheduled();
        activeController?.abort();
        activeController = null;
      } else {
        clearScheduled();
        void runTick();
      }
    };

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }

    scheduleNext();

    return () => {
      stopped = true;
      clearScheduled();
      activeController?.abort();
      activeController = null;
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
    };
  }, [enabled, intervalMs]);
}
