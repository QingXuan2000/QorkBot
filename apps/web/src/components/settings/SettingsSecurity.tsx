import { useFeedback } from '../FeedbackProvider';
import { useEffect, useState } from 'react';
import {
  Copy,
  KeyRound,
  Plus,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import { adminErrorMessage, adminRequest } from '../../lib/admin';
import {
  AdminFeedback,
  SettingsEmpty,
  SettingsLoading,
  formatEpoch,
  useAdminAction,
} from './shared';
import { SettingsDisclosure, SettingsRow, SettingsSection } from './SettingsSection';
import { SettingsToolMode } from './SettingsToolMode';

interface ApiKeyRecord {
  apiKeyId: string;
  principalId: string;
  name: string;
  scope: string;
  status: string;
  expiresAt: number | null;
  createdAt: number;
  revokedAt: number | null;
}

interface SecretRecord {
  id: string;
  name: string;
  provider: string;
  externalRef: string;
  status: string;
  updatedAt: number;
}

interface IssuedApiKey {
  apiKeyId: string;
  principalId: string;
  apiKey: string;
  expiresAt: number | null;
}

function scopeParts(scope: string): { roles: string[]; botIds: string[]; allBots: boolean } {
  try {
    const parsed = JSON.parse(scope) as { roles?: unknown; botIds?: unknown; allBots?: unknown };
    return {
      roles: Array.isArray(parsed.roles) ? parsed.roles.map(String) : [],
      botIds: Array.isArray(parsed.botIds) ? parsed.botIds.map(String) : [],
      allBots: parsed.allBots === true,
    };
  } catch {
    return { roles: [], botIds: [], allBots: false };
  }
}

export function SettingsSecurity() {
  const { confirm } = useFeedback();
  const feedback = useAdminAction();
  const [loading, setLoading] = useState(true);
  const [apiKeys, setApiKeys] = useState<ApiKeyRecord[]>([]);
  const [secrets, setSecrets] = useState<SecretRecord[]>([]);
  const [issuedKey, setIssuedKey] = useState<IssuedApiKey>();
  const [copied, setCopied] = useState(false);
  const [keyName, setKeyName] = useState('');
  const [keyClientRole, setKeyClientRole] = useState(true);
  const [keyApproverRole, setKeyApproverRole] = useState(true);
  const [keyAllBots, setKeyAllBots] = useState(true);
  const [keyBotIds, setKeyBotIds] = useState('');
  const [keyExpiresAt, setKeyExpiresAt] = useState('');
  const [secretName, setSecretName] = useState('');
  const [secretExternalRef, setSecretExternalRef] = useState('');

  const load = async () => {
    const [nextKeys, nextSecrets] = await Promise.all([
      adminRequest<ApiKeyRecord[]>('GET', '/api/api-keys'),
      adminRequest<SecretRecord[]>('GET', '/api/secrets'),
    ]);
    setApiKeys(nextKeys);
    setSecrets(nextSecrets);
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

  return (
    <div className="settings-panel-stack">
      <AdminFeedback state={feedback} />
      {loading ? <SettingsLoading /> : null}

      {issuedKey ? (
        <section className="settings-secret-reveal" role="status">
          <div>
            <strong>新 API Key 只显示这一次</strong>
            <p>关闭或刷新后无法再次读取，请立即保存到安全位置。</p>
          </div>
          <div className="settings-secret-value">
            <code>{issuedKey.apiKey}</code>
            <button
              className="button button-secondary button-sm"
              type="button"
              onClick={async () => {
                void navigator.clipboard.writeText(issuedKey.apiKey).then(() => setCopied(true));
              }}
            >
              <Copy size={14} />{copied ? '已复制' : '复制'}
            </button>
          </div>
        </section>
      ) : null}

      <SettingsSection
        title="API Keys"
        description="签发和撤销访问凭据。"
        meta={<span className="settings-count">{apiKeys.filter((item) => item.status === 'active').length}</span>}
      >
        {apiKeys.length ? (
          <div className="settings-resource-list">
            {apiKeys.map((apiKey) => {
              const scope = scopeParts(apiKey.scope);
              return (
                <div className="settings-resource-row" key={apiKey.apiKeyId}>
                  <div>
                    <strong>{apiKey.name}</strong>
                    <small>
                      {scope.roles.join(' + ') || '无角色'} · {scope.allBots ? '全部 Bot' : scope.botIds.join(', ') || '未绑定 Bot'}
                      {' · '}到期 {formatEpoch(apiKey.expiresAt)}
                    </small>
                  </div>
                  <span className="settings-status-pill" data-tone={apiKey.status === 'active' ? 'ok' : 'muted'}>
                    {apiKey.status}
                  </span>
                  <button
                    className="settings-icon-action danger-text"
                    type="button"
                    aria-label={`${apiKey.status === 'active' ? '撤销' : '删除'} API Key ${apiKey.name}`}
                    disabled={feedback.busy}
                    onClick={async () => {
                      if (apiKey.status !== 'active') {
                        if (!await confirm(`从列表删除已撤销的 API Key“${apiKey.name}”？`)) return;
                        void feedback.run('API Key 已删除。', async () => {
                          await adminRequest('DELETE', `/api/api-keys/${encodeURIComponent(apiKey.apiKeyId)}/remove`);
                          await load();
                        });
                        return;
                      }
                      if (!await confirm(`立即撤销 API Key“${apiKey.name}”？使用该 Key 的客户端会立即失去访问权。`)) return;
                      void feedback.run('API Key 已撤销。', async () => {
                        await adminRequest('DELETE', `/api/api-keys/${encodeURIComponent(apiKey.apiKeyId)}`);
                        await load();
                      });
                    }}
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              );
            })}
          </div>
        ) : !loading ? <SettingsEmpty>还没有 API Key。</SettingsEmpty> : null}

        <details className="settings-disclosure">
          <summary><Plus size={14} />签发新 API Key</summary>
          <form
            className="settings-form-grid"
            onSubmit={async (event) => {
              event.preventDefault();
              void feedback.run('API Key 已签发。', async () => {
                if (!keyName.trim()) throw new Error('Key 名称不能为空。');
                const roles = [
                  ...(keyClientRole ? ['client'] : []),
                  ...(keyApproverRole ? ['approver'] : []),
                ];
                if (!roles.length) throw new Error('至少选择一种角色。');
                const botIds = keyAllBots
                  ? []
                  : keyBotIds.split(/[\s,]+/).map((item) => item.trim()).filter(Boolean);
                if (!keyAllBots && !botIds.length) throw new Error('请选择全部 Bot，或填写至少一个 Bot ID。');
                const payload: Record<string, unknown> = {
                  name: keyName.trim(),
                  roles,
                  botIds,
                  allBots: keyAllBots,
                };
                if (keyExpiresAt) payload.expiresAt = new Date(keyExpiresAt).getTime();
                const result = await adminRequest<IssuedApiKey>('POST', '/api/api-keys', payload);
                setIssuedKey(result);
                setCopied(false);
                setKeyName('');
                await load();
              });
            }}
          >
            <div className="form-grid form-grid-two">
              <label className="field">
                <span className="field-label">名称</span>
                <input value={keyName} onChange={(event) => setKeyName(event.target.value)} placeholder="本地桌面客户端" />
              </label>
              <label className="field">
                <span className="field-label">到期时间<span className="field-optional">可选</span></span>
                <input type="datetime-local" value={keyExpiresAt} onChange={(event) => setKeyExpiresAt(event.target.value)} />
              </label>
            </div>
            <div className="settings-toggle-list">
              {[
                { title: 'Client', description: '读取和发送消息', checked: keyClientRole, change: setKeyClientRole },
                { title: 'Approver', description: '处理工具审批', checked: keyApproverRole, change: setKeyApproverRole },
                { title: '允许访问全部 Bot', description: '关闭后可指定 Bot IDs。', checked: keyAllBots,
                  change: (checked: boolean) => { setKeyAllBots(checked); if (checked) setKeyBotIds(''); } },
              ].map((option) => <SettingsRow key={option.title} title={option.title} description={option.description}>
                <label className="settings-switch">
                  <input type="checkbox" role="switch" aria-label={option.title} checked={option.checked}
                    onChange={(event) => option.change(event.target.checked)} />
                  <span className="settings-switch-track" aria-hidden="true"><span className="settings-switch-thumb" /></span>
                </label>
              </SettingsRow>)}
            </div>
            {!keyAllBots ? (
              <label className="field">
                <span className="field-label">Bot IDs</span>
                <input value={keyBotIds} onChange={(event) => setKeyBotIds(event.target.value)} placeholder="bot-id-1, bot-id-2" />
                <span className="field-help">使用逗号或空格分隔。</span>
              </label>
            ) : null}
            <div className="settings-form-actions">
              <span />
              <button className="button button-primary button-sm" type="submit" disabled={feedback.busy}>
                <KeyRound size={14} />签发 Key
              </button>
            </div>
          </form>
        </details>
      </SettingsSection>

      <SettingsDisclosure
        title="Secret 引用"
        description={<>仅保存 <code>env:VARIABLE_NAME</code> 环境变量引用。</>}
        meta={<span className="settings-count">{secrets.filter((item) => item.status === 'active').length}</span>}
      >
        {secrets.length ? (
          <div className="settings-resource-list">
            {secrets.map((secret) => (
              <div className="settings-resource-row" key={secret.id}>
                <div>
                  <strong>{secret.name}</strong>
                  <small>{secret.provider} · {secret.externalRef} · 更新 {formatEpoch(secret.updatedAt)}</small>
                </div>
                <span className="settings-status-pill" data-tone={secret.status === 'active' ? 'ok' : 'muted'}>
                  {secret.status}
                </span>
                <button
                  className="settings-icon-action danger-text"
                  type="button"
                  aria-label={`撤销 Secret ${secret.name}`}
                  disabled={feedback.busy || secret.status !== 'active'}
                  onClick={async () => {
                    if (!await confirm(`撤销 Secret 引用“${secret.name}”？使用它的模型渠道将无法解析凭据。`)) return;
                    void feedback.run('Secret 引用已撤销。', async () => {
                      await adminRequest('DELETE', `/api/secrets/${encodeURIComponent(secret.name)}`);
                      await load();
                    });
                  }}
                >
                  <Trash2 size={14} />
                </button>
              </div>
            ))}
          </div>
        ) : !loading ? <SettingsEmpty>还没有 Secret 引用。</SettingsEmpty> : null}

        <details className="settings-disclosure">
          <summary><Plus size={14} />新增或更新 Secret 引用</summary>
          <form
            className="settings-form-grid"
            onSubmit={async (event) => {
              event.preventDefault();
              void feedback.run('Secret 引用已保存。', async () => {
                const name = secretName.trim();
                const externalRef = secretExternalRef.trim();
                if (!name) throw new Error('Secret 名称不能为空。');
                if (!/^env:[A-Z][A-Z0-9_]{0,127}$/.test(externalRef)) {
                  throw new Error('外部引用必须采用 env:VARIABLE_NAME 格式。');
                }
                await adminRequest('PUT', `/api/secrets/${encodeURIComponent(name)}`, {
                  provider: 'env',
                  externalRef,
                });
                setSecretName('');
                setSecretExternalRef('');
                await load();
              });
            }}
          >
            <div className="dialog-note">
              <ShieldCheck size={17} />
              <p>这里只登记环境变量名。真实密钥应设置在 Gateway 进程环境中，而不是提交到这个表单。</p>
            </div>
            <div className="form-grid form-grid-two">
              <label className="field">
                <span className="field-label">引用名称</span>
                <input value={secretName} onChange={(event) => setSecretName(event.target.value)} placeholder="openai.main.OPENAI_API_KEY" />
              </label>
              <label className="field">
                <span className="field-label">外部引用</span>
                <input value={secretExternalRef} onChange={(event) => setSecretExternalRef(event.target.value)} placeholder="env:OPENAI_API_KEY" spellCheck={false} />
              </label>
            </div>
            <div className="settings-form-actions">
              <span />
              <button className="button button-primary button-sm" type="submit" disabled={feedback.busy}>
                <Plus size={14} />保存引用
              </button>
            </div>
          </form>
        </details>
      </SettingsDisclosure>
      <SettingsDisclosure title="工具能力" description="配置 Gateway 的工具能力上限。">
        <SettingsToolMode />
      </SettingsDisclosure>
    </div>
  );
}
