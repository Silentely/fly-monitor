import React, { useState } from 'react';
import { ShieldCheck } from 'lucide-react';
import { apiRequest } from '../lib/api';
import { t, type Locale } from '../lib/i18n';

export function AuthPage({
  initialized,
  runtime,
  locale,
  onSuccess,
}: {
  initialized: boolean;
  runtime: string;
  locale: Locale;
  onSuccess: () => void;
}) {
  const [username, setUsername] = useState('admin');
  const [password, setPassword] = useState('');
  const [email, setEmail] = useState('');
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
        body: initialized ? { username, password } : { username, password, email: email || undefined },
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
          <div className="brand-mark">FM</div>
          <div>
            <div style={{ fontWeight: 600, fontSize: 16 }}>Fly Monitor</div>
            <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
              {runtime === 'cloudflare' ? 'Cloudflare Native' : 'Docker Standalone'}
            </div>
          </div>
        </div>

        <h1 style={{ fontSize: 18, margin: '0 0 6px' }}>
          {initialized ? t(locale, 'loginTitle') : t(locale, 'setupTitle')}
        </h1>
        <p style={{ fontSize: 13, color: 'var(--text-secondary)', margin: '0 0 18px' }}>
          {initialized
            ? locale === 'zh'
              ? '使用管理员账号登录多账号基础设施控制台。'
              : 'Sign in with your administrator credentials.'
            : locale === 'zh'
              ? '首次启动：请创建本地管理员账号（密码至少 8 位，PBKDF2-SHA256 哈希存储）。'
              : 'First launch: create your local administrator account (min 8 chars).'}
        </p>

        {error && <div className="alert-banner alert-err">{error}</div>}

        <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div className="field">
            <label>{t(locale, 'username')}</label>
            <input className="input" value={username} onChange={(e) => setUsername(e.target.value)} required autoFocus />
          </div>
          {!initialized && (
            <div className="field">
              <label>Email (Optional)</label>
              <input className="input" type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="ops@example.com" />
            </div>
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
