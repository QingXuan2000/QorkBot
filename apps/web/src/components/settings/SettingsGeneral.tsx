import type { ConnectionSettings, ThemePreference } from '../../types';
import { SettingsRow, SettingsSection } from './SettingsSection';
import { SettingsWebSearch } from './SettingsWebSearch';

interface SettingsGeneralProps {
  current: ConnectionSettings | undefined;
  preview: boolean;
  themePreference: ThemePreference;
  streamingOutput: boolean;
  onConnect: (settings: ConnectionSettings) => Promise<void>;
  onDisconnect: () => void;
  onThemeChange: (preference: ThemePreference) => void;
  onStreamingOutputChange: (enabled: boolean) => void;
}

const themes: Array<{ id: ThemePreference; label: string }> = [
  { id: 'light', label: '浅色' },
  { id: 'dark', label: '深色' },
  { id: 'system', label: '跟随系统' },
];

export function SettingsGeneral({
  preview,
  themePreference,
  streamingOutput,
  onThemeChange,
  onStreamingOutputChange,
}: SettingsGeneralProps) {
  return (
    <div className="settings-panel-stack">
      

      <SettingsSection title="偏好设置">
        <div className="settings-toggle-list">
          <SettingsRow title="主题">
            <select className="settings-inline-select" aria-label="主题" value={themePreference}
              onChange={(event) => onThemeChange(event.target.value as ThemePreference)}>
              {themes.map(theme => <option key={theme.id} value={theme.id}>{theme.label}</option>)}
            </select>
          </SettingsRow>
          <SettingsRow title="流式输出" description="逐步显示回复，关闭后等待完整回复。">
            <label className="settings-switch">
              <input type="checkbox" role="switch" checked={streamingOutput}
                aria-label="流式输出" onChange={(event) => onStreamingOutputChange(event.target.checked)} />
              <span className="settings-switch-track" aria-hidden="true"><span className="settings-switch-thumb" /></span>
            </label>
          </SettingsRow>
        </div>
      </SettingsSection>

      {preview ? null : <SettingsWebSearch />}

    </div>
  );
}
