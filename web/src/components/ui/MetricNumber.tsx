import React from 'react';
import NumberFlow, { NumberFlowGroup, type Format, type Value } from '@number-flow/react';
import { NUMBER_FLOW_TIMING } from '../../lib/motion';

export { NumberFlowGroup };

export interface MetricNumberProps {
  value: Value | null | undefined;
  format?: Format;
  prefix?: string;
  suffix?: string;
  locales?: Intl.LocalesArgument;
  trend?: -1 | 0 | 1;
  className?: string;
  style?: React.CSSProperties;
}

export function MetricNumber({
  value,
  format,
  prefix,
  suffix,
  locales,
  trend,
  className,
  style,
}: MetricNumberProps) {
  if (value === null || value === undefined || typeof value !== 'number' || !Number.isFinite(value)) {
    return (
      <span className={className ? `num ${className}` : 'num'} style={style}>
        —
      </span>
    );
  }

  return (
    <NumberFlow
      value={value}
      format={format}
      prefix={prefix}
      suffix={suffix}
      locales={locales}
      trend={trend}
      respectMotionPreference={true}
      transformTiming={NUMBER_FLOW_TIMING.transformTiming}
      spinTiming={NUMBER_FLOW_TIMING.spinTiming}
      opacityTiming={NUMBER_FLOW_TIMING.opacityTiming}
      className={className ? `num ${className}` : 'num'}
      style={style}
    />
  );
}

const USD_FORMAT: Format = {
  style: 'currency',
  currency: 'USD',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
};

export function UsdNumber({
  cents,
  className,
  style,
}: {
  cents: number | null | undefined;
  className?: string;
  style?: React.CSSProperties;
}) {
  if (cents === null || cents === undefined || !Number.isFinite(cents)) {
    return (
      <span className={className ? `mono ${className}` : 'mono'} style={style}>
        —
      </span>
    );
  }

  return (
    <MetricNumber
      value={cents / 100}
      locales="en-US"
      format={USD_FORMAT}
      className={className ? `mono ${className}` : 'mono'}
      style={style}
    />
  );
}
