import React, { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion } from 'motion/react';
import { X } from 'lucide-react';
import { CURVES, DURATIONS } from '../../lib/motion';
import { acquireBodyScrollLock, focusInitialElement, trapFocusOnTab } from './overlayUtils';

export interface ModalProps {
  open: boolean;
  onClose: () => void;
  title: React.ReactNode;
  description?: React.ReactNode;
  size?: 'sm' | 'md' | 'lg';
  busy?: boolean;
  dirty?: boolean;
  dirtyHint?: string;
  discardLabel?: string;
  keepEditingLabel?: string;
  closeLabel?: string;
  initialFocusRef?: React.RefObject<HTMLElement | null>;
  footer?: React.ReactNode;
  children: React.ReactNode;
}

export function Modal({
  open,
  onClose,
  title,
  description,
  size = 'md',
  busy = false,
  dirty = false,
  dirtyHint = 'You have unsaved changes. Discard them and close?',
  discardLabel = 'Discard',
  keepEditingLabel = 'Keep Editing',
  closeLabel = 'Close',
  initialFocusRef,
  footer,
  children,
}: ModalProps) {
  const titleId = useId();
  const descId = useId();
  const panelRef = useRef<HTMLDivElement | null>(null);
  const unlockRef = useRef<(() => void) | null>(null);
  const prevActiveRef = useRef<HTMLElement | null>(null);
  const exitingRef = useRef(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);

  const latestRef = useRef({ busy, dirty, confirmDiscard, onClose, initialFocusRef });
  latestRef.current = { busy, dirty, confirmDiscard, onClose, initialFocusRef };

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

  const attemptClose = () => {
    const { busy: curBusy, dirty: curDirty, confirmDiscard: curConfirm, onClose: curClose } = latestRef.current;
    if (curBusy) return;
    if (curDirty && !curConfirm) {
      setConfirmDiscard(true);
      return;
    }
    setConfirmDiscard(false);
    curClose();
  };

  useEffect(() => {
    if (!open) {
      setConfirmDiscard(false);
      return;
    }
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
      focusInitialElement(panelRef.current, latestRef.current.initialFocusRef);
    });

    const onKeyDown = (e: KeyboardEvent) => {
      const dialogs = document.querySelectorAll('[role="dialog"][aria-modal="true"]');
      const lastDialog = dialogs[dialogs.length - 1];
      if (lastDialog && lastDialog !== panelRef.current) return;

      if (e.key === 'Escape') {
        if (document.querySelector('[role="menu"][data-state="open"]')) return;
        e.stopPropagation();
        const { busy: curBusy, dirty: curDirty, confirmDiscard: curConfirm, onClose: curClose } = latestRef.current;
        if (curBusy) return;
        if (curDirty && !curConfirm) {
          setConfirmDiscard(true);
          return;
        }
        setConfirmDiscard(false);
        curClose();
        return;
      }
      trapFocusOnTab(e, panelRef.current);
    };

    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.cancelAnimationFrame(raf);
      document.removeEventListener('keydown', onKeyDown, true);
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
          key="modal-backdrop"
          className="modal-backdrop"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0, pointerEvents: 'none' }}
          transition={{ duration: DURATIONS.base, ease: CURVES.outQuart }}
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) attemptClose();
          }}
        >
          <motion.div
            key="modal-panel"
            ref={panelRef}
            className={`modal-panel modal-${size}`}
            role="dialog"
            aria-modal="true"
            data-state="open"
            aria-labelledby={titleId}
            aria-describedby={description ? descId : undefined}
            tabIndex={-1}
            initial={{ opacity: 0, scale: 0.97, y: 8 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.98, y: 4, transition: { duration: DURATIONS.exit, ease: CURVES.exitFast } }}
            transition={{ duration: DURATIONS.enter, ease: CURVES.outExpo }}
          >
            <div className="modal-header">
              <div style={{ minWidth: 0 }}>
                <h2 id={titleId} className="modal-title">{title}</h2>
                {description && <p id={descId} className="modal-desc">{description}</p>}
              </div>
              <button
                type="button"
                className="btn btn-ghost btn-icon"
                onClick={attemptClose}
                disabled={busy}
                aria-label={closeLabel}
                title={closeLabel}
              >
                <X size={16} />
              </button>
            </div>

            <AnimatePresence initial={false}>
              {confirmDiscard && (
                <motion.div
                  key="discard-banner"
                  style={{ overflow: 'hidden' }}
                  initial={{ opacity: 0, height: 0 }}
                  animate={{ opacity: 1, height: 'auto' }}
                  exit={{ opacity: 0, height: 0 }}
                  transition={{ duration: DURATIONS.base, ease: CURVES.outQuart }}
                >
                  <div style={{ padding: '12px 20px 0' }}>
                    <div className="alert-banner alert-warn" style={{ margin: 0 }}>
                      <span>{dirtyHint}</span>
                      <div style={{ display: 'flex', gap: 6 }}>
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => setConfirmDiscard(false)}
                        >
                          {keepEditingLabel}
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm btn-danger"
                          onClick={() => {
                            setConfirmDiscard(false);
                            onClose();
                          }}
                        >
                          {discardLabel}
                        </button>
                      </div>
                    </div>
                  </div>
                </motion.div>
              )}
            </AnimatePresence>

            <div className="modal-body">{children}</div>

            {footer && <div className="modal-footer">{footer}</div>}
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>,
    document.body,
  );
}
