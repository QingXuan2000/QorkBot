import { useState } from 'react';
import { Play, ShieldAlert } from 'lucide-react';
import { adminRequest, type AdminMethod } from '../../lib/admin';
import { AdminFeedback, parseJsonObject, useAdminAction } from './shared';
import { SettingsDisclosure, SettingsSection } from './SettingsSection';

const presets: Array<{ label: string; method: AdminMethod; path: string }> = [
  { label: '运行状态', method: 'GET', path: '/api/ops/status' },
  { label: '模型用量', method: 'GET', path: '/api/model-gateway/usage?limit=20' },
  { label: '恢复检查', method: 'GET', path: '/api/ops/recovery/reviews' },
  { label: '待恢复 Runs', method: 'GET', path: '/api/ops/restore/runs' },
  { label: 'Receipt Spool', method: 'GET', path: '/api/ops/receipt-spool/unresolved-final' },
];

export function SettingsAdvanced() {
  const feedback = useAdminAction();
  const [method, setMethod] = useState<AdminMethod>('GET');
  const [path, setPath] = useState('/api/ops/status');
  const [body, setBody] = useState('{}');
  const [result, setResult] = useState<unknown>();

  return (
    <div className="settings-panel-stack">
      <SettingsDisclosure
        title="高级 Admin API"
        description="直接调用本地 Admin API，处理恢复、对账和保留策略等高级操作。"
      >
        <div className="dialog-note settings-warning-note">
          <ShieldAlert size={17} />
          <p>直接调用本地 Admin Socket；部分操作要求 Gateway 处于 paused，执行前请确认参数。</p>
        </div>
        <div className="settings-preset-list">
          {presets.map((preset) => (
            <button
              key={preset.path}
              className="button button-quiet button-sm"
              type="button"
              onClick={() => {
                setMethod(preset.method);
                setPath(preset.path);
                setBody('{}');
              }}
            >
              {preset.label}
            </button>
          ))}
        </div>

        <form
          className="settings-form-grid"
          onSubmit={(event) => {
            event.preventDefault();
            void feedback.run('Admin API 请求成功。', async () => {
              const normalizedPath = path.trim();
              if (!normalizedPath.startsWith('/api/')) throw new Error('路径必须以 /api/ 开头。');
              const payload = method === 'GET' ? undefined : parseJsonObject(body, '请求体', true);
              const next = await adminRequest<unknown>(method, normalizedPath, payload);
              setResult(next);
            });
          }}
        >
          <div className="settings-request-line">
            <label className="field settings-method-field">
              <span className="field-label">方法</span>
              <select value={method} onChange={(event) => setMethod(event.target.value as AdminMethod)}>
                <option value="GET">GET</option>
                <option value="POST">POST</option>
                <option value="PUT">PUT</option>
                <option value="PATCH">PATCH</option>
                <option value="DELETE">DELETE</option>
              </select>
            </label>
            <label className="field">
              <span className="field-label">Path 与查询参数</span>
              <input
                value={path}
                onChange={(event) => setPath(event.target.value)}
                placeholder="/api/model-gateway/usage?limit=20"
                spellCheck={false}
              />
            </label>
          </div>
          {method !== 'GET' ? (
            <label className="field">
              <span className="field-label">JSON 请求体</span>
              <textarea
                className="settings-code-input"
                rows={8}
                value={body}
                onChange={(event) => setBody(event.target.value)}
                spellCheck={false}
              />
            </label>
          ) : null}
          <AdminFeedback state={feedback} />
          <div className="settings-form-actions">
            <span />
            <button className="button button-primary button-sm" type="submit" disabled={feedback.busy}>
              <Play size={14} />{feedback.busy ? '正在请求…' : '发送请求'}
            </button>
          </div>
        </form>

        <SettingsSection title="响应" description="只读 JSON 返回值。">
          <pre className="settings-json-view settings-response-view">
            {result === undefined ? '尚未发送请求' : JSON.stringify(result, null, 2)}
          </pre>
        </SettingsSection>
      </SettingsDisclosure>
    </div>
  );
}
