import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CSS_EASING,
  CURVES,
  DEFAULT_OVERVIEW_KPI_ORDER,
  DURATIONS,
  EASING_FN,
  KPI_ORDER_STORAGE_KEY,
  NUMBER_FLOW_TIMING,
  SPRING_INDICATOR,
  SPRING_LAYOUT,
  SPRING_PRESS,
  SPRING_SWITCH,
  isDefaultKpiOrder,
  loadOverviewKpiOrder,
  normalizeKpiOrder,
  prefersReducedMotion,
  resetOverviewKpiOrder,
  sampleEasing,
  saveOverviewKpiOrder,
} from '../web/src/lib/motion.js';

function createMemoryStorage(initial: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(initial));
  return {
    getItem: vi.fn((key: string) => store.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => {
      store.set(key, value);
    }),
    removeItem: vi.fn((key: string) => {
      store.delete(key);
    }),
  };
}

describe('Web motion easing curves', () => {
  it('keeps endpoints exact and monotonic across all curves', () => {
    const keys = Object.keys(CURVES) as Array<keyof typeof CURVES>;
    for (const key of keys) {
      const fn = EASING_FN[key];
      expect(fn(0)).toBeCloseTo(0, 6);
      expect(fn(1)).toBeCloseTo(1, 6);
      expect(CSS_EASING[key]).toMatch(/^cubic-bezier\([\d.,\s-]+\)$/);

      let prev = 0;
      for (let i = 1; i <= 20; i += 1) {
        const t = i / 20;
        const val = sampleEasing(key, t);
        expect(val, `${key} at t=${t} should stay monotonic`).toBeGreaterThanOrEqual(prev - 1e-6);
        prev = val;
      }
    }
  });

  it('matches intended deceleration/acceleration pacing profiles', () => {
    expect(sampleEasing('outExpo', 0.25)).toBeGreaterThan(0.5);
    expect(sampleEasing('outQuart', 0.25)).toBeGreaterThan(0.45);
    expect(sampleEasing('exitFast', 0.25)).toBeLessThan(0.2);
    expect(sampleEasing('inOutCubic', 0.5)).toBeCloseTo(0.5, 2);
  });

  it('clamps out-of-range and non-finite inputs safely', () => {
    expect(sampleEasing('outExpo', -1)).toBe(0);
    expect(sampleEasing('outExpo', 2)).toBe(1);
    expect(sampleEasing('outExpo', Number.NaN)).toBe(0);
  });
});

describe('Overview KPI order persistence', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('normalizes duplicates, invalid ids, and missing entries', () => {
    expect(normalizeKpiOrder(['billing', 'invalid', 'billing', 'apps'])).toEqual([
      'billing',
      'apps',
      'accounts',
      'machines',
    ]);
    expect(normalizeKpiOrder(null)).toEqual([...DEFAULT_OVERVIEW_KPI_ORDER]);
    expect(isDefaultKpiOrder(DEFAULT_OVERVIEW_KPI_ORDER)).toBe(true);
    expect(isDefaultKpiOrder(['apps', 'accounts', 'machines', 'billing'])).toBe(false);
  });

  it('loads, saves, and resets order via localStorage safely', () => {
    const localStorage = createMemoryStorage();
    vi.stubGlobal('window', { localStorage });

    expect(loadOverviewKpiOrder()).toEqual([...DEFAULT_OVERVIEW_KPI_ORDER]);

    saveOverviewKpiOrder(['machines', 'billing', 'accounts', 'apps']);
    expect(localStorage.setItem).toHaveBeenCalledWith(
      KPI_ORDER_STORAGE_KEY,
      JSON.stringify(['machines', 'billing', 'accounts', 'apps']),
    );
    expect(loadOverviewKpiOrder()).toEqual(['machines', 'billing', 'accounts', 'apps']);

    expect(resetOverviewKpiOrder()).toEqual([...DEFAULT_OVERVIEW_KPI_ORDER]);
    expect(localStorage.removeItem).toHaveBeenCalledWith(KPI_ORDER_STORAGE_KEY);
    expect(loadOverviewKpiOrder()).toEqual([...DEFAULT_OVERVIEW_KPI_ORDER]);
  });

  it('falls back cleanly when localStorage is unavailable or throws', () => {
    expect(loadOverviewKpiOrder()).toEqual([...DEFAULT_OVERVIEW_KPI_ORDER]);
    expect(() => saveOverviewKpiOrder(['billing', 'apps', 'accounts', 'machines'])).not.toThrow();

    vi.stubGlobal('window', {
      localStorage: {
        getItem: () => {
          throw new Error('blocked');
        },
        setItem: () => {
          throw new Error('blocked');
        },
        removeItem: () => {
          throw new Error('blocked');
        },
      },
    });
    expect(loadOverviewKpiOrder()).toEqual([...DEFAULT_OVERVIEW_KPI_ORDER]);
    expect(() => saveOverviewKpiOrder(['billing', 'apps', 'accounts', 'machines'])).not.toThrow();
    expect(resetOverviewKpiOrder()).toEqual([...DEFAULT_OVERVIEW_KPI_ORDER]);
  });

  it('handles corrupted, non-array, and empty JSON values safely', () => {
    for (const raw of ['{bad', '{"a":1}', '[]', '123', 'null']) {
      vi.stubGlobal('window', {
        localStorage: createMemoryStorage({ [KPI_ORDER_STORAGE_KEY]: raw }),
      });
      expect(loadOverviewKpiOrder(), `raw=${raw}`).toEqual([...DEFAULT_OVERVIEW_KPI_ORDER]);
    }
  });
});

