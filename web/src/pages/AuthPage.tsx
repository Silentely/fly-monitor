import React, { useId, useState } from 'react';
import { Eye, EyeOff, Github, Languages, Loader2, Moon, ShieldCheck, Sun } from 'lucide-react';
import { apiRequest } from '../lib/api';
import { GITHUB_REPO_URL } from '../lib/constants';
import { t, type Locale } from '../lib/i18n';
import type { Theme } from '../lib/theme';

export function AuthPage({
  initialized,
  runtime,
  locale,
  theme = 'dark',
  onToggleLocale,
  onToggleTheme,
  onSuccess,
}: {
  initialized: boolean;
  runtime: string;
  locale: Locale;
  theme?: Theme;
  onToggleLocale: () => void;
  onToggleTheme?: () => void;
  onSuccess: () => void;
}) {
  const [username, setUsername] = useState('admin');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [email, setEmail] = useState('');
  const [bootstrapToken, setBootstrapToken] = useState('');
  const [showBootstrap, setShowBootstrap] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const userId = useId();
  const emailId = useId();
  const bootstrapId = useId();
  const passwordId = useId();

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setError(null);
    setSubmitting(true);
    try {
      const endpoint = initialized ? '/api/v1/auth/login' : '/api/v1/auth/setup';
      await apiRequest(endpoint, {
        method: 'POST',
        body: initialized ? { username, password } : { username, password, email: email || undefined, bootstrapToken },
      });
      onSuccess();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="auth-screen">
      <div className="auth-card">
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 18 }}>
          <img className="brand-mark" src="/fly-monitor.png" alt="" width="28" height="28" />
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontWeight: 600, fontSize: 16, whiteSpace: 'nowrap' }}>Fly Monitor</div>
            <div style={{ fontSize: 12, color: 'var(--text-muted)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
              {runtime === 'cloudflare' ? t(locale, 'runtimeCf') : t(locale, 'runtimeDocker')}
            </div>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexShrink: 0 }}>
            <a
              className="btn btn-sm"
              href={GITHUB_REPO_URL}
              target="_blank"
              rel="noopener noreferrer"
              title={t(locale, 'githubRepo')}
              aria-label={t(locale, 'githubRepo')}
            >
              <Github size={14} />
            </a>
            <button
              type="button"
              className="btn btn-sm"
              onClick={onToggleLocale}
              title={t(locale, 'toggleLanguage')}
              aria-label={t(locale, 'toggleLanguage')}
            >
              <Languages size={14} /> {locale === 'zh' ? 'EN' : '中文'}
            </button>
            {onToggleTheme && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={onToggleTheme}
                title={theme === 'dark' ? t(locale, 'switchToLight') : t(locale, 'switchToDark')}
                aria-label={t(locale, 'toggleTheme')}
              >
                {theme === 'dark' ? <Sun size={14} /> : <Moon size={14} />}
              </button>
            )}
          </div>
        </div>

        <h1 style={{ fontSize: 18, margin: initialized ? '0 0 18px' : '0 0 6px' }}>
          {initialized ? t(locale, 'loginTitle') : t(locale, 'setupTitle')}
        </h1>
        {!initialized && (
          <p style={{ fontSize: 13, color: 'var(--text-secondary)', margin: '0 0 18px' }}>
            {t(locale, 'setupDesc')}
          </p>
        )}

        {error && <div className="alert-banner alert-err" role="alert">{error}</div>}

        <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div className="field">
            <label htmlFor={userId}>{t(locale, 'username')}</label>
            <input
              id={userId}
              className="input"
              autoComplete="username"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              required
              autoFocus
            />
          </div>
          {!initialized && (
            <>
              <div className="field">
                <label htmlFor={emailId}>{t(locale, 'emailOptional')}</label>
                <input
                  id={emailId}
                  className="input"
                  type="email"
                  autoComplete="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder={t(locale, 'emailPlaceholder')}
                />
              </div>
              <div className="field">
                <label htmlFor={bootstrapId}>{t(locale, 'bootstrapToken')}</label>
                <div className="input-with-addon">
                  <input
                    id={bootstrapId}
                    className="input mono"
                    type={showBootstrap ? 'text' : 'password'}
                    autoComplete="off"
                    value={bootstrapToken}
                    onChange={(e) => setBootstrapToken(e.target.value)}
                    required
                  />
                  <button
                    type="button"
                    className="input-addon-btn"
                    onClick={() => setShowBootstrap((v) => !v)}
                    aria-label={showBootstrap ? t(locale, 'hidePassword') : t(locale, 'showPassword')}
                    title={showBootstrap ? t(locale, 'hidePassword') : t(locale, 'showPassword')}
                  >
                    {showBootstrap ? <EyeOff size={14} /> : <Eye size={14} />}
                  </button>
                </div>
              </div>
            </>
          )}
          <div className="field">
            <label htmlFor={passwordId}>{t(locale, 'password')}</label>
            <div className="input-with-addon">
              <input
                id={passwordId}
                className="input"
                type={showPassword ? 'text' : 'password'}
                autoComplete={initialized ? 'current-password' : 'new-password'}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                minLength={8}
                required
              />
              <button
                type="button"
                className="input-addon-btn"
                onClick={() => setShowPassword((v) => !v)}
                aria-label={showPassword ? t(locale, 'hidePassword') : t(locale, 'showPassword')}
                title={showPassword ? t(locale, 'hidePassword') : t(locale, 'showPassword')}
              >
                {showPassword ? <EyeOff size={14} /> : <Eye size={14} />}
              </button>
            </div>
          </div>
          <button className="btn btn-primary" type="submit" disabled={submitting} style={{ marginTop: 6 }}>
            {submitting ? <Loader2 size={15} className="icon-spin" /> : <ShieldCheck size={15} />}
            {submitting ? t(locale, 'submitting') : initialized ? t(locale, 'loginBtn') : t(locale, 'setupBtn')}
          </button>
        </form>
      </div>
    </div>
  );
}
