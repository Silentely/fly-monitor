import React, { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { t, type Locale } from '../lib/i18n';
import { DURATIONS, EASING_FN, prefersReducedMotion } from '../lib/motion';

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

export interface ChartPoint {
  t: number;
  v: number;
}

function formatChartTimestamp(ts: number): string {
  const ms = ts > 1e12 ? ts : ts * 1000;
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '—';
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${m}/${day} ${hh}:${mm}`;
}

export function MiniChart({
  points,
  unit = '',
  color = 'var(--accent)',
  height = 180,
  locale = 'zh',
}: {
  points: ChartPoint[];
  unit?: string;
  color?: string;
  height?: number;
  locale?: Locale;
}) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const clipId = useId();
  const clipRectRef = useRef<SVGRectElement | null>(null);
  const hasPoints = Boolean(points && points.length >= 2);

  const width = 680;
  const padLeft = 10;
  const padRight = 10;
  const padTop = 14;
  const padBottom = 22;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;
  const fullClipWidth = plotW + 6;

  const seriesSignature = useMemo(() => {
    if (!points || points.length === 0) return '';
    const first = points[0]!;
    const last = points[points.length - 1]!;
    return `${points.length}:${first.t}:${first.v}:${last.t}:${last.v}`;
  }, [points]);

  useIsomorphicLayoutEffect(() => {
    const rect = clipRectRef.current;
    if (!hasPoints || !rect) return;
    if (prefersReducedMotion()) {
      rect.setAttribute('width', String(fullClipWidth));
      return;
    }
    let rafId = 0;
    const start = performance.now();
    rect.setAttribute('width', '0');
    const tick = (now: number) => {
      const elapsed = now - start;
      const raw = Math.min(1, Math.max(0, elapsed / DURATIONS.chart));
      const eased = EASING_FN.outExpo(raw);
      rect.setAttribute('width', String(Math.max(0, plotW * eased + 6)));
      if (raw < 1) {
        rafId = window.requestAnimationFrame(tick);
      }
    };
    rafId = window.requestAnimationFrame(tick);
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
    };
  }, [hasPoints, seriesSignature, plotW, fullClipWidth]);

  if (!hasPoints) {
    return <div className="empty-state">{t(locale, 'chartEmpty')}</div>;
  }

  const vals = points.map((p) => p.v);
  const min = Math.min(...vals);
  const max = Math.max(...vals);
  const span = max - min || 1;

  const coords = points.map((p, i) => {
    const x = padLeft + (i / (points.length - 1)) * plotW;
    const y = padTop + plotH - ((p.v - min) / span) * plotH;
    return { x, y, p };
  });

  const linePath = coords.map((c, i) => `${i === 0 ? 'M' : 'L'}${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(' ');
  const baseY = padTop + plotH;
  const areaPath = `${linePath} L${coords[coords.length - 1]!.x.toFixed(1)},${baseY} L${coords[0]!.x.toFixed(1)},${baseY} Z`;
  const latest = points[points.length - 1]!.v;
  const activeCoord = hoverIdx !== null ? coords[hoverIdx] : null;

  const handlePointerMove = (e: React.MouseEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return;
    const relX = ((e.clientX - rect.left) / rect.width) * width;
    const ratio = Math.max(0, Math.min(1, (relX - padLeft) / plotW));
    const idx = Math.round(ratio * (points.length - 1));
    setHoverIdx(idx);
  };

  const midVal = (min + max) / 2;
  const startLabel = formatChartTimestamp(points[0]!.t);
  const midLabel = formatChartTimestamp(points[Math.floor(points.length / 2)]!.t);
  const endLabel = formatChartTimestamp(points[points.length - 1]!.t);

  return (
    <div>
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: 8,
          marginBottom: 8,
          fontSize: 12,
          color: 'var(--text-secondary)',
        }}
      >
        <span className="mono">
          {t(locale, 'chartMinMax', { min: min.toFixed(2), max: max.toFixed(2), unit }).trim()}
        </span>
        <span className="mono" style={{ color: activeCoord ? 'var(--accent)' : 'var(--text-primary)', fontWeight: 600 }}>
          {activeCoord
            ? t(locale, 'chartHoverReadout', {
                time: formatChartTimestamp(activeCoord.p.t),
                value: activeCoord.p.v.toFixed(2),
                unit,
              }).trim()
            : t(locale, 'chartLatest', { latest: latest.toFixed(2), unit }).trim()}
        </span>
      </div>

      <svg
        viewBox={`0 0 ${width} ${height}`}
        style={{ width: '100%', height, display: 'block', cursor: 'crosshair' }}
        onMouseMove={handlePointerMove}
        onMouseLeave={() => setHoverIdx(null)}
      >
        <defs>
          <clipPath id={clipId}>
            <rect
              ref={clipRectRef}
              x={padLeft - 2}
              y={0}
              width={prefersReducedMotion() ? fullClipWidth : 0}
              height={height}
            />
          </clipPath>
        </defs>

        {/* Reference horizontal gridlines */}
        {[padTop, padTop + plotH / 2, baseY].map((y, idx) => (
          <line
            key={idx}
            x1={padLeft}
            y1={y}
            x2={width - padRight}
            y2={y}
            stroke="var(--border-subtle)"
            strokeDasharray="3 4"
            strokeWidth="1"
          />
        ))}

        {/* Mid Y label */}
        <text
          x={padLeft + 2}
          y={padTop + plotH / 2 - 4}
          fill="var(--text-muted)"
          fontSize="10"
          fontFamily="JetBrains Mono, monospace"
        >
          {midVal.toFixed(1)}
        </text>

        <g clipPath={`url(#${clipId})`}>
          <path d={areaPath} fill={color} fillOpacity="0.14" />
          <path d={linePath} fill="none" stroke={color} strokeWidth="2" vectorEffect="non-scaling-stroke" />
        </g>

        {/* X axis timestamp hints */}
        <text x={padLeft} y={height - 4} fill="var(--text-muted)" fontSize="10" fontFamily="JetBrains Mono, monospace">
          {startLabel}
        </text>
        <text
          x={width / 2}
          y={height - 4}
          textAnchor="middle"
          fill="var(--text-muted)"
          fontSize="10"
          fontFamily="JetBrains Mono, monospace"
        >
          {midLabel}
        </text>
        <text
          x={width - padRight}
          y={height - 4}
          textAnchor="end"
          fill="var(--text-muted)"
          fontSize="10"
          fontFamily="JetBrains Mono, monospace"
        >
          {endLabel}
        </text>

        {/* Crosshair and active point */}
        {activeCoord && (
          <>
            <line
              x1={activeCoord.x}
              y1={padTop}
              x2={activeCoord.x}
              y2={baseY}
              stroke="var(--border-strong)"
              strokeDasharray="3 3"
              strokeWidth="1"
            />
            <circle
              cx={activeCoord.x}
              cy={activeCoord.y}
              r="4.5"
              fill="var(--bg-surface)"
              stroke={color}
              strokeWidth="2.5"
              style={{ transition: 'cx 70ms var(--ease-snappy), cy 70ms var(--ease-snappy)' }}
            />
          </>
        )}
      </svg>
    </div>
  );
}
