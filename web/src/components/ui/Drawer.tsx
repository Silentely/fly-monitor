import React, { useEffect, useId, useRef } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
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

  useEffect(() => {
    if (!open) return;
    const prevActive = document.activeElement as HTMLElement | null;
    const unlock = acquireBodyScrollLock();
    const raf = window.requestAnimationFrame(() => {
      focusInitialElement(panelRef.current);
    });

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        // Ignore Esc if an open menu or higher-z dialog is currently active on top of the drawer
        if (document.querySelector('[role="menu"]')) return;
        const dialogs = document.querySelectorAll('[role="dialog"][aria-modal="true"]');
        const lastDialog = dialogs[dialogs.length - 1];
        if (lastDialog && lastDialog !== panelRef.current) return;
        e.stopPropagation();
        if (!busy) onClose();
        return;
      }
      const dialogs = document.querySelectorAll('[role="dialog"][aria-modal="true"]');
      const lastDialog = dialogs[dialogs.length - 1];
      if (!lastDialog || lastDialog === panelRef.current) {
        trapFocusOnTab(e, panelRef.current);
      }
    };

    document.addEventListener('keydown', onKeyDown);
    return () => {
      window.cancelAnimationFrame(raf);
      document.removeEventListener('keydown', onKeyDown);
      unlock();
      if (prevActive && typeof prevActive.focus === 'function') {
        prevActive.focus();
      }
    };
  }, [open, busy, onClose]);

  if (!open || typeof document === 'undefined') return null;

  return createPortal(
    <div
      className="drawer-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
    >
      <div
        ref={panelRef}
        className="drawer-panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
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
      </div>
    </div>,
    document.body,
  );
}
