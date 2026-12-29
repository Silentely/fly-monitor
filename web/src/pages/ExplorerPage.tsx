import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Loader2, Search, Send } from 'lucide-react';
import { apiRequest, fetchAllApps, getCachedAppsList, getCachedResponse } from '../lib/api';
import { buildPathParamsRecord, extractPathParamNames } from '../lib/explorerParams';
import { t, translateStatus, type Locale } from '../lib/i18n';
import { CopyButton, StatusBadge, useConfirm, useToast } from '../components/ui';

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

function httpStatusTone(status: number): 'ok' | 'info' | 'warn' | 'err' {
  if (status >= 500) return 'err';
  if (status >= 400) return 'warn';
  if (status >= 300) return 'info';
  return 'ok';
}

export function ExplorerPage({ locale }: { locale: Locale }) {
  const cachedAccounts = getCachedResponse<{ items: Array<{ id: string; name: string }> }>('/api/v1/accounts')?.items ?? [];
  const cachedApps = getCachedAppsList<{ app_name: string; org_slug: string }>();
  const [catalog, setCatalog] = useState<CatalogItem[]>(
    () => getCachedResponse<{ items: CatalogItem[] }>('/api/v1/explorer/catalog')?.items ?? [],
  );
  const [accounts, setAccounts] = useState<Array<{ id: string; name: string }>>(() => cachedAccounts);
  const [apps, setApps] = useState<Array<{ app_name: string; org_slug: string }>>(() => cachedApps);
  const [appsTruncation, setAppsTruncation] = useState<{ loaded: number; total: number } | null>(null);
  const [endpointFilter, setEndpointFilter] = useState('');
  const [selectedId, setSelectedId] = useState('tokens-current');
  const [accountId, setAccountId] = useState(() => cachedAccounts[0]?.id ?? '');
  const [paramValues, setParamValues] = useState<Record<string, string>>({});
  const [paramsJson, setParamsJson] = useState('{}');
  const [queryJson, setQueryJson] = useState('{}');
  const [bodyJson, setBodyJson] = useState('');
  const [executing, setExecuting] = useState(false);
  const [result, setResult] = useState<{ status: number; latencyMs: number; curl: string; data: unknown } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const executeAbortRef = useRef<AbortController | null>(null);
  const appSuggestId = useId();
  const orgSuggestId = useId();
  const toast = useToast();
  const confirm = useConfirm();

  useEffect(() => {
    const controller = new AbortController();
    void Promise.all([
      apiRequest<{ items: CatalogItem[] }>('/api/v1/explorer/catalog', { signal: controller.signal }),
      apiRequest<{ items: Array<{ id: string; name: string }> }>('/api/v1/accounts', { signal: controller.signal }),
      fetchAllApps<{ app_name: string; org_slug: string }>({ signal: controller.signal }).catch(() => ({ items: [], total: 0, truncated: false })),
    ])
      .then(([cat, acc, appRes]) => {
        setCatalog(cat.items);
        setAccounts(acc.items);
        setApps(appRes.items ?? []);
        setAppsTruncation(appRes.truncated ? { loaded: appRes.items.length, total: appRes.total } : null);
        if (acc.items[0]) setAccountId((prev) => prev || acc.items[0]!.id);
      })
      .catch((err) => {
        if (!isAbortError(err)) {
          const msg = err instanceof Error ? err.message : String(err);
          setError(msg);
          toast.error(msg);
        }
      });
    return () => {
      controller.abort();
      executeAbortRef.current?.abort();
    };
  }, [toast]);

  const filteredCatalog = useMemo(() => {
    const q = endpointFilter.trim().toLowerCase();
    if (!q) return catalog;
    return catalog.filter(
      (c) =>
        c.path.toLowerCase().includes(q) ||
        c.method.toLowerCase().includes(q) ||
        c.category.toLowerCase().includes(q) ||
        c.summary.toLowerCase().includes(q),
    );
  }, [catalog, endpointFilter]);

  const groupedCatalog = useMemo(() => {
    const groups = new Map<string, CatalogItem[]>();
    for (const item of filteredCatalog) {
      const list = groups.get(item.category) ?? [];
      list.push(item);
      groups.set(item.category, list);
    }
    return Array.from(groups.entries());
  }, [filteredCatalog]);

  const spec = catalog.find((c) => c.id === selectedId) ?? filteredCatalog[0];
  const pathParamNames = useMemo(() => (spec ? extractPathParamNames(spec.path) : []), [spec]);
  const uniqueOrgs = useMemo(() => Array.from(new Set(apps.map((a) => a.org_slug))), [apps]);

  const execute = async () => {
    if (!accountId || !spec || executing) return;

    let pathParams: Record<string, string>;
    let query: Record<string, string>;
    let body: unknown;
    try {
      pathParams = buildPathParamsRecord(pathParamNames, paramValues, paramsJson);
      query = JSON.parse(queryJson || '{}') as Record<string, string>;
      body = !spec.readOnly && bodyJson.trim() ? (JSON.parse(bodyJson) as unknown) : undefined;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      setError(t(locale, 'explorerInvalidJson', { reason }));
      toast.error(t(locale, 'explorerInvalidJson', { reason }));
      return;
    }

    if (!spec.readOnly) {
      const confirmed = await confirm({
        tone: 'warn',
        title: t(locale, 'explorerExecuteBtn'),
        description: t(locale, 'explorerWriteConfirm', { method: spec.method, path: spec.path }),
        details: [
          { label: t(locale, 'explorerAccountLabel'), value: accounts.find((a) => a.id === accountId)?.name ?? accountId },
          { label: 'Endpoint', value: `[${spec.method}] ${spec.path}`, mono: true },
          ...(body !== undefined ? [{ label: 'Body', value: JSON.stringify(body).slice(0, 120), mono: true }] : []),
        ],
        confirmText: t(locale, 'explorerExecuteBtn'),
        cancelText: t(locale, 'cancel'),
      });
      if (!confirmed) return;
    }

    executeAbortRef.current?.abort();
    const controller = new AbortController();
    executeAbortRef.current = controller;
    setError(null);
    setResult(null);
    setExecuting(true);
    try {
      const res = await apiRequest<typeof result>('/api/v1/explorer/execute', {
        method: 'POST',
        body: { accountId, endpointId: spec.id, pathParams, query, body, allowWrite: !spec.readOnly },
        invalidate: spec.readOnly ? 'none' : 'all',
        signal: controller.signal,
      });
      setResult(res);
    } catch (err) {
      if (!isAbortError(err)) {
        const msg = err instanceof Error ? err.message : String(err);
        setError(msg);
        toast.error(msg);
      }
    } finally {
      if (executeAbortRef.current === controller) {
        executeAbortRef.current = null;
      }
      setExecuting(false);
    }
  };

  const formattedResponseJson = useMemo(() => (result ? JSON.stringify(result.data, null, 2) : ''), [result]);

  return (
    <div>
      <div className="page-header">
        <h1 className="page-title">{t(locale, 'explorerTitle')}</h1>
      </div>

      <datalist id={appSuggestId}>
        {apps.map((a) => (
          <option key={a.app_name} value={a.app_name}>
            {a.org_slug}
          </option>
        ))}
      </datalist>
      <datalist id={orgSuggestId}>
        {uniqueOrgs.map((org) => (
          <option key={org} value={org} />
        ))}
      </datalist>

      <div className="grid-2">
        <div className="card">
          <h2 className="card-title" style={{ marginBottom: 12 }}>
            {t(locale, 'explorerBuilderTitle')}
          </h2>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div className="field">
              <label>{t(locale, 'explorerAccountLabel')}</label>
              <select className="select" value={accountId} onChange={(e) => setAccountId(e.target.value)}>
                {accounts.length === 0 && <option value="">{t(locale, 'explorerAddAccountFirst')}</option>}
                {accounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </select>
            </div>

            <div className="field">
              <label>{t(locale, 'explorerEndpointLabel', { count: catalog.length })}</label>
              <div style={{ position: 'relative', marginBottom: 6 }}>
                <Search size={13} style={{ position: 'absolute', left: 9, top: 10, color: 'var(--text-muted)' }} />
                <input
                  className="input"
                  style={{ paddingLeft: 28, fontSize: 12 }}
                  value={endpointFilter}
                  onChange={(e) => setEndpointFilter(e.target.value)}
                  placeholder={t(locale, 'explorerFilterPlaceholder')}
                />
              </div>
              <select
                className="select mono"
                value={spec?.id ?? selectedId}
                onChange={(e) => setSelectedId(e.target.value)}
              >
                {groupedCatalog.map(([category, list]) => (
                  <optgroup key={category} label={category}>
                    {list.map((c) => (
                      <option key={c.id} value={c.id}>
                        [{c.method}] {c.path} — {c.summary}
                      </option>
                    ))}
                  </optgroup>
                ))}
              </select>
            </div>

            {spec && (
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                <StatusBadge tone="info" dot={false}>
                  {translateStatus(locale, spec.stability)}
                </StatusBadge>
                <StatusBadge tone="ok" dot={false}>
                  {translateStatus(locale, spec.verification)}
                </StatusBadge>
                <StatusBadge tone={spec.readOnly ? 'neutral' : 'warn'}>
                  {spec.readOnly ? t(locale, 'explorerReadOnly') : t(locale, 'explorerWriteConfirmed')}
                </StatusBadge>
              </div>
            )}

            {appsTruncation && (
              <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                {t(locale, 'appsListTruncatedNotice', appsTruncation)}
              </div>
            )}
            {pathParamNames.length > 0 && (
              <div className="form-grid">
                {pathParamNames.map((param) => (
                  <div key={param} className="field">
                    <label className="mono">{param}</label>
                    <input
                      className="input mono"
                      list={param.includes('app') ? appSuggestId : param.includes('org') ? orgSuggestId : undefined}
                      value={paramValues[param] ?? ''}
                      onChange={(e) => setParamValues((prev) => ({ ...prev, [param]: e.target.value }))}
                      placeholder={param}
                    />
                  </div>
                ))}
              </div>
            )}

            <div className="field">
              <label>{t(locale, 'explorerQueryParamsLabel')}</label>
              <input className="input mono" value={queryJson} onChange={(e) => setQueryJson(e.target.value)} />
            </div>

            <details>
              <summary style={{ fontSize: 12, color: 'var(--text-secondary)', cursor: 'pointer' }}>
                {t(locale, 'explorerAdvancedJson')}
              </summary>
              <div className="field" style={{ marginTop: 8 }}>
                <label>{t(locale, 'explorerPathParamsLabel')}</label>
                <input className="input mono" value={paramsJson} onChange={(e) => setParamsJson(e.target.value)} />
              </div>
            </details>

            {spec && !spec.readOnly && (
              <div className="field">
                <label>{t(locale, 'explorerBodyParamsLabel')}</label>
                <textarea
                  className="textarea mono"
                  rows={3}
                  value={bodyJson}
                  onChange={(e) => setBodyJson(e.target.value)}
                  placeholder='{"key": "value"}'
                />
              </div>
            )}

            <button
              type="button"
              className="btn btn-primary"
              onClick={() => void execute()}
              disabled={!accountId || !spec || executing}
            >
              {executing ? <Loader2 size={14} className="icon-spin" /> : <Send size={14} />}
              {executing ? t(locale, 'submitting') : t(locale, 'explorerExecuteBtn')}
            </button>
            <p style={{ fontSize: 12, color: 'var(--text-secondary)', margin: 0 }}>
              {t(locale, 'explorerSubtitle')}
            </p>
          </div>
        </div>

        <div className="card">
          <div className="card-header">
            <h2 className="card-title">{t(locale, 'explorerResponseTitle')}</h2>
            {result && (
              <StatusBadge tone={httpStatusTone(result.status)} mono>
                HTTP {result.status} · {result.latencyMs}ms
              </StatusBadge>
            )}
          </div>
          {error && (
            <div className="alert-banner alert-err" role="alert">
              <span>{error}</span>
            </div>
          )}
          {result ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div className="code-wrap">
                <div className="code-copy-float">
                  <CopyButton
                    value={result.curl}
                    label={t(locale, 'explorerCopyCurl')}
                    copiedLabel={t(locale, 'copied')}
                    toastMessage={t(locale, 'copyDone')}
                  />
                </div>
                <pre className="code-block mono" style={{ maxHeight: 112 }}>
                  {result.curl}
                </pre>
              </div>
              <div className="code-wrap">
                <div className="code-copy-float">
                  <CopyButton
                    value={formattedResponseJson}
                    label={t(locale, 'explorerCopyResponse')}
                    copiedLabel={t(locale, 'copied')}
                    toastMessage={t(locale, 'copyDone')}
                  />
                </div>
                <pre className="code-block mono">
                  {formattedResponseJson}
                </pre>
              </div>
            </div>
          ) : (
            <div className="empty-state">{t(locale, 'explorerEmpty')}</div>
          )}
        </div>
      </div>
    </div>
  );
}
