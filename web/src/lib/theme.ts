export type Theme = 'dark' | 'light';

export const THEME_STORAGE_KEY = 'fly_monitor_theme';

function isTheme(value: unknown): value is Theme {
  return value === 'dark' || value === 'light';
}

export function getInitialTheme(): Theme {
  if (typeof window === 'undefined') {
    return 'dark';
  }

  try {
    const saved = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (isTheme(saved)) {
      return saved;
    }
  } catch {
    // Ignore storage access errors
  }

  try {
    if (typeof window.matchMedia === 'function' && window.matchMedia('(prefers-color-scheme: light)').matches) {
      return 'light';
    }
  } catch {
    // Ignore matchMedia errors
  }

  return 'dark';
}

export function persistTheme(theme: Theme): void {
  if (typeof window === 'undefined') {
    return;
  }

  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // Ignore storage access errors
  }
}

export function applyTheme(theme: Theme): void {
  if (typeof document === 'undefined') {
    return;
  }

  document.documentElement.setAttribute('data-theme', theme);
}