describe('Motion single source of truth & environment guards', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('keeps CSS easing tokens in theme.css aligned with CSS_EASING constants', () => {
    const css = readFileSync(resolve(process.cwd(), 'web/src/styles/theme.css'), 'utf8');
    const tokenMap: Record<keyof typeof CURVES, string> = {
      outExpo: '--ease-out-expo',
      outQuart: '--ease-out-quart',
      inOutCubic: '--ease-in-out-cubic',
      snappy: '--ease-snappy',
      exitFast: '--ease-exit-fast',
    };

    for (const [key, token] of Object.entries(tokenMap) as Array<[keyof typeof CURVES, string]>) {
      const re = new RegExp(`${token}:\\s*([^;]+);`, 'g');
      const matches = [...css.matchAll(re)].map((m) => m[1]?.trim());
      expect(matches.length, `${token} should be defined in dark and light themes`).toBeGreaterThanOrEqual(2);
      for (const value of matches) {
        expect(value, `${token} mismatch`).toBe(CSS_EASING[key]);
      }
    }
  });

  it('keeps CSS duration tokens in theme.css aligned with DURATIONS and secondary text contrast >= 4.5:1', () => {
    const css = readFileSync(resolve(process.cwd(), 'web/src/styles/theme.css'), 'utf8');
    const durMap: Record<'fast' | 'base' | 'slow', string> = {
      fast: '--dur-fast',
      base: '--dur-base',
      slow: '--dur-slow',
    };
    for (const [key, token] of Object.entries(durMap) as Array<['fast' | 'base' | 'slow', string]>) {
      const re = new RegExp(`${token}:\\s*(\\d+)ms;`, 'g');
      const matches = [...css.matchAll(re)].map((m) => Number(m[1]));
      expect(matches.length, `${token} should be defined in dark and light themes`).toBeGreaterThanOrEqual(2);
      for (const ms of matches) {
        expect(ms).toBe(Math.round(DURATIONS[key] * 1000));
      }
    }

    const luminance = (hex: string): number => {
      const raw = hex.replace('#', '');
      const full = raw.length === 3 ? raw.split('').map((c) => c + c).join('') : raw;
      const toLinear = (v: number) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
      };
      const r = toLinear(parseInt(full.slice(0, 2), 16));
      const g = toLinear(parseInt(full.slice(2, 4), 16));
      const b = toLinear(parseInt(full.slice(4, 6), 16));
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const contrast = (fg: string, bg: string): number => {
      const l1 = Math.max(luminance(fg), luminance(bg));
      const l2 = Math.min(luminance(fg), luminance(bg));
      return (l1 + 0.05) / (l2 + 0.05);
    };

    const themes = css.split("[data-theme='light']");
    const darkBlock = themes[0] ?? '';
    const lightBlock = themes[1] ?? '';
    const pick = (block: string, token: string) => block.match(new RegExp(`${token}:\\s*(#[0-9a-fA-F]{3,6})`))?.[1] ?? '';

    expect(contrast(pick(darkBlock, '--text-secondary'), pick(darkBlock, '--bg-surface'))).toBeGreaterThanOrEqual(4.5);
    expect(contrast(pick(lightBlock, '--text-secondary'), pick(lightBlock, '--bg-surface'))).toBeGreaterThanOrEqual(4.5);
  });

  it('defines positive finite durations, spring physics, and NumberFlow timing', () => {
    for (const [name, val] of Object.entries(DURATIONS)) {
      expect(Number.isFinite(val) && val > 0, `DURATIONS.${name}`).toBe(true);
    }
    for (const [name, spring] of Object.entries({
      SPRING_INDICATOR,
      SPRING_SWITCH,
      SPRING_PRESS,
      SPRING_LAYOUT,
    })) {
      expect(spring.type).toBe('spring');
      expect(spring.stiffness, `${name}.stiffness`).toBeGreaterThan(0);
      expect(spring.damping, `${name}.damping`).toBeGreaterThan(0);
    }
    expect(NUMBER_FLOW_TIMING.transformTiming.duration).toBeGreaterThan(0);
    expect(NUMBER_FLOW_TIMING.spinTiming.duration).toBeGreaterThan(0);
    expect(NUMBER_FLOW_TIMING.opacityTiming.duration).toBeGreaterThan(0);
  });

  it('detects prefers-reduced-motion safely across SSR, matchMedia, and errors', () => {
    expect(prefersReducedMotion()).toBe(false);

    vi.stubGlobal('window', {
      matchMedia: vi.fn((query: string) => ({ matches: query === '(prefers-reduced-motion: reduce)' })),
    });
    expect(prefersReducedMotion()).toBe(true);

    vi.stubGlobal('window', {
      matchMedia: vi.fn(() => ({ matches: false })),
    });
    expect(prefersReducedMotion()).toBe(false);

    vi.stubGlobal('window', {
      matchMedia: () => {
        throw new Error('unsupported');
      },
    });
    expect(prefersReducedMotion()).toBe(false);
  });
});
