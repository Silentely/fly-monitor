import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  THEME_STORAGE_KEY,
  applyTheme,
  getInitialTheme,
  persistTheme,
} from '../web/src/lib/theme.js';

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
    clear: vi.fn(() => {
      store.clear();
    }),
  };
}

function mockBrowserEnv(options: {
  storage?: ReturnType<typeof createMemoryStorage> | { getItem: () => never; setItem: () => never };
  prefersLight?: boolean;
}) {
  const localStorage = options.storage ?? createMemoryStorage();
  const matchMedia = vi.fn((query: string) => ({
    matches: query === '(prefers-color-scheme: light)' ? Boolean(options.prefersLight) : !options.prefersLight,
  }));

  vi.stubGlobal('window', {
    localStorage,
    matchMedia,
  });

  const attrs = new Map<string, string>();
  vi.stubGlobal('document', {
    documentElement: {
      setAttribute: vi.fn((name: string, value: string) => {
        attrs.set(name, value);
      }),
      getAttribute: (name: string) => attrs.get(name) ?? null,
    },
  });

  return { localStorage, matchMedia, attrs };
}

describe('Web theme persistence helpers', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('prefers saved localStorage theme over system color scheme', () => {
    mockBrowserEnv({
      storage: createMemoryStorage({ [THEME_STORAGE_KEY]: 'light' }),
      prefersLight: false,
    });
    expect(getInitialTheme()).toBe('light');

    mockBrowserEnv({
      storage: createMemoryStorage({ [THEME_STORAGE_KEY]: 'dark' }),
      prefersLight: true,
    });
    expect(getInitialTheme()).toBe('dark');
  });

  it('falls back to prefers-color-scheme when no valid saved theme exists', () => {
    mockBrowserEnv({ prefersLight: true });
    expect(getInitialTheme()).toBe('light');

    mockBrowserEnv({ prefersLight: false });
    expect(getInitialTheme()).toBe('dark');

    mockBrowserEnv({
      storage: createMemoryStorage({ [THEME_STORAGE_KEY]: 'invalid-theme' }),
      prefersLight: true,
    });
    expect(getInitialTheme()).toBe('light');
  });

  it('persists theme to localStorage and restores it across reloads', () => {
    const { localStorage } = mockBrowserEnv({ prefersLight: false });

    persistTheme('light');
    expect(localStorage.setItem).toHaveBeenCalledWith(THEME_STORAGE_KEY, 'light');
    expect(getInitialTheme()).toBe('light');

    persistTheme('dark');
    expect(localStorage.setItem).toHaveBeenCalledWith(THEME_STORAGE_KEY, 'dark');
    expect(getInitialTheme()).toBe('dark');
  });

  it('applies data-theme attribute to documentElement', () => {
    const { attrs } = mockBrowserEnv({});

    applyTheme('light');
    expect(attrs.get('data-theme')).toBe('light');

    applyTheme('dark');
    expect(attrs.get('data-theme')).toBe('dark');
  });

  it('handles SSR and storage errors gracefully without throwing', () => {
    // Node/SSR without window
    expect(getInitialTheme()).toBe('dark');
    expect(() => persistTheme('light')).not.toThrow();
    expect(() => applyTheme('light')).not.toThrow();

    // Storage throws SecurityError (e.g. restricted private mode)
    mockBrowserEnv({
      storage: {
        getItem: () => {
          throw new Error('storage disabled');
        },
        setItem: () => {
          throw new Error('storage disabled');
        },
      },
      prefersLight: true,
    });
    expect(getInitialTheme()).toBe('light');
    expect(() => persistTheme('dark')).not.toThrow();
  });
});
