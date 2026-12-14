import React from 'react';

export function StatusBadge({
  tone,
  dot = true,
  pulse = false,
  mono = false,
  children,
}: {
  tone: 'ok' | 'warn' | 'err' | 'info' | 'neutral';
  dot?: boolean;
  pulse?: boolean;
  mono?: boolean;
  children: React.ReactNode;
}) {
  return (
    <span className={`badge badge-${tone} ${mono ? 'mono' : ''}`}>
      {dot && <span className={`status-dot ${pulse ? 'status-dot-pulse' : ''}`} aria-hidden="true" />}
      {children}
    </span>
  );
}
