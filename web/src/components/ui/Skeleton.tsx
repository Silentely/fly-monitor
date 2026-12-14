import React from 'react';

export function Skeleton({
  width = '100%',
  height = 14,
  style,
}: {
  width?: string | number;
  height?: string | number;
  style?: React.CSSProperties;
}) {
  return <span className="skeleton" style={{ width, height, ...style }} aria-hidden="true" />;
}

export function TableSkeletonRows({ cols, rows = 4 }: { cols: number; rows?: number }) {
  return (
    <>
      {Array.from({ length: rows }).map((_, rowIdx) => (
        <tr key={rowIdx}>
          {Array.from({ length: cols }).map((__, colIdx) => (
            <td key={colIdx}>
              <Skeleton width={colIdx === 0 ? '70%' : colIdx === cols - 1 ? 64 : '55%'} height={14} />
            </td>
          ))}
        </tr>
      ))}
    </>
  );
}

export function KpiSkeleton({ count = 4 }: { count?: number }) {
  return (
    <div className="kpi-grid">
      {Array.from({ length: count }).map((_, idx) => (
        <div key={idx} className="card">
          <Skeleton width="45%" height={12} style={{ marginBottom: 10 }} />
          <Skeleton width="55%" height={26} style={{ marginBottom: 10 }} />
          <Skeleton width="75%" height={12} />
        </div>
      ))}
    </div>
  );
}

export function DrawerSkeleton() {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }} aria-busy="true">
      <div style={{ display: 'flex', gap: 8 }}>
        <Skeleton width={96} height={30} />
        <Skeleton width={96} height={30} />
        <Skeleton width={96} height={30} />
      </div>
      <div className="table-wrap" style={{ padding: 14, display: 'flex', flexDirection: 'column', gap: 12 }}>
        <Skeleton width="100%" height={16} />
        <Skeleton width="92%" height={16} />
        <Skeleton width="85%" height={16} />
      </div>
    </div>
  );
}
