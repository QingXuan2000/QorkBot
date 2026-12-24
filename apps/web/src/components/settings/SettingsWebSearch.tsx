import { useEffect, useState } from 'react';
import { adminErrorMessage, adminRequest } from '../../lib/admin';
import {
  AdminFeedback,
  SettingsLoading,
  useAdminAction,
} from './shared';
import { SettingsSection } from './SettingsSection';

type WebSearchEngineId = 'baidu' | 'bing' | '360' | 'google' | 'yahoo' | 'duckduckgo';

interface WebSearchSettings {
  revision: number;
  engines: Record<WebSearchEngineId, boolean>;
}

const searchEngines: Array<{
  id: WebSearchEngineId;
  label: string;
  description: string;
}> = [
  { id: 'baidu', label: '百度', description: '百度网页搜索' },
  { id: 'bing', label: 'Bing', description: 'Microsoft Bing 网页搜索' },
  { id: '360', label: '360 搜索', description: '360 网页搜索' },
  { id: 'google', label: 'Google', description: 'Google 网页搜索' },
  { id: 'yahoo', label: 'Yahoo', description: 'Yahoo 网页搜索' },
  { id: 'duckduckgo', label: 'DuckDuckGo', description: 'DuckDuckGo 网页搜索' },
];

export function SettingsWebSearch() {
  const feedback = useAdminAction();
  const [settings, setSettings] = useState<WebSearchSettings>();
  const [loading, setLoading] = useState(true);

  const load = async () => {
    const next = await adminRequest<WebSearchSettings>('GET', '/api/plugins/web-search/settings');
    setSettings(next);
  };

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    load()
      .catch((error) => {
        if (!cancelled) feedback.reportError(adminErrorMessage(error));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const toggle = async (id: WebSearchEngineId) => {
    if (!settings) return;
    const engines = { ...settings.engines, [id]: !settings.engines[id] };
    const updated = await feedback.run(
      '网页搜索设置已更新。',
      () => adminRequest<WebSearchSettings>(
        'PATCH',
        '/api/plugins/web-search/settings',
        { expectedRevision: settings.revision, engines },
      ),
    );
    if (updated) setSettings(updated);
  };

  const enabledCount = settings
    ? searchEngines.filter((engine) => settings.engines[engine.id]).length
    : 0;

  return (
    <SettingsSection
      title="网页搜索"
      description="控制 web.search 可使用的搜索引擎。"
      meta={<span className="settings-count">{enabledCount}/{searchEngines.length}</span>}
    >
      <AdminFeedback state={feedback} />
      {loading ? <SettingsLoading /> : null}
      {settings ? (
        <div className="settings-toggle-list">
          {searchEngines.map((engine) => (
            <div className="settings-toggle-row" key={engine.id}>
              <div className="settings-toggle-copy">
                <strong>{engine.label}</strong>
                <small>{engine.description}</small>
              </div>
              <label className="settings-switch">
                <input
                  type="checkbox"
                  checked={settings.engines[engine.id]}
                  disabled={feedback.busy}
                  aria-label={`启用 ${engine.label}`}
                  onChange={() => { void toggle(engine.id); }}
                />
                <span className="settings-switch-track" aria-hidden="true">
                  <span className="settings-switch-thumb" />
                </span>
              </label>
            </div>
          ))}
        </div>
      ) : null}
    </SettingsSection>
  );
}
