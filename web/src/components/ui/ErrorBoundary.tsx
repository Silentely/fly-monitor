import React from 'react';
import { AlertTriangle, RotateCcw } from 'lucide-react';
import { t, type Locale } from '../../lib/i18n';

interface Props {
  locale: Locale;
  onReset?: () => void;
  onBackHome?: () => void;
  children: React.ReactNode;
}

interface State {
  error: Error | null;
}

export class ErrorBoundary extends React.Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error) {
    console.error('[FlyMonitor UI Error]', error);
  }

  handleRetry = () => {
    this.setState({ error: null });
    this.props.onReset?.();
  };

  render() {
    if (!this.state.error) return this.props.children;
    const { locale, onBackHome } = this.props;
    return (
      <div className="card" role="alert" style={{ maxWidth: 640, margin: '32px auto' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 10 }}>
          <AlertTriangle size={18} color="var(--status-err)" />
          <h2 className="card-title">{t(locale, 'errorBoundaryTitle')}</h2>
        </div>
        <p style={{ fontSize: 13, color: 'var(--text-secondary)', margin: '0 0 12px' }}>
          {t(locale, 'errorBoundaryDesc')}
        </p>
        <pre className="code-block mono" style={{ maxHeight: 140, marginBottom: 14 }}>
          {this.state.error.message}
        </pre>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button type="button" className="btn btn-primary" onClick={this.handleRetry}>
            <RotateCcw size={14} /> {t(locale, 'errorBoundaryRetry')}
          </button>
          {onBackHome && (
            <button
              type="button"
              className="btn"
              onClick={() => {
                this.setState({ error: null });
                onBackHome();
              }}
            >
              {t(locale, 'errorBoundaryHome')}
            </button>
          )}
        </div>
      </div>
    );
  }
}
