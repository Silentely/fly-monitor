import React from 'react';
import { AnimatePresence, motion, type HTMLMotionProps } from 'motion/react';
import { Check, Loader2, Moon, Sun } from 'lucide-react';
import { CURVES, DURATIONS, SPRING_PRESS } from '../../lib/motion';

export type StatefulButtonState = 'idle' | 'loading' | 'success';

export interface StatefulButtonProps extends Omit<HTMLMotionProps<'button'>, 'children'> {
  state?: StatefulButtonState;
  loading?: boolean;
  idleIcon?: React.ReactNode;
  loadingIcon?: React.ReactNode;
  successIcon?: React.ReactNode;
  iconSize?: number;
  children?: React.ReactNode;
}

export function StatefulButton({
  state,
  loading = false,
  idleIcon,
  loadingIcon,
  successIcon,
  iconSize = 14,
  disabled,
  className = 'btn',
  type = 'button',
  children,
  ...props
}: StatefulButtonProps) {
  const resolvedState: StatefulButtonState = state ?? (loading ? 'loading' : 'idle');
  const isDisabled = disabled || resolvedState === 'loading';
  const hasIcon = Boolean(idleIcon || loadingIcon || successIcon || resolvedState !== 'idle');

  const isSolidVariant = /\b(btn-primary|btn-danger-solid)\b/.test(className);
  const activeIcon =
    resolvedState === 'loading'
      ? (loadingIcon ?? <Loader2 size={iconSize} className="icon-spin" />)
      : resolvedState === 'success'
        ? (successIcon ?? <Check size={iconSize} color={isSolidVariant ? 'currentColor' : 'var(--status-ok)'} />)
        : idleIcon;

  return (
    <motion.button
      type={type}
      className={className}
      disabled={isDisabled}
      data-state={resolvedState}
      whileTap={isDisabled ? undefined : { scale: 0.97 }}
      transition={SPRING_PRESS}
      {...props}
    >
      {hasIcon && activeIcon !== undefined && (
        <span
          className="stateful-icon-slot"
          style={{ width: iconSize, height: iconSize }}
          aria-hidden="true"
        >
          <AnimatePresence mode="popLayout" initial={false}>
            <motion.span
              key={resolvedState}
              className="stateful-icon-layer"
              initial={{ opacity: 0, scale: 0.65, filter: 'blur(2px)' }}
              animate={{ opacity: 1, scale: 1, filter: 'blur(0px)' }}
              exit={{ opacity: 0, scale: 0.65, filter: 'blur(2px)' }}
              transition={{ duration: 0.14, ease: CURVES.snappy }}
            >
              {activeIcon}
            </motion.span>
          </AnimatePresence>
        </span>
      )}
      {children}
    </motion.button>
  );
}

export function ThemeToggleIcon({ theme, size = 14 }: { theme: 'dark' | 'light'; size?: number }) {
  return (
    <span className="stateful-icon-slot" style={{ width: size, height: size }} aria-hidden="true">
      <AnimatePresence mode="popLayout" initial={false}>
        <motion.span
          key={theme}
          className="stateful-icon-layer"
          initial={{ opacity: 0, scale: 0.6, rotate: theme === 'dark' ? -40 : 40 }}
          animate={{ opacity: 1, scale: 1, rotate: 0 }}
          exit={{ opacity: 0, scale: 0.6, rotate: theme === 'dark' ? 40 : -40 }}
          transition={{ duration: DURATIONS.base, ease: CURVES.outQuart }}
        >
          {theme === 'dark' ? <Sun size={size} /> : <Moon size={size} />}
        </motion.span>
      </AnimatePresence>
    </span>
  );
}
