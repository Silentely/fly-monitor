import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion } from 'motion/react';
import { AlertCircle, AlertTriangle, CheckCircle2, Info, X } from 'lucide-react';
import { CURVES, SPRING_LAYOUT } from '../../lib/motion';

export type ToastVariant = 'success' | 'info' | 'warn' | 'error';

export interface ToastItem {
  id: string;
  variant: ToastVariant;
  message: string;
  title?: string;
  durationMs: number;
}

export interface ToastOptions {
  title?: string;
  durationMs?: number;
}

export interface ToastApi {
  show: (variant: ToastVariant, message: string, options?: ToastOptions) => string;
  success: (message: string, options?: ToastOptions) => string;
  info: (message: string, options?: ToastOptions) => string;
  warn: (message: string, options?: ToastOptions) => string;
  error: (message: string, options?: ToastOptions) => string;
  dismiss: (id: string) => void;
}

const NOOP_TOAST: ToastApi = {
  show: () => '',
  success: () => '',
  info: () => '',
  warn: () => '',
  error: () => '',
  dismiss: () => {},
};

const ToastContext = createContext<ToastApi>(NOOP_TOAST);

const DEFAULT_DURATION: Record<ToastVariant, number> = {
  success: 4000,
  info: 4500,
  warn: 6000,
  error: 8500,
};

function ToastIcon({ variant }: { variant: ToastVariant }) {
  if (variant === 'success') return <CheckCircle2 size={16} color="var(--status-ok)" style={{ flexShrink: 0, marginTop: 1 }} />;
  if (variant === 'warn') return <AlertTriangle size={16} color="var(--status-warn)" style={{ flexShrink: 0, marginTop: 1 }} />;
  if (variant === 'error') return <AlertCircle size={16} color="var(--status-err)" style={{ flexShrink: 0, marginTop: 1 }} />;
  return <Info size={16} color="var(--status-info)" style={{ flexShrink: 0, marginTop: 1 }} />;
}

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const timers = useRef<Map<string, number>>(new Map());
  const counter = useRef(0);

  const dismiss = useCallback((id: string) => {
    const timer = timers.current.get(id);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      timers.current.delete(id);
    }
    setItems((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const scheduleDismiss = useCallback(
    (id: string, durationMs: number) => {
      if (durationMs <= 0) return;
      const existing = timers.current.get(id);
      if (existing !== undefined) window.clearTimeout(existing);
      const timer = window.setTimeout(() => dismiss(id), durationMs);
      timers.current.set(id, timer);
    },
    [dismiss],
  );

  const pauseTimer = useCallback((id: string) => {
    const existing = timers.current.get(id);
    if (existing !== undefined) {
      window.clearTimeout(existing);
      timers.current.delete(id);
    }
  }, []);

  useEffect(() => {
    const liveIds = new Set(items.map((item) => item.id));
    for (const [id, timer] of timers.current.entries()) {
      if (!liveIds.has(id)) {
        window.clearTimeout(timer);
        timers.current.delete(id);
      }
    }
  }, [items]);

  useEffect(() => {
    const activeTimers = timers.current;
    return () => {
      for (const timer of activeTimers.values()) {
        window.clearTimeout(timer);
      }
      activeTimers.clear();
    };
  }, []);

  const show = useCallback(
    (variant: ToastVariant, message: string, options?: ToastOptions): string => {
      counter.current += 1;
      const id = `toast-${counter.current}-${Date.now()}`;
      const durationMs = options?.durationMs ?? DEFAULT_DURATION[variant];
      const next: ToastItem = { id, variant, message, title: options?.title, durationMs };
      setItems((prev) => {
        const sliced = prev.length >= 5 ? prev.slice(prev.length - 4) : prev;
        return [...sliced, next];
      });
      scheduleDismiss(id, durationMs);
      return id;
    },
    [scheduleDismiss],
  );

  const api = useMemo<ToastApi>(
    () => ({
      show,
      success: (message, options) => show('success', message, options),
      info: (message, options) => show('info', message, options),
      warn: (message, options) => show('warn', message, options),
      error: (message, options) => show('error', message, options),
      dismiss,
    }),
    [show, dismiss],
  );

  return (
    <ToastContext.Provider value={api}>
      {children}
      {typeof document !== 'undefined' &&
        createPortal(
          <div className="toast-viewport" aria-live="polite" aria-relevant="additions removals">
            <AnimatePresence mode="popLayout" initial={false}>
              {items.map((item) => (
                <motion.div
                  key={item.id}
                  layout
                  className={`toast-item glass-overlay toast-${item.variant}`}
                  role={item.variant === 'error' ? 'alert' : 'status'}
                  initial={{ opacity: 0, y: 12, scale: 0.96 }}
                  animate={{ opacity: 1, y: 0, scale: 1 }}
                  exit={{ opacity: 0, x: 24, scale: 0.96, transition: { duration: 0.14, ease: CURVES.exitFast } }}
                  transition={{ layout: SPRING_LAYOUT, duration: 0.2, ease: CURVES.outQuart }}
                  onMouseEnter={() => pauseTimer(item.id)}
                  onMouseLeave={() => scheduleDismiss(item.id, Math.min(item.durationMs, 2500))}
                >
                  <ToastIcon variant={item.variant} />
                  <div className="toast-content">
                    {item.title && <div style={{ fontWeight: 600, marginBottom: 2 }}>{item.title}</div>}
                    <div style={{ color: 'var(--text-primary)' }}>{item.message}</div>
                  </div>
                  <button
                    type="button"
                    className="btn btn-ghost btn-icon"
                    style={{ margin: '-4px -4px -4px 0', minWidth: 24, minHeight: 24, padding: 3 }}
                    onClick={() => dismiss(item.id)}
                    aria-label="Close notification"
                  >
                    <X size={13} />
                  </button>
                </motion.div>
              ))}
            </AnimatePresence>
          </div>,
          document.body,
        )}
    </ToastContext.Provider>
  );
}

export function useToast(): ToastApi {
  return useContext(ToastContext);
}
