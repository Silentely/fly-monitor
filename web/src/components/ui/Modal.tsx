import React, { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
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
  const [confirmDiscard, setConfirmDiscard] = useState(false);

  const latestRef = useRef({ busy, dirty, confirmDiscard, onClose, initialFocusRef });
  latestRef.current = { busy, dirty, confirmDiscard, onClose, initialFocusRef };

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
    const prevActive = document.activeElement as HTMLElement | null;
    const unlock = acquireBodyScrollLock();
    const raf = window.requestAnimationFrame(() => {
      focusInitialElement(panelRef.current, latestRef.current.initialFocusRef);
    });

    const onKeyDown = (e: KeyboardEvent) => {
      const dialogs = document.querySelectorAll('[role="dialog"][aria-modal="true"]');
      const lastDialog = dialogs[dialogs.length - 1];
      if (lastDialog && lastDialog !== panelRef.current) return;

      if (e.key === 'Escape') {
        if (document.querySelector('[role="menu"]')) return;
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
      unlock();
      if (prevActive && typeof prevActive.focus === 'function') {
        prevActive.focus();
      }
    };
  }, [open]);

  if (!open || typeof document === 'undefined') return null;

  return createPortal(
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) attemptClose();
      }}
    >
      <div
        ref={panelRef}
        className={`modal-panel modal-${size}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={description ? descId : undefined}
        tabIndex={-1}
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

        {confirmDiscard && (
          <div className="alert-banner alert-warn" style={{ margin: '12px 20px 0' }}>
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
        )}

        <div className="modal-body">{children}</div>

        {footer && <div className="modal-footer">{footer}</div>}
      </div>
    </div>,
    document.body,
  );
}
