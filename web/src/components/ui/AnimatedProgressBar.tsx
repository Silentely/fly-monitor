import { motion, useReducedMotion } from 'motion/react';
import { CURVES } from '../../lib/motion';

export function AnimatedProgressBar({
  value,
  tone = 'accent',
  active = false,
  ariaLabel,
}: {
  value: number;
  tone?: 'accent' | 'ok' | 'warn' | 'err';
  active?: boolean;
  ariaLabel?: string;
}) {
  const clamped = Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : 0;
  const toneClass = tone === 'accent' ? '' : tone;
  const reducedMotion = Boolean(useReducedMotion());

  return (
    <div
      className="progress-bar"
      role="progressbar"
      aria-valuenow={Math.round(clamped)}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-label={ariaLabel}
    >
      <motion.div
        className={`progress-fill ${toneClass} ${active ? 'progress-fill-shimmer' : ''}`.trim()}
        initial={reducedMotion ? false : { width: '0%' }}
        animate={{ width: `${clamped}%` }}
        transition={reducedMotion ? { duration: 0 } : { duration: 0.48, ease: CURVES.outExpo }}
      />
    </div>
  );
}
