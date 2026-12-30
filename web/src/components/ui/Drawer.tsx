import React, { useEffect, useId, useRef } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion } from 'motion/react';
import { X } from 'lucide-react';
import { CURVES, DURATIONS } from '../../lib/motion';
import { acquireBodyScrollLock, focusInitialElement, trapFocusOnTab } from './overlayUtils';

export interface DrawerProps {
  open: boolean;
  onClose: () => void;
  title: React.ReactNode;
  subtitle?: React.ReactNode;
  headerActions?: React.ReactNode;
  footer?: React.ReactNode;
  busy?: boolean;
  closeLabel?: string;
  children: React.ReactNode;
}

export function Drawer({
  open,
  onClose,
  title,
  subtitle,
  headerActions,
  footer,
  busy = false,
  closeLabel = 'Close',
  children,
}: DrawerProps) {
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement | null>(null);
  const unlockRef = useRef<(() => void) | null>(null);
  const prevActiveRef = useRef<HTMLElement | null>(null);
  const exitingRef = useRef(false);
  const latestRef = useRef({ busy, onClose });
  latestRef.current = { busy, onClose };

  const finalizeExit = () => {
    const unlock = unlockRef.current;
    unlockRef.current = null;
    if (unlock) unlock();
    const prev = prevActiveRef.current;
    prevActiveRef.current = null;
    exitingRef.current = false;
    if (
      prev &&
      typeof prev.focus === 'function' &&
      (document.activeElement === document.body ||
        document.activeElement === null ||
        panelRef.current?.contains(document.activeElement))
    ) {
      prev.focus();
    }
  };

  useEffect(() => {
    return () => {
      const unlock = unlockRef.current;
      unlockRef.current = null;
      if (unlock) unlock();
      prevActiveRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    exitingRef.current = false;
    if (!unlockRef.current) {
      prevActiveRef.current = document.activeElement as HTMLElement | null;
      unlockRef.current = acquireBodyScrollLock();
    }
    const panel = panelRef.current;
    if (panel) {
      (panel as HTMLElement & { inert: boolean }).inert = false;
      panel.setAttribute('aria-modal', 'true');
      panel.setAttribute('data-state', 'open');
    }
    const raf = window.requestAnimationFrame(() => {
      focusInitialElement(panelRef.current);
    });

    const onKeyDown = (e: KeyboardEvent) => {
      const dialogs = document.querySelectorAll('[role="dialog"][aria-modal="true"]');
      const lastDialog = dialogs[dialogs.length - 1];
      if (lastDialog && lastDialog !== panelRef.current) return;

      if (e.key === 'Escape') {
        if (document.querySelector('[role="menu"][data-state="open"]')) return;
        e.stopPropagation();
        const { busy: curBusy, onClose: curClose } = latestRef.current;
        if (!curBusy) curClose();
        return;
      }
      trapFocusOnTab(e, panelRef.current);
    };

    document.addEventListener('keydown', onKeyDown);
    return () => {
      window.cancelAnimationFrame(raf);
      document.removeEventListener('keydown', onKeyDown);
      exitingRef.current = true;
      const curPanel = panelRef.current;
      if (curPanel) {
        (curPanel as HTMLElement & { inert: boolean }).inert = true;
        curPanel.removeAttribute('aria-modal');
        curPanel.setAttribute('data-state', 'closing');
      }
    };
  }, [open]);

  if (typeof document === 'undefined') return null;

  return createPortal(
    <AnimatePresence
      onExitComplete={() => {
        if (!open && exitingRef.current) finalizeExit();
      }}
    >
      {open && (
        <motion.div
          key="drawer-backdrop"
          className="drawer-backdrop"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0, pointerEvents: 'none' }}
          transition={{ duration: DURATIONS.base, ease: CURVES.outQuart }}
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !busy) onClose();
          }}
        >
          <motion.div
            key="drawer-panel"
            ref={panelRef}
            className="drawer-panel"
            role="dialog"
            aria-modal="true"
            data-state="open"
            aria-labelledby={titleId}
            tabIndex={-1}
            initial={{ x: '100%' }}
            animate={{ x: 0 }}
            exit={{ x: '100%', transition: { duration: 0.16, ease: CURVES.exitFast } }}
            transition={{ duration: DURATIONS.drawer, ease: CURVES.outExpo }}
          >
            <div className="drawer-header">
              <div style={{ minWidth: 0, flex: '1 1 200px' }}>
                <h2 id={titleId} className="drawer-title">{title}</h2>
                {subtitle && <div className="drawer-subtitle mono">{subtitle}</div>}
              </div>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                {headerActions}
                <button
                  type="button"
                  className="btn btn-ghost btn-icon"
                  onClick={() => !busy && onClose()}
                  disabled={busy}
                  aria-label={closeLabel}
                  title={closeLabel}
                >
                  <X size={16} />
                </button>
              </div>
            </div>

            <div className="drawer-body">{children}</div>

            {footer && <div className="drawer-footer">{footer}</div>}
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>,
    document.body,
  );
}
