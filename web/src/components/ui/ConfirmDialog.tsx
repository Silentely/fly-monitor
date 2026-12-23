import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { AlertTriangle, ShieldAlert } from 'lucide-react';
import { Modal } from './Modal';

export interface ConfirmDetailItem {
  label: string;
  value: string;
  mono?: boolean;
}

export interface ConfirmOptions {
  title: string;
  description?: string;
  details?: ConfirmDetailItem[];
  warningNote?: string;
  confirmText?: string;
  cancelText?: string;
  tone?: 'default' | 'warn' | 'danger';
  requireTypedText?: string;
  typeToConfirmLabel?: string;
  onConfirm?: () => Promise<void> | void;
}

type ConfirmFn = (options: ConfirmOptions) => Promise<boolean>;

const fallbackConfirm: ConfirmFn = async (options) => {
  if (typeof window === 'undefined') return false;
  if (options.requireTypedText) {
    const typed = window.prompt(options.description || options.title);
    if (typed !== options.requireTypedText) return false;
    if (options.onConfirm) await options.onConfirm();
    return true;
  }
  const ok = window.confirm(options.description || options.title);
  if (!ok) return false;
  if (options.onConfirm) await options.onConfirm();
  return true;
};

const ConfirmContext = createContext<ConfirmFn>(fallbackConfirm);

interface PendingRequest {
  options: ConfirmOptions;
  resolve: (confirmed: boolean) => void;
}

export function ConfirmProvider({ children }: { children: React.ReactNode }) {
  const [pending, setPending] = useState<PendingRequest | null>(null);
  const [typedText, setTypedText] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const confirmBtnRef = useRef<HTMLButtonElement | null>(null);

  const pendingRef = useRef<PendingRequest | null>(null);
  pendingRef.current = pending;

  useEffect(() => {
    return () => {
      pendingRef.current?.resolve(false);
    };
  }, []);

  const confirm = useCallback<ConfirmFn>((options) => {
    return new Promise<boolean>((resolve) => {
      setTypedText('');
      setSubmitting(false);
      setSubmitError(null);
      setPending((prev) => {
        prev?.resolve(false);
        return { options, resolve };
      });
    });
  }, []);

  const handleClose = () => {
    if (!pending || submitting) return;
    const { resolve } = pending;
    setPending(null);
    setTypedText('');
    setSubmitError(null);
    resolve(false);
  };

  const handleConfirm = async () => {
    if (!pending || submitting) return;
    const currentPending = pending;
    const { options, resolve } = currentPending;
    if (options.requireTypedText && typedText !== options.requireTypedText) {
      return;
    }
    if (!options.onConfirm) {
      setPending(null);
      setTypedText('');
      resolve(true);
      return;
    }
    setSubmitting(true);
    setSubmitError(null);
    try {
      await options.onConfirm();
      if (pendingRef.current !== currentPending) return;
      setPending(null);
      setTypedText('');
      setSubmitting(false);
      resolve(true);
    } catch (err) {
      if (pendingRef.current !== currentPending) return;
      setSubmitting(false);
      setSubmitError(err instanceof Error ? err.message : String(err));
    }
  };

  const opts = pending?.options;
  const tone = opts?.tone ?? 'default';
  const mismatch = Boolean(opts?.requireTypedText && typedText !== opts.requireTypedText);

  return (
    <ConfirmContext.Provider value={confirm}>
      {children}
      <Modal
        open={Boolean(opts)}
        onClose={handleClose}
        size="sm"
        busy={submitting}
        initialFocusRef={opts?.requireTypedText ? inputRef : confirmBtnRef}
        title={
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
            {tone === 'danger' ? (
              <ShieldAlert size={18} color="var(--status-err)" />
            ) : tone === 'warn' ? (
              <AlertTriangle size={18} color="var(--status-warn)" />
            ) : null}
            <span>{opts?.title}</span>
          </span>
        }
        description={opts?.description}
        footer={
          <>
            <button type="button" className="btn" onClick={handleClose} disabled={submitting}>
              {opts?.cancelText ?? 'Cancel'}
            </button>
            <button
              ref={confirmBtnRef}
              type="button"
              className={`btn ${tone === 'danger' ? 'btn-danger-solid' : 'btn-primary'}`}
              onClick={() => void handleConfirm()}
              disabled={submitting || mismatch}
            >
              {submitting ? '...' : (opts?.confirmText ?? 'Confirm')}
            </button>
          </>
        }
      >
        {opts?.warningNote && (
          <div className={`alert-banner ${tone === 'danger' ? 'alert-err' : 'alert-warn'}`} style={{ marginBottom: 12 }}>
            <span>{opts.warningNote}</span>
          </div>
        )}

        {opts?.details && opts.details.length > 0 && (
          <div className="confirm-details">
            {opts.details.map((d) => (
              <div key={d.label} className="confirm-detail-row">
                <span className="confirm-detail-label">{d.label}</span>
                <span className={`confirm-detail-val ${d.mono ? 'mono' : ''}`}>{d.value}</span>
              </div>
            ))}
          </div>
        )}

        {opts?.requireTypedText && (
          <div className="field" style={{ marginTop: 14 }}>
            <label htmlFor="confirm-typed-input">
              {opts.typeToConfirmLabel ?? `Type "${opts.requireTypedText}" to confirm`}
            </label>
            <input
              ref={inputRef}
              id="confirm-typed-input"
              className="input mono"
              value={typedText}
              onChange={(e) => setTypedText(e.target.value)}
              placeholder={opts.requireTypedText}
              autoComplete="off"
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !mismatch) {
                  e.preventDefault();
                  void handleConfirm();
                }
              }}
            />
          </div>
        )}

        {submitError && (
          <div className="alert-banner alert-err" style={{ marginTop: 12, marginBottom: 0 }}>
            <span>{submitError}</span>
          </div>
        )}
      </Modal>
    </ConfirmContext.Provider>
  );
}

export function useConfirm(): ConfirmFn {
  return useContext(ConfirmContext);
}
