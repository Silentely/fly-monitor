import { t, type Locale } from '../../lib/i18n';
import { CopyButton } from '../ui';

export function AppNetworkingTab({
  locale,
  ips,
  certificates,
}: {
  locale: Locale;
  ips: Array<Record<string, unknown>>;
  certificates: Array<Record<string, unknown>>;
}) {
  return (
    <div className="grid-2">
      <div>
        <h3 style={{ fontSize: 13, marginTop: 0 }}>{t(locale, 'appsNetIpsTitle')}</h3>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>IP</th>
                <th>{t(locale, 'type')}</th>
                <th>{t(locale, 'appsColRegion')}</th>
              </tr>
            </thead>
            <tbody>
              {ips.length === 0 ? (
                <tr>
                  <td colSpan={3} className="empty-state">
                    {t(locale, 'appsNetIpsEmpty')}
                  </td>
                </tr>
              ) : (
                ips.map((ip, idx) => {
                  const addr = String(ip.ip ?? ip.address ?? '—');
                  return (
                    <tr key={`${addr}-${idx}`}>
                      <td className="mono">
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                          <span>{addr}</span>
                          {addr !== '—' && (
                            <CopyButton
                              value={addr}
                              label={t(locale, 'copy')}
                              copiedLabel={t(locale, 'copied')}
                              className="btn btn-ghost btn-icon"
                              iconOnly
                            />
                          )}
                        </span>
                      </td>
                      <td className="mono">{String(ip.type ?? '—')}</td>
                      <td className="mono">{String(ip.region ?? 'global')}</td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      <div>
        <h3 style={{ fontSize: 13, marginTop: 0 }}>{t(locale, 'appsNetCertsTitle')}</h3>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Hostname</th>
                <th>{t(locale, 'status')}</th>
              </tr>
            </thead>
            <tbody>
              {certificates.length === 0 ? (
                <tr>
                  <td colSpan={2} className="empty-state">
                    {t(locale, 'appsNetCertsEmpty')}
                  </td>
                </tr>
              ) : (
                certificates.map((cert, idx) => (
                  <tr key={String(cert.hostname ?? idx)}>
                    <td className="mono">{String(cert.hostname ?? '—')}</td>
                    <td>
                      <span className="badge badge-neutral">
                        {String(cert.client_status ?? cert.status ?? 'configured')}
                      </span>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
