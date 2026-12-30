import { motion, useReducedMotion } from 'motion/react';
import { CURVES } from '../../lib/motion';
import { MetricNumber } from './MetricNumber';

export type ProgressTone = 'accent' | 'ok' | 'warn' | 'err' | 'info';

const TONE_COLOR: Record<ProgressTone, string> = {
  accent: 'var(--accent)',
  ok: 'var(--status-ok)',
  warn: 'var(--status-warn)',
  err: 'var(--status-err)',
  info: 'var(--status-info)',
};

export function CircularProgressRing({
  value,
  size = 68,
  strokeWidth = 6,
  tone = 'ok',
  label,
  ariaLabel,
}: {
  value: number;
  size?: number;
  strokeWidth?: number;
  tone?: ProgressTone;
  label?: string;
  ariaLabel?: string;
}) {
  const clamped = Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : 0;
  const radius = (size - strokeWidth) / 2;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference * (1 - clamped / 100);
  const rounded = Math.round(clamped);
  const fontSize = size <= 50 ? 11 : size <= 68 ? 13 : 15;
  const reducedMotion = Boolean(useReducedMotion());

  return (
    <div className="circular-progress-wrap">
      <div
        className="circular-progress"
        style={{ width: size, height: size }}
        role="progressbar"
        aria-valuenow={rounded}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-label={ariaLabel ?? label}
      >
        <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden="true">
          <circle
            cx={size / 2}
            cy={size / 2}
            r={radius}
            fill="none"
            stroke="var(--border-subtle)"
            strokeWidth={strokeWidth}
          />
          <motion.circle
            cx={size / 2}
            cy={size / 2}
            r={radius}
            fill="none"
            stroke={TONE_COLOR[tone]}
            strokeWidth={strokeWidth}
            strokeLinecap="round"
            strokeDasharray={circumference}
            initial={reducedMotion ? false : { strokeDashoffset: circumference }}
            animate={{ strokeDashoffset: dashOffset }}
            transition={reducedMotion ? { duration: 0 } : { duration: 0.56, ease: CURVES.outExpo }}
            style={{
              transform: 'rotate(-90deg)',
              transformOrigin: '50% 50%',
            }}
          />
        </svg>
        <span className="circular-progress-value mono" style={{ fontSize }}>
          <MetricNumber value={rounded} suffix="%" />
        </span>
      </div>
      {label && <span className="circular-progress-label">{label}</span>}
    </div>
  );
}
