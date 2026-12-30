import BezierEasing from 'bezier-easing';

export const CURVES = {
  outExpo: [0.16, 1, 0.3, 1] as const,
  outQuart: [0.22, 1, 0.36, 1] as const,
  inOutCubic: [0.65, 0, 0.35, 1] as const,
  snappy: [0.2, 0.8, 0.2, 1] as const,
  exitFast: [0.4, 0, 1, 1] as const,
} as const;

export type CurveKey = keyof typeof CURVES;

function toCssBezier(points: readonly [number, number, number, number]): string {
  return `cubic-bezier(${points[0]}, ${points[1]}, ${points[2]}, ${points[3]})`;
}

export const CSS_EASING: Record<CurveKey, string> = {
  outExpo: toCssBezier(CURVES.outExpo),
  outQuart: toCssBezier(CURVES.outQuart),
  inOutCubic: toCssBezier(CURVES.inOutCubic),
  snappy: toCssBezier(CURVES.snappy),
  exitFast: toCssBezier(CURVES.exitFast),
};

export const EASING_FN: Record<CurveKey, (t: number) => number> = {
  outExpo: BezierEasing(...CURVES.outExpo),
  outQuart: BezierEasing(...CURVES.outQuart),
  inOutCubic: BezierEasing(...CURVES.inOutCubic),
  snappy: BezierEasing(...CURVES.snappy),
  exitFast: BezierEasing(...CURVES.exitFast),
};

export function sampleEasing(curveKey: CurveKey, t: number): number {
  const clamped = Number.isFinite(t) ? Math.min(1, Math.max(0, t)) : 0;
  return EASING_FN[curveKey](clamped);
}

export const DURATIONS = {
  fast: 0.12,
  base: 0.18,
  enter: 0.2,
  drawer: 0.24,
  slow: 0.26,
  exit: 0.13,
  chart: 420,
} as const;

export const SPRING_INDICATOR = {
  type: 'spring' as const,
  stiffness: 460,
  damping: 34,
  mass: 0.8,
};

export const SPRING_SWITCH = {
  type: 'spring' as const,
  stiffness: 420,
  damping: 30,
  mass: 0.75,
};

export const SPRING_PRESS = {
  type: 'spring' as const,
  stiffness: 550,
  damping: 30,
  restSpeed: 10,
};

export const SPRING_LAYOUT = {
  type: 'spring' as const,
  stiffness: 380,
  damping: 32,
  mass: 0.85,
};

export const NUMBER_FLOW_TIMING = {
  transformTiming: { duration: 460, easing: CSS_EASING.outQuart },
  spinTiming: { duration: 500, easing: CSS_EASING.outExpo },
  opacityTiming: { duration: 220, easing: 'ease-out' },
};

export function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

export const KPI_ORDER_STORAGE_KEY = 'fly_monitor_overview_kpi_order';
export const DEFAULT_OVERVIEW_KPI_ORDER = ['accounts', 'apps', 'machines', 'billing'] as const;
export type OverviewKpiId = (typeof DEFAULT_OVERVIEW_KPI_ORDER)[number];

const VALID_KPI_IDS = new Set<string>(DEFAULT_OVERVIEW_KPI_ORDER);

export function normalizeKpiOrder(input: unknown): OverviewKpiId[] {
  const result: OverviewKpiId[] = [];
  if (Array.isArray(input)) {
    for (const raw of input) {
      if (typeof raw === 'string' && VALID_KPI_IDS.has(raw) && !result.includes(raw as OverviewKpiId)) {
        result.push(raw as OverviewKpiId);
      }
    }
  }
  for (const id of DEFAULT_OVERVIEW_KPI_ORDER) {
    if (!result.includes(id)) {
      result.push(id);
    }
  }
  return result;
}

export function isDefaultKpiOrder(order: readonly OverviewKpiId[]): boolean {
  if (order.length !== DEFAULT_OVERVIEW_KPI_ORDER.length) return false;
  return DEFAULT_OVERVIEW_KPI_ORDER.every((id, idx) => order[idx] === id);
}

export function loadOverviewKpiOrder(): OverviewKpiId[] {
  if (typeof window === 'undefined') return [...DEFAULT_OVERVIEW_KPI_ORDER];
  try {
    const raw = window.localStorage?.getItem(KPI_ORDER_STORAGE_KEY);
    if (!raw) return [...DEFAULT_OVERVIEW_KPI_ORDER];
    return normalizeKpiOrder(JSON.parse(raw));
  } catch {
    return [...DEFAULT_OVERVIEW_KPI_ORDER];
  }
}

export function saveOverviewKpiOrder(order: readonly OverviewKpiId[]): void {
  if (typeof window === 'undefined') return;
  try {
    const normalized = normalizeKpiOrder(order);
    window.localStorage?.setItem(KPI_ORDER_STORAGE_KEY, JSON.stringify(normalized));
  } catch {
    // Ignore storage errors (private mode / quota exceeded)
  }
}

export function resetOverviewKpiOrder(): OverviewKpiId[] {
  if (typeof window !== 'undefined') {
    try {
      window.localStorage?.removeItem(KPI_ORDER_STORAGE_KEY);
    } catch {
      // Ignore storage errors
    }
  }
  return [...DEFAULT_OVERVIEW_KPI_ORDER];
}
