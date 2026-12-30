import React, { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion } from 'motion/react';
import { CURVES } from '../../lib/motion';

export interface DropdownMenuItem {
  key: string;
  label: string;
  icon?: React.ReactNode;
  danger?: boolean;
  disabled?: boolean;
  dividerBefore?: boolean;
  onClick: () => void;
}

export function DropdownMenu({
  items,
  trigger,
  ariaLabel,
  disabled = false,
}: {
  items: DropdownMenuItem[];
  trigger: React.ReactNode;
  ariaLabel: string;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [instantClose, setInstantClose] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number; openUp: boolean }>({
    top: 0,
    left: 0,
    openUp: false,
  });
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const menuId = useId();

  const updatePosition = () => {
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const menuWidth = 192;
    const estimatedHeight = items.length * 34 + 16;
    const openUp = rect.bottom + estimatedHeight > window.innerHeight - 12 && rect.top > estimatedHeight;
    const top = openUp ? Math.max(8, rect.top - estimatedHeight - 4) : rect.bottom + 4;
    const left = Math.max(8, Math.min(window.innerWidth - menuWidth - 8, rect.right - menuWidth));
    setPos({ top, left, openUp });
  };

  useEffect(() => {
    if (!open) return;
    updatePosition();
    const menu = menuRef.current;
    if (menu) {
      (menu as HTMLElement & { inert: boolean }).inert = false;
      menu.setAttribute('data-state', 'open');
    }
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setInstantClose(false);
      setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        setInstantClose(false);
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    const onScrollOrResize = () => {
      setInstantClose(false);
      setOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    window.addEventListener('scroll', onScrollOrResize, true);
    window.addEventListener('resize', onScrollOrResize);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('scroll', onScrollOrResize, true);
      window.removeEventListener('resize', onScrollOrResize);
      const curMenu = menuRef.current;
      if (curMenu) {
        (curMenu as HTMLElement & { inert: boolean }).inert = true;
        curMenu.setAttribute('data-state', 'closing');
      }
    };
  }, [open, items.length]);

  return (
    <span className="dropdown-wrap">
      <button
        ref={triggerRef}
        type="button"
        className="btn btn-sm"
        disabled={disabled}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={ariaLabel}
        title={ariaLabel}
        onClick={() => {
          setInstantClose(false);
          setOpen((v) => !v);
        }}
      >
        {trigger}
      </button>
      {typeof document !== 'undefined' &&
        !instantClose &&
        createPortal(
          <AnimatePresence>
            {open && (
              <motion.div
                key="dropdown-menu"
                id={menuId}
                ref={menuRef}
                className="dropdown-menu"
                role="menu"
                data-state="open"
                style={{
                  top: pos.top,
                  left: pos.left,
                  transformOrigin: pos.openUp ? 'bottom right' : 'top right',
                }}
                initial={{ opacity: 0, scale: 0.95, y: pos.openUp ? 4 : -4 }}
                animate={{ opacity: 1, scale: 1, y: 0 }}
                exit={{
                  opacity: 0,
                  scale: 0.96,
                  y: pos.openUp ? 3 : -3,
                  pointerEvents: 'none',
                  transition: { duration: 0.1, ease: CURVES.exitFast },
                }}
                transition={{ duration: 0.14, ease: CURVES.outQuart }}
              >
                {items.map((item) => (
                  <React.Fragment key={item.key}>
                    {item.dividerBefore && <div className="dropdown-divider" role="separator" />}
                    <button
                      type="button"
                      role="menuitem"
                      className={`dropdown-item ${item.danger ? 'dropdown-item-danger' : ''}`}
                      disabled={item.disabled}
                      onClick={() => {
                        setInstantClose(true);
                        setOpen(false);
                        item.onClick();
                      }}
                    >
                      {item.icon}
                      <span>{item.label}</span>
                    </button>
                  </React.Fragment>
                ))}
              </motion.div>
            )}
          </AnimatePresence>,
          document.body,
        )}
    </span>
  );
}
