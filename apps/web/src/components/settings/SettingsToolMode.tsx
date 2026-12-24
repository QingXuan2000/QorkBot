import { useEffect, useState } from 'react';
import { adminErrorMessage, adminRequest } from '../../lib/admin';
import { AdminFeedback, SettingsLoading, useAdminAction } from './shared';
import { SettingsSection } from './SettingsSection';

const modes = [
  { id: 'disabled', label: '禁用工具', description: '关闭 Agent 工具调用。' },
  { id: 'sandboxed_read', label: '沙箱只读', description: '读取、查找和搜索文件；终端工作区只读。' },
  { id: 'sandboxed_mutation', label: '沙箱读写', description: '支持写入和编辑；需要隔离与工作区配额检查通过。' },
  { id: 'mock', label: '模拟工具（开发）', description: '旧开发模式，不提供原生文件工具。' },
] as const;
type Mode = typeof modes[number]['id'];
interface ToolModeSettings {
  configuredMode: Mode;
  effectiveMode: Mode;
  revision: string;
  restartRequired: boolean;
}

export function SettingsToolMode() {
  const feedback = useAdminAction();
  const [settings, setSettings] = useState<ToolModeSettings>();
  const [mode, setMode] = useState<Mode>('sandboxed_read');
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    adminRequest<ToolModeSettings>('GET', '/api/settings/tool-mode')
      .then((value) => { if (!cancelled) { setSettings(value); setMode(value.configuredMode); } })
      .catch((error) => { if (!cancelled) feedback.reportError(adminErrorMessage(error)); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <SettingsSection title="Gateway 工具模式" description="设置 Gateway 的工具能力上限。各 Bot 的权限规则继续独立生效。">
      {loading ? <SettingsLoading /> : null}
      {settings ? (
        <form className="settings-form-grid tool-mode-form" onSubmit={(event) => {
          event.preventDefault();
          if (!settings) return;
          void feedback.run('配置已保存。', async () => {
            const next = await adminRequest<ToolModeSettings>('PATCH', '/api/settings/tool-mode', {
              mode, expectedRevision: settings.revision,
            });
            setSettings(next);
            setMode(next.configuredMode);
          });
        }}>
          <fieldset className="tool-mode-options">
            <legend>工具模式</legend>
            {modes.filter(entry => entry.id !== 'mock' || settings.configuredMode === 'mock').map(entry => (
              <label className={mode === entry.id ? 'tool-mode-option selected' : 'tool-mode-option'} key={entry.id}>
                <input type="radio" name="gateway-tool-mode" value={entry.id} checked={mode === entry.id}
                  onChange={() => setMode(entry.id)} disabled={feedback.busy} />
                <span className="tool-mode-copy"><strong>{entry.label}</strong><small>{entry.description}</small></span>
                {settings.effectiveMode === entry.id && <span className="tool-mode-badge">运行中</span>}
              </label>
            ))}
          </fieldset>
          {!settings.restartRequired && settings.configuredMode !== settings.effectiveMode && <p className="field-hint tool-mode-notice">
            已配置 {modes.find(entry => entry.id === settings.configuredMode)?.label}，当前使用 {modes.find(entry => entry.id === settings.effectiveMode)?.label}。请检查隔离与工作区配额。
          </p>}
          {settings.restartRequired ? <p className="field-hint tool-mode-notice">配置已保存，重启 Gateway 后生效。</p> : null}
          <div className="settings-form-actions">
            <span />
            <button className="button button-primary button-sm" type="submit" disabled={feedback.busy || mode === settings.configuredMode}>
              保存模式
            </button>
          </div>
        </form>
      ) : null}
      <div className="tool-mode-feedback"><AdminFeedback state={feedback} /></div>
    </SettingsSection>
  );
}
