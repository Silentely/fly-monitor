import React, { useEffect, useState } from 'react';
import { Send } from 'lucide-react';
import { apiRequest } from '../lib/api';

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

export function ExplorerPage() {
  const [catalog, setCatalog] = useState<CatalogItem[]>([]);
  const [accounts, setAccounts] = useState<Array<{ id: string; name: string }>>([]);
  const [selectedId, setSelectedId] = useState('tokens-current');
  const [accountId, setAccountId] = useState('');
  const [paramsJson, setParamsJson] = useState('{}');
  const [queryJson, setQueryJson] = useState('{}');
  const [result, setResult] = useState<{ status: number; latencyMs: number; curl: string; data: unknown } | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void Promise.all([
      apiRequest<{ items: CatalogItem[] }>('/api/v1/explorer/catalog'),
      apiRequest<{ items: Array<{ id: string; name: string }> }>('/api/v1/accounts'),
    ]).then(([cat, acc]) => {
      setCatalog(cat.items);
      setAccounts(acc.items);
      if (acc.items[0]) setAccountId(acc.items[0].id);
    });
  }, []);

  const spec = catalog.find((c) => c.id === selectedId);

  const execute = async () => {
    if (!accountId || !spec) return;
    setError(null);
    setResult(null);
    try {
      const pathParams = JSON.parse(paramsJson) as Record<string, string>;
      const query = JSON.parse(queryJson) as Record<string, string>;
      const res = await apiRequest<typeof result>('/api/v1/explorer/execute', {
        method: 'POST',
        body: { accountId, endpointId: spec.id, pathParams, query, allowWrite: !spec.readOnly },
      });
      setResult(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div>
      <div className="page-header">
        <div>
          <h1 className="page-title">API Explorer</h1>
          <p className="page-subtitle">Allowlisted official Fly.io endpoints only (read-only by default, zero open-proxy risk).</p>
        </div>
      </div>

      <div className="grid-2">
        <div className="card">
          <h2 className="card-title" style={{ marginBottom: 12 }}>Request Builder</h2>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div className="field">
              <label>Account</label>
              <select className="select" value={accountId} onChange={(e) => setAccountId(e.target.value)}>
                {accounts.length === 0 && <option value="">Add an account first</option>}
                {accounts.map((a) => (
                  <option key={a.id} value={a.id}>{a.name}</option>
                ))}
              </select>
            </div>
            <div className="field">
              <label>Verified Endpoint ({catalog.length} cataloged)</label>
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
                <span className="badge badge-info">{spec.stability}</span>
                <span className="badge badge-ok">{spec.verification}</span>
                <span className={`badge ${spec.readOnly ? 'badge-neutral' : 'badge-warn'}`}>
                  {spec.readOnly ? 'Read-Only' : 'Write (Admin Confirmed)'}
                </span>
              </div>
            )}
            <div className="field">
              <label>Path Params (JSON, e.g. {`{"app_name":"my-app"}`})</label>
              <input className="input mono" value={paramsJson} onChange={(e) => setParamsJson(e.target.value)} />
            </div>
            <div className="field">
              <label>Query Params (JSON, e.g. {`{"org_slug":"personal"}`})</label>
              <input className="input mono" value={queryJson} onChange={(e) => setQueryJson(e.target.value)} />
            </div>
            <button className="btn btn-primary" onClick={execute} disabled={!accountId}>
              <Send size={14} /> Execute Verified Request
            </button>
          </div>
        </div>

        <div className="card">
          <div className="card-header">
            <h2 className="card-title">Response & Redacted cURL</h2>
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
            <div className="empty-state">Select an endpoint and execute to inspect live Fly.io API responses.</div>
          )}
        </div>
      </div>
    </div>
  );
}
