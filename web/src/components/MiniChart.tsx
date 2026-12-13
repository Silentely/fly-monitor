import React from 'react';

interface Point {
  t: number;
  v: number;
}

export function MiniChart({
  points,
  unit = '',
  color = 'var(--accent)',
  height = 140,
}: {
  points: Point[];
  unit?: string;
  color?: string;
  height?: number;
}) {
  if (!points || points.length < 2) {
    return <div className="empty-state">No time-series data points available for this window.</div>;
  }

  const width = 640;
  const padX = 8;
  const padY = 12;
  const vals = points.map((p) => p.v);
  const min = Math.min(...vals);
  const max = Math.max(...vals);
  const span = max - min || 1;

  const coords = points.map((p, i) => {
    const x = padX + (i / (points.length - 1)) * (width - padX * 2);
    const y = height - padY - ((p.v - min) / span) * (height - padY * 2);
    return { x, y };
  });

  const linePath = coords.map((c, i) => `${i === 0 ? 'M' : 'L'}${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(' ');
  const areaPath = `${linePath} L${coords[coords.length - 1]!.x.toFixed(1)},${height - padY} L${coords[0]!.x.toFixed(1)},${height - padY} Z`;
  const latest = points[points.length - 1]!.v;

  return (
    <div>
      <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 6, fontSize: 12, color: 'var(--text-secondary)' }}>
        <span className="mono">
          Min: {min.toFixed(2)} {unit} · Max: {max.toFixed(2)} {unit}
        </span>
        <span className="mono" style={{ color: 'var(--text-primary)', fontWeight: 600 }}>
          Latest: {latest.toFixed(2)} {unit}
        </span>
      </div>
      <svg viewBox={`0 0 ${width} ${height}`} style={{ width: '100%', height, display: 'block' }}>
        <path d={areaPath} fill={color} fillOpacity="0.14" />
        <path d={linePath} fill="none" stroke={color} strokeWidth="2" vectorEffect="non-scaling-stroke" />
      </svg>
    </div>
  );
}
