import React, { useState } from 'react';
import { Github, Languages, ShieldCheck } from 'lucide-react';
import { apiRequest } from '../lib/api';
import { GITHUB_REPO_URL } from '../lib/constants';
import { t, type Locale } from '../lib/i18n';

export function AuthPage({
  initialized,
  runtime,
  locale,
  onToggleLocale,
  onSuccess,
}: {
  initialized: boolean;
  runtime: string;
  locale: Locale;
  onToggleLocale: () => void;
  onSuccess: () => void;
}) {
  const [username, setUsername] = useState('admin');
  const [password, setPassword] = useState('');
  const [email, setEmail] = useState('');
  const [bootstrapToken, setBootstrapToken] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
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
          <div style={{ flex: 1 }}>
            <div style={{ fontWeight: 600, fontSize: 16 }}>Fly Monitor</div>
            <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
              {runtime === 'cloudflare' ? t(locale, 'runtimeCf') : t(locale, 'runtimeDocker')}
            </div>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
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
          </div>
        </div>

        <h1 style={{ fontSize: 18, margin: '0 0 6px' }}>
          {initialized ? t(locale, 'loginTitle') : t(locale, 'setupTitle')}
        </h1>
        <p style={{ fontSize: 13, color: 'var(--text-secondary)', margin: '0 0 18px' }}>
          {initialized ? t(locale, 'loginDesc') : t(locale, 'setupDesc')}
        </p>

        {error && <div className="alert-banner alert-err">{error}</div>}

        <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div className="field">
            <label>{t(locale, 'username')}</label>
            <input className="input" value={username} onChange={(e) => setUsername(e.target.value)} required autoFocus />
          </div>
          {!initialized && (
            <>
              <div className="field">
                <label>{t(locale, 'emailOptional')}</label>
                <input className="input" type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder={t(locale, 'emailPlaceholder')} />
              </div>
              <div className="field">
                <label htmlFor="bootstrap-token">{t(locale, 'bootstrapToken')}</label>
                <input
                  id="bootstrap-token"
                  className="input"
                  type="password"
                  autoComplete="off"
                  value={bootstrapToken}
                  onChange={(e) => setBootstrapToken(e.target.value)}
                  required
                />
              </div>
            </>
          )}
          <div className="field">
            <label>{t(locale, 'password')}</label>
            <input
              className="input"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              minLength={8}
              required
            />
          </div>
          <button className="btn btn-primary" type="submit" disabled={submitting} style={{ marginTop: 6 }}>
            <ShieldCheck size={15} />
            {submitting ? '...' : initialized ? t(locale, 'loginBtn') : t(locale, 'setupBtn')}
          </button>
        </form>
      </div>
    </div>
  );
}
