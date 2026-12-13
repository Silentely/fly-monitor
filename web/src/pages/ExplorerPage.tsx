import React, { useEffect, useRef, useState } from 'react';
import { Send } from 'lucide-react';
import { apiRequest, getCachedResponse } from '../lib/api';
import { t, translateStatus, type Locale } from '../lib/i18n';

interface CatalogItem {
  id: string;
  category: string;
  method: string;
  baseUrl: string;
  path: string;
  summary: string;
  stability: string;
  readOnly: boolean;
  verification: string;
}

function isAbortError(err: unknown): boolean {
  return (err instanceof DOMException || err instanceof Error) && err.name === 'AbortError';
}

export function ExplorerPage({ locale }: { locale: Locale }) {
  const cachedAccounts = getCachedResponse<{ items: Array<{ id: string; name: string }> }>('/api/v1/accounts')?.items ?? [];
  const [catalog, setCatalog] = useState<CatalogItem[]>(
    () => getCachedResponse<{ items: CatalogItem[] }>('/api/v1/explorer/catalog')?.items ?? [],
  );
  const [accounts, setAccounts] = useState<Array<{ id: string; name: string }>>(() => cachedAccounts);
  const [selectedId, setSelectedId] = useState('tokens-current');
  const [accountId, setAccountId] = useState(() => cachedAccounts[0]?.id ?? '');
  const [paramsJson, setParamsJson] = useState('{}');
  const [queryJson, setQueryJson] = useState('{}');
  const [bodyJson, setBodyJson] = useState('');
  const [executing, setExecuting] = useState(false);
  const [result, setResult] = useState<{ status: number; latencyMs: number; curl: string; data: unknown } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const executeAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    void Promise.all([
      apiRequest<{ items: CatalogItem[] }>('/api/v1/explorer/catalog', { signal: controller.signal }),
      apiRequest<{ items: Array<{ id: string; name: string }> }>('/api/v1/accounts', { signal: controller.signal }),
    ])
      .then(([cat, acc]) => {
        setCatalog(cat.items);
        setAccounts(acc.items);
        if (acc.items[0]) setAccountId((prev) => prev || acc.items[0]!.id);
      })
      .catch((err) => {
        if (!isAbortError(err)) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      controller.abort();
      executeAbortRef.current?.abort();
    };
  }, []);

  const spec = catalog.find((c) => c.id === selectedId);

  const execute = async () => {
    if (!accountId || !spec || executing) return;
    if (!spec.readOnly && !window.confirm(t(locale, 'explorerWriteConfirm', { method: spec.method, path: spec.path }))) {
      return;
    }
    executeAbortRef.current?.abort();
    const controller = new AbortController();
    executeAbortRef.current = controller;
    setError(null);
    setResult(null);
    setExecuting(true);
    try {
      const pathParams = JSON.parse(paramsJson) as Record<string, string>;
      const query = JSON.parse(queryJson) as Record<string, string>;
      const body = !spec.readOnly && bodyJson.trim() ? (JSON.parse(bodyJson) as unknown) : undefined;
      const res = await apiRequest<typeof result>('/api/v1/explorer/execute', {
        method: 'POST',
        body: { accountId, endpointId: spec.id, pathParams, query, body, allowWrite: !spec.readOnly },
        signal: controller.signal,
      });
      setResult(res);
    } catch (err) {
      if (!isAbortError(err)) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (executeAbortRef.current === controller) {
        executeAbortRef.current = null;
      }
      setExecuting(false);
    }
  };

  return (
    <div>
      <div className="page-header">
        <div>
          <h1 className="page-title">{t(locale, 'explorerTitle')}</h1>
          <p className="page-subtitle">{t(locale, 'explorerSubtitle')}</p>
        </div>
      </div>

      <div className="grid-2">
        <div className="card">
          <h2 className="card-title" style={{ marginBottom: 12 }}>{t(locale, 'explorerBuilderTitle')}</h2>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div className="field">
              <label>{t(locale, 'explorerAccountLabel')}</label>
              <select className="select" value={accountId} onChange={(e) => setAccountId(e.target.value)}>
                {accounts.length === 0 && <option value="">{t(locale, 'explorerAddAccountFirst')}</option>}
                {accounts.map((a) => (
                  <option key={a.id} value={a.id}>{a.name}</option>
                ))}
              </select>
            </div>
            <div className="field">
              <label>{t(locale, 'explorerEndpointLabel', { count: catalog.length })}</label>
              <select className="select mono" value={selectedId} onChange={(e) => setSelectedId(e.target.value)}>
                {catalog.map((c) => (
                  <option key={c.id} value={c.id}>
                    [{c.method}] {c.path} — {c.category}
                  </option>
                ))}
              </select>
            </div>
            {spec && (
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                <span className="badge badge-info">{translateStatus(locale, spec.stability)}</span>
                <span className="badge badge-ok">{translateStatus(locale, spec.verification)}</span>
                <span className={`badge ${spec.readOnly ? 'badge-neutral' : 'badge-warn'}`}>
                  {spec.readOnly ? t(locale, 'explorerReadOnly') : t(locale, 'explorerWriteConfirmed')}
                </span>
              </div>
            )}
            <div className="field">
              <label>{t(locale, 'explorerPathParamsLabel')}</label>
              <input className="input mono" value={paramsJson} onChange={(e) => setParamsJson(e.target.value)} />
            </div>
            <div className="field">
              <label>{t(locale, 'explorerQueryParamsLabel')}</label>
              <input className="input mono" value={queryJson} onChange={(e) => setQueryJson(e.target.value)} />
            </div>
            {spec && !spec.readOnly && (
              <div className="field">
                <label>{t(locale, 'explorerBodyParamsLabel')}</label>
                <textarea
                  className="input mono"
                  rows={3}
                  value={bodyJson}
                  onChange={(e) => setBodyJson(e.target.value)}
                  placeholder='{"key": "value"}'
                />
              </div>
            )}
            <button className="btn btn-primary" onClick={execute} disabled={!accountId || !spec || executing}>
              <Send size={14} /> {t(locale, 'explorerExecuteBtn')}
            </button>
          </div>
        </div>

        <div className="card">
          <div className="card-header">
            <h2 className="card-title">{t(locale, 'explorerResponseTitle')}</h2>
            {result && (
              <span className="badge badge-ok mono">
                HTTP {result.status} · {result.latencyMs}ms
              </span>
            )}
          </div>
          {error && <div className="alert-banner alert-err">{error}</div>}
          {result ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <pre className="code-block mono" style={{ maxHeight: 72 }}>{result.curl}</pre>
              <pre className="code-block mono">{JSON.stringify(result.data, null, 2)}</pre>
            </div>
          ) : (
            <div className="empty-state">{t(locale, 'explorerEmpty')}</div>
          )}
        </div>
      </div>
    </div>
  );
}
