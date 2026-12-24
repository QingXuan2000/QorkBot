import { useFeedback } from '../FeedbackProvider';
import { useEffect, useState } from 'react';
import { Plus, Save, Trash2 } from 'lucide-react';
import { adminErrorMessage, adminRequest } from '../../lib/admin';
import {
  AdminFeedback,
  SettingsEmpty,
  SettingsLoading,
  parseJsonObject,
  useAdminAction,
  valueText,
} from './shared';
import { SettingsDisclosure, SettingsSection } from './SettingsSection';

interface LogicalModel {
  id: string;
  displayName: string;
  enabled: boolean;
  requiredCapabilities: string[];
}

interface Channel {
  id: string;
  name: string;
  protocol: string;
  enabled: boolean;
  priority: number;
  weight: number;
  timeoutMs: number;
  maxConcurrentRequests: number | null;
  currentRevision: number;
  credentialRef: string | null;
  adapterConfig: Record<string, unknown>;
  retryPolicy: Record<string, unknown>;
  healthState?: string;
  consecutiveFailures?: number;
  cooldownUntil?: number | null;
}

interface ChannelModel {
  id: string;
  channelId: string;
  logicalModelId: string;
  upstreamModelId: string;
  enabled: boolean;
  priority: number;
  weight: number;
  capabilities: {
    supported: string[];
    contextWindow?: number;
    maxOutputTokens?: number;
  };
}

interface RoutingPolicy {
  logicalModelId: string;
  strategy: 'fixed' | 'priority' | 'weighted';
  maxAttempts: number;
  preserveAffinity: boolean;
  allowFailover: boolean;
  allowCrossProviderFailover: boolean;
  fixedChannelId?: string;
}

const capabilities = [
  ['text', '文本'],
  ['tools', '工具'],
  ['vision', '视觉'],
  ['json', 'JSON'],
  ['streaming', '流式'],
  ['reasoning', '推理'],
] as const;

const protocols = [
  ['mock', 'Mock'],
  ['openai-responses', 'OpenAI Responses'],
  ['openai-chat', 'OpenAI Chat'],
  ['anthropic-messages', 'Anthropic Messages'],
  ['google-generate-content', 'Google Generate Content'],
] as const;

function toggleCapability(current: string[], capability: string): string[] {
  return current.includes(capability)
    ? current.filter((item) => item !== capability)
    : [...current, capability];
}

function numberValue(value: string, label: string, minimum = 0): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum) {
    throw new Error(`${label}必须是不小于 ${minimum} 的整数。`);
  }
  return parsed;
}

export function SettingsModels() {
  const { confirm } = useFeedback();
  const feedback = useAdminAction();
  const [loading, setLoading] = useState(true);
  const [logicalModels, setLogicalModels] = useState<LogicalModel[]>([]);
  const [modelQuery, setModelQuery] = useState('');
  const [showAllModels, setShowAllModels] = useState(false);
  const [channels, setChannels] = useState<Channel[]>([]);
  const [channelModels, setChannelModels] = useState<ChannelModel[]>([]);
  const [budget, setBudget] = useState<unknown>(null);
  const [routingModelId, setRoutingModelId] = useState('');
  const [routing, setRouting] = useState<RoutingPolicy>();
  const [routingStrategy, setRoutingStrategy] = useState<RoutingPolicy['strategy']>('priority');
  const [routingAttempts, setRoutingAttempts] = useState('1');
  const [routingAffinity, setRoutingAffinity] = useState(true);
  const [routingFailover, setRoutingFailover] = useState(false);
  const [routingCrossProvider, setRoutingCrossProvider] = useState(false);
  const [routingFixedChannel, setRoutingFixedChannel] = useState('');
  const [pricingModelId, setPricingModelId] = useState('');
  const [pricing, setPricing] = useState<unknown[]>([]);

  const [logicalId, setLogicalId] = useState('');
  const [logicalName, setLogicalName] = useState('');
  const [logicalEnabled, setLogicalEnabled] = useState(true);
  const [logicalCapabilities, setLogicalCapabilities] = useState<string[]>(['text', 'tools']);

  const [channelId, setChannelId] = useState('');
  const [channelName, setChannelName] = useState('');
  const [channelProtocol, setChannelProtocol] = useState('openai-chat');
  const [channelEnabled, setChannelEnabled] = useState(true);
  const [channelPriority, setChannelPriority] = useState('100');
  const [channelWeight, setChannelWeight] = useState('1');
  const [channelTimeout, setChannelTimeout] = useState('60000');
  const [channelConcurrency, setChannelConcurrency] = useState('');
  const [channelCredential, setChannelCredential] = useState('');
  const [channelAdapterConfig, setChannelAdapterConfig] = useState('{}');
  const [channelRetryPolicy, setChannelRetryPolicy] = useState('{}');

  const [mappingId, setMappingId] = useState('');
  const [mappingChannel, setMappingChannel] = useState('');
  const [mappingModel, setMappingModel] = useState('');
  const [mappingUpstream, setMappingUpstream] = useState('');
  const [mappingEnabled, setMappingEnabled] = useState(true);
  const [mappingPriority, setMappingPriority] = useState('100');
  const [mappingWeight, setMappingWeight] = useState('1');
  const [mappingCapabilities, setMappingCapabilities] = useState<string[]>(['text', 'tools']);
  const [mappingContextWindow, setMappingContextWindow] = useState('');
  const [mappingMaxOutput, setMappingMaxOutput] = useState('');

  const [priceCurrency, setPriceCurrency] = useState('USD');
  const [priceInput, setPriceInput] = useState('0');
  const [priceOutput, setPriceOutput] = useState('0');
  const [priceCachedInput, setPriceCachedInput] = useState('');
  const [priceEffectiveAt, setPriceEffectiveAt] = useState('');

  const refresh = async () => {
    const [nextModels, nextChannels, nextMappings, nextBudget] = await Promise.all([
      adminRequest<LogicalModel[]>('GET', '/api/model-gateway/logical-models'),
      adminRequest<Channel[]>('GET', '/api/model-gateway/channels'),
      adminRequest<ChannelModel[]>('GET', '/api/model-gateway/channel-models'),
      adminRequest<unknown>('GET', '/api/model-gateway/budget'),
    ]);
    setLogicalModels(nextModels);
    setChannels(nextChannels);
    setChannelModels(nextMappings);
    setBudget(nextBudget);
    setRoutingModelId((current) => (
      nextModels.some((model) => model.id === current) ? current : nextModels[0]?.id ?? ''
    ));
    setMappingChannel((current) => (
      nextChannels.some((channel) => channel.id === current) ? current : nextChannels[0]?.id ?? ''
    ));
    setMappingModel((current) => (
      nextModels.some((model) => model.id === current) ? current : nextModels[0]?.id ?? ''
    ));
    setPricingModelId((current) => (
      nextMappings.some((mapping) => mapping.id === current) ? current : nextMappings[0]?.id ?? ''
    ));
  };

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    refresh()
      .catch((error) => {
        if (!cancelled) feedback.reportError(adminErrorMessage(error));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => { cancelled = true; };
    // The panel is mounted per settings session; refresh once on mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!routingModelId) {
      setRouting(undefined);
      return;
    }
    let cancelled = false;
    adminRequest<RoutingPolicy>(
      'GET',
      `/api/model-gateway/logical-models/${encodeURIComponent(routingModelId)}/routing`,
    ).then((policy) => {
      if (cancelled) return;
      setRouting(policy);
      setRoutingStrategy(policy.strategy);
      setRoutingAttempts(String(policy.maxAttempts));
      setRoutingAffinity(policy.preserveAffinity);
      setRoutingFailover(policy.allowFailover);
      setRoutingCrossProvider(policy.allowCrossProviderFailover);
      setRoutingFixedChannel(policy.fixedChannelId ?? '');
    }).catch((error) => {
      if (!cancelled) {
        setRouting(undefined);
        feedback.reportError(adminErrorMessage(error));
      }
    });
    return () => { cancelled = true; };
    // feedback is intentionally not a dependency: state changes must not refetch the policy.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [routingModelId]);

  useEffect(() => {
    if (!pricingModelId) {
      setPricing([]);
      return;
    }
    let cancelled = false;
    adminRequest<unknown[]>(
      'GET',
      `/api/model-gateway/channel-models/${encodeURIComponent(pricingModelId)}/pricing`,
    ).then((items) => {
      if (!cancelled) setPricing(items);
    }).catch((error) => {
      if (!cancelled) feedback.reportError(adminErrorMessage(error));
    });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pricingModelId]);

  return (
    <div className="settings-panel-stack">
      <AdminFeedback state={feedback} />
      {loading ? <SettingsLoading /> : null}

      <SettingsSection
        title="逻辑模型"
        description="对客户端暴露的模型名称与能力。"
        meta={<span className="settings-count">{logicalModels.length}</span>}
      >
        {logicalModels.length > 8 ? (
          <label className="field settings-model-search">
            <input aria-label="搜索逻辑模型" placeholder="搜索模型名称或 ID" value={modelQuery}
              onChange={(event) => setModelQuery(event.target.value)} />
          </label>
        ) : null}
        {logicalModels.length ? (
          <div className="settings-resource-list">
            {logicalModels.filter((model) =>
              (model.displayName + ' ' + model.id).toLowerCase().includes(modelQuery.trim().toLowerCase())
            ).slice(0, showAllModels || modelQuery.trim() ? undefined : 8).map((model) => (
              <div className="settings-resource-row" key={model.id}>
                <div>
                  <strong>{model.displayName || model.id}</strong>
                  <small>{model.id} · {(model.requiredCapabilities ?? []).join(', ') || '无能力要求'}</small>
                </div>
                <span className="settings-status-pill" data-tone={model.enabled ? 'ok' : 'muted'}>
                  {model.enabled ? '启用' : '停用'}
                </span>
                <button
                  className="settings-icon-action danger-text"
                  type="button"
                  aria-label={`删除模型 ${model.id}`}
                  disabled={feedback.busy}
                  onClick={async () => {
                    if (!await confirm(`删除逻辑模型 ${model.id}？正在使用的模型会被 Gateway 拒绝。`)) return;
                    void feedback.run('逻辑模型已删除。', async () => {
                      await adminRequest('DELETE', `/api/model-gateway/logical-models/${encodeURIComponent(model.id)}`);
                      await refresh();
                    });
                  }}
                >
                  <Trash2 size={14} />
                </button>
              </div>
            ))}
          </div>
        ) : !loading ? <SettingsEmpty>还没有逻辑模型。</SettingsEmpty> : null}
        {logicalModels.length > 8 && !modelQuery.trim() ? (
          <button className="button button-quiet button-sm settings-show-more" type="button"
            onClick={() => setShowAllModels(!showAllModels)}>
            {showAllModels ? '收起模型列表' : '显示全部模型'}
          </button>
        ) : null}
        {modelQuery.trim() && !logicalModels.some((model) =>
          (model.displayName + ' ' + model.id).toLowerCase().includes(modelQuery.trim().toLowerCase())
        ) ? <SettingsEmpty>没有匹配的模型。</SettingsEmpty> : null}

        <details className="settings-disclosure">
          <summary><Plus size={14} />新增逻辑模型</summary>
          <form
            className="settings-form-grid"
            onSubmit={async (event) => {
              event.preventDefault();
              void feedback.run('逻辑模型已创建。', async () => {
                if (!logicalId.trim() || !logicalName.trim()) throw new Error('模型 ID 和显示名称不能为空。');
                await adminRequest('POST', '/api/model-gateway/logical-models', {
                  id: logicalId.trim(),
                  displayName: logicalName.trim(),
                  requiredCapabilities: logicalCapabilities,
                  enabled: logicalEnabled,
                });
                setLogicalId('');
                setLogicalName('');
                await refresh();
              });
            }}
          >
            <div className="form-grid form-grid-two">
              <label className="field">
                <span className="field-label">模型 ID</span>
                <input value={logicalId} onChange={(event) => setLogicalId(event.target.value)} placeholder="provider/model" />
              </label>
              <label className="field">
                <span className="field-label">显示名称</span>
                <input value={logicalName} onChange={(event) => setLogicalName(event.target.value)} placeholder="日常对话" />
              </label>
            </div>
            <CapabilityPicker value={logicalCapabilities} onChange={setLogicalCapabilities} />
            <label className="settings-checkbox">
              <input type="checkbox" checked={logicalEnabled} onChange={(event) => setLogicalEnabled(event.target.checked)} />
              <span>创建后立即启用</span>
            </label>
            <div className="settings-form-actions">
              <span />
              <button className="button button-primary button-sm" type="submit" disabled={feedback.busy}>
                <Plus size={14} />创建模型
              </button>
            </div>
          </form>
        </details>
      </SettingsSection>

      <SettingsSection
        title="上游渠道"
        description="端点、凭据、并发与重试。"
        meta={<span className="settings-count">{channels.length}</span>}
      >
        <div className="settings-resource-list">
          {channels.map((channel) => (
            <div className="settings-resource-row" key={channel.id}>
              <div>
                <strong>{channel.name}</strong>
                <small>
                  {channel.id} · {channel.protocol} · 优先级 {channel.priority} · 权重 {channel.weight}
                  {channel.credentialRef ? ` · ${channel.credentialRef}` : ''}
                </small>
              </div>
              <span className="settings-status-pill" data-tone={channel.enabled ? 'ok' : 'muted'}>
                {channel.healthState ?? (channel.enabled ? '启用' : '停用')}
              </span>
              <button
                className="settings-icon-action danger-text"
                type="button"
                aria-label={`删除渠道 ${channel.id}`}
                disabled={feedback.busy}
                onClick={async () => {
                  if (!await confirm(`删除上游渠道 ${channel.id}？仅由该渠道承载且未被 Bot 使用的逻辑模型将一并删除。`)) return;
                  void feedback.run('上游渠道已删除，独占逻辑模型已清理。', async () => {
                    await adminRequest(
                      'DELETE',
                      `/api/model-gateway/channels/${encodeURIComponent(channel.id)}`,
                      { expectedRevision: channel.currentRevision },
                    );
                    await refresh();
                  });
                }}
              >
                <Trash2 size={14} />
              </button>
            </div>
          ))}
          {!channels.length && !loading ? <SettingsEmpty>还没有上游渠道。</SettingsEmpty> : null}
        </div>

        <details className="settings-disclosure">
          <summary><Plus size={14} />新增上游渠道</summary>
          <form
            className="settings-form-grid"
            onSubmit={async (event) => {
              event.preventDefault();
              void feedback.run('上游渠道已创建。', async () => {
                if (!channelId.trim() || !channelName.trim()) throw new Error('渠道 ID 和名称不能为空。');
                const body: Record<string, unknown> = {
                  id: channelId.trim(),
                  name: channelName.trim(),
                  protocol: channelProtocol,
                  enabled: channelEnabled,
                  priority: numberValue(channelPriority, '优先级'),
                  weight: numberValue(channelWeight, '权重', 1),
                  timeoutMs: numberValue(channelTimeout, '超时', 1),
                  adapterConfig: parseJsonObject(channelAdapterConfig, '适配器配置', true),
                  retryPolicy: parseJsonObject(channelRetryPolicy, '重试策略', true),
                };
                if (channelCredential.trim()) body.credentialRef = channelCredential.trim();
                if (channelConcurrency.trim()) {
                  body.maxConcurrentRequests = numberValue(channelConcurrency, '最大并发', 1);
                }
                await adminRequest('POST', '/api/model-gateway/channels', body);
                setChannelId('');
                setChannelName('');
                await refresh();
              });
            }}
          >
            <div className="form-grid form-grid-two">
              <label className="field">
                <span className="field-label">渠道 ID</span>
                <input value={channelId} onChange={(event) => setChannelId(event.target.value)} placeholder="openai-main" />
              </label>
              <label className="field">
                <span className="field-label">名称</span>
                <input value={channelName} onChange={(event) => setChannelName(event.target.value)} placeholder="OpenAI 主渠道" />
              </label>
              <label className="field">
                <span className="field-label">协议</span>
                <select value={channelProtocol} onChange={(event) => setChannelProtocol(event.target.value)}>
                  {protocols.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                </select>
              </label>
              <label className="field">
                <span className="field-label">凭据引用</span>
                <input value={channelCredential} onChange={(event) => setChannelCredential(event.target.value)} placeholder="openai.main.OPENAI_API_KEY" />
              </label>
            </div>
            <div className="settings-number-grid">
              <label className="field">
                <span className="field-label">优先级</span>
                <input type="number" min="0" value={channelPriority} onChange={(event) => setChannelPriority(event.target.value)} />
              </label>
              <label className="field">
                <span className="field-label">权重</span>
                <input type="number" min="1" value={channelWeight} onChange={(event) => setChannelWeight(event.target.value)} />
              </label>
              <label className="field">
                <span className="field-label">超时（毫秒）</span>
                <input type="number" min="1" value={channelTimeout} onChange={(event) => setChannelTimeout(event.target.value)} />
              </label>
              <label className="field">
                <span className="field-label">最大并发</span>
                <input type="number" min="1" value={channelConcurrency} onChange={(event) => setChannelConcurrency(event.target.value)} placeholder="不限" />
              </label>
            </div>
            <div className="form-grid form-grid-two">
              <label className="field">
                <span className="field-label">适配器配置 JSON</span>
                <textarea rows={3} value={channelAdapterConfig} onChange={(event) => setChannelAdapterConfig(event.target.value)} spellCheck={false} />
              </label>
              <label className="field">
                <span className="field-label">重试策略 JSON</span>
                <textarea rows={3} value={channelRetryPolicy} onChange={(event) => setChannelRetryPolicy(event.target.value)} spellCheck={false} />
              </label>
            </div>
            <label className="settings-checkbox">
              <input type="checkbox" checked={channelEnabled} onChange={(event) => setChannelEnabled(event.target.checked)} />
              <span>启用渠道</span>
            </label>
            <div className="settings-form-actions">
              <span />
              <button className="button button-primary button-sm" type="submit" disabled={feedback.busy}>
                <Plus size={14} />创建渠道
              </button>
            </div>
          </form>
        </details>
      </SettingsSection>

      <SettingsDisclosure
        title="渠道模型映射"
        description="逻辑模型到上游模型 ID 的映射。"
        meta={<span className="settings-count">{channelModels.length}</span>}
      >
        <div className="settings-resource-list">
          {channelModels.map((mapping) => (
            <div className="settings-resource-row" key={mapping.id}>
              <div>
                <strong>{mapping.logicalModelId} → {mapping.upstreamModelId}</strong>
                <small>{mapping.id} · 渠道 {mapping.channelId} · 优先级 {mapping.priority} · 权重 {mapping.weight}</small>
              </div>
              <span className="settings-status-pill" data-tone={mapping.enabled ? 'ok' : 'muted'}>
                {mapping.enabled ? '启用' : '停用'}
              </span>
              <button
                className="settings-icon-action danger-text"
                type="button"
                aria-label={`删除映射 ${mapping.id}`}
                disabled={feedback.busy}
                onClick={async () => {
                  if (!await confirm(`删除映射 ${mapping.id}？`)) return;
                  void feedback.run('渠道模型映射已删除。', async () => {
                    await adminRequest('DELETE', `/api/model-gateway/channel-models/${encodeURIComponent(mapping.id)}`);
                    await refresh();
                  });
                }}
              >
                <Trash2 size={14} />
              </button>
            </div>
          ))}
          {!channelModels.length && !loading ? <SettingsEmpty>还没有渠道模型映射。</SettingsEmpty> : null}
        </div>

        <details className="settings-disclosure">
          <summary><Plus size={14} />新增渠道模型映射</summary>
          <form
            className="settings-form-grid"
            onSubmit={async (event) => {
              event.preventDefault();
              void feedback.run('渠道模型映射已创建。', async () => {
                if (!mappingChannel || !mappingModel || !mappingUpstream.trim()) {
                  throw new Error('请选择渠道、逻辑模型并填写上游模型 ID。');
                }
                const supported: Record<string, unknown> = {
                  supported: mappingCapabilities,
                };
                if (mappingContextWindow.trim()) {
                  supported.contextWindow = numberValue(mappingContextWindow, '上下文窗口', 1);
                }
                if (mappingMaxOutput.trim()) {
                  supported.maxOutputTokens = numberValue(mappingMaxOutput, '最大输出 Token', 1);
                }
                await adminRequest('POST', '/api/model-gateway/channel-models', {
                  ...(mappingId.trim() ? { id: mappingId.trim() } : {}),
                  channelId: mappingChannel,
                  logicalModelId: mappingModel,
                  upstreamModelId: mappingUpstream.trim(),
                  enabled: mappingEnabled,
                  priority: numberValue(mappingPriority, '优先级'),
                  weight: numberValue(mappingWeight, '权重', 1),
                  capabilities: supported,
                });
                setMappingId('');
                setMappingUpstream('');
                await refresh();
              });
            }}
          >
            <div className="form-grid form-grid-two">
              <label className="field">
                <span className="field-label">映射 ID<span className="field-optional">可选</span></span>
                <input value={mappingId} onChange={(event) => setMappingId(event.target.value)} placeholder="自动生成" />
              </label>
              <label className="field">
                <span className="field-label">上游模型 ID</span>
                <input value={mappingUpstream} onChange={(event) => setMappingUpstream(event.target.value)} placeholder="gpt-5" />
              </label>
              <label className="field">
                <span className="field-label">上游渠道</span>
                <select value={mappingChannel} onChange={(event) => setMappingChannel(event.target.value)}>
                  <option value="">请选择渠道</option>
                  {channels.map((channel) => <option key={channel.id} value={channel.id}>{channel.name} ({channel.id})</option>)}
                </select>
              </label>
              <label className="field">
                <span className="field-label">逻辑模型</span>
                <select value={mappingModel} onChange={(event) => setMappingModel(event.target.value)}>
                  <option value="">请选择模型</option>
                  {logicalModels.map((model) => <option key={model.id} value={model.id}>{model.displayName || model.id}</option>)}
                </select>
              </label>
            </div>
            <CapabilityPicker value={mappingCapabilities} onChange={setMappingCapabilities} />
            <div className="settings-number-grid">
              <label className="field">
                <span className="field-label">优先级</span>
                <input type="number" min="0" value={mappingPriority} onChange={(event) => setMappingPriority(event.target.value)} />
              </label>
              <label className="field">
                <span className="field-label">权重</span>
                <input type="number" min="1" value={mappingWeight} onChange={(event) => setMappingWeight(event.target.value)} />
              </label>
              <label className="field">
                <span className="field-label">上下文窗口</span>
                <input type="number" min="1" value={mappingContextWindow} onChange={(event) => setMappingContextWindow(event.target.value)} placeholder="可选" />
              </label>
              <label className="field">
                <span className="field-label">最大输出</span>
                <input type="number" min="1" value={mappingMaxOutput} onChange={(event) => setMappingMaxOutput(event.target.value)} placeholder="可选" />
              </label>
            </div>
            <label className="settings-checkbox">
              <input type="checkbox" checked={mappingEnabled} onChange={(event) => setMappingEnabled(event.target.checked)} />
              <span>启用映射</span>
            </label>
            <div className="settings-form-actions">
              <span />
              <button className="button button-primary button-sm" type="submit" disabled={feedback.busy}>
                <Plus size={14} />创建映射
              </button>
            </div>
          </form>
        </details>
      </SettingsDisclosure>

      <SettingsDisclosure
        title="路由策略"
        description="渠道选择与故障转移。"
        meta={routing ? <span className="settings-status-pill" data-tone="ok">{routing.strategy}</span> : null}
      >
        {logicalModels.length ? (
          <form
            className="settings-form-grid"
            onSubmit={async (event) => {
              event.preventDefault();
              void feedback.run('路由策略已保存。', async () => {
                if (!routingModelId) throw new Error('请选择逻辑模型。');
                if (routingStrategy === 'fixed' && !routingFixedChannel) throw new Error('固定路由必须选择渠道。');
                const payload: Record<string, unknown> = {
                  strategy: routingStrategy,
                  maxAttempts: numberValue(routingAttempts, '最大尝试次数', 1),
                  preserveAffinity: routingAffinity,
                  allowFailover: routingStrategy === 'fixed' ? false : routingFailover,
                  allowCrossProviderFailover: routingStrategy === 'fixed' ? false : routingFailover && routingCrossProvider,
                };
                if (routingStrategy === 'fixed') payload.fixedChannelId = routingFixedChannel;
                const next = await adminRequest<RoutingPolicy>(
                  'PUT',
                  `/api/model-gateway/logical-models/${encodeURIComponent(routingModelId)}/routing`,
                  payload,
                );
                setRouting(next);
              });
            }}
          >
            <div className="form-grid form-grid-two">
              <label className="field">
                <span className="field-label">逻辑模型</span>
                <select value={routingModelId} onChange={(event) => setRoutingModelId(event.target.value)}>
                  {logicalModels.map((model) => <option key={model.id} value={model.id}>{model.displayName || model.id}</option>)}
                </select>
              </label>
              <label className="field">
                <span className="field-label">策略</span>
                <select
                  value={routingStrategy}
                  onChange={(event) => setRoutingStrategy(event.target.value as RoutingPolicy['strategy'])}
                >
                  <option value="priority">按优先级</option>
                  <option value="weighted">按权重</option>
                  <option value="fixed">固定渠道</option>
                </select>
              </label>
              {routingStrategy === 'fixed' ? (
                <label className="field">
                  <span className="field-label">固定渠道</span>
                  <select value={routingFixedChannel} onChange={(event) => setRoutingFixedChannel(event.target.value)}>
                    <option value="">请选择渠道</option>
                    {channels.map((channel) => <option key={channel.id} value={channel.id}>{channel.name} ({channel.id})</option>)}
                  </select>
                </label>
              ) : null}
              <label className="field">
                <span className="field-label">最大尝试次数</span>
                <input type="number" min="1" value={routingAttempts} onChange={(event) => setRoutingAttempts(event.target.value)} />
              </label>
            </div>
            <div className="settings-checkbox-list">
              <label className="settings-checkbox">
                <input type="checkbox" checked={routingAffinity} onChange={(event) => setRoutingAffinity(event.target.checked)} />
                <span>保持亲和性</span>
              </label>
              <label className="settings-checkbox">
                <input
                  type="checkbox"
                  checked={routingFailover}
                  disabled={routingStrategy === 'fixed'}
                  onChange={(event) => {
                    setRoutingFailover(event.target.checked);
                    if (!event.target.checked) setRoutingCrossProvider(false);
                  }}
                />
                <span>允许故障转移</span>
              </label>
              <label className="settings-checkbox">
                <input
                  type="checkbox"
                  checked={routingCrossProvider}
                  disabled={routingStrategy === 'fixed' || !routingFailover}
                  onChange={(event) => setRoutingCrossProvider(event.target.checked)}
                />
                <span>允许跨提供商故障转移</span>
              </label>
            </div>
            <div className="settings-form-actions">
              <span />
              <button className="button button-primary button-sm" type="submit" disabled={feedback.busy || !routing}>
                <Save size={14} />保存路由
              </button>
            </div>
          </form>
        ) : <SettingsEmpty>先创建逻辑模型后才能配置路由。</SettingsEmpty>}
      </SettingsDisclosure>

      <SettingsDisclosure
        title="模型价格"
        description="每百万 Token 的输入与输出价格。"
        meta={<span className="settings-count">{pricing.length}</span>}
      >
        {channelModels.length ? (
          <>
            <label className="field">
              <span className="field-label">渠道模型</span>
              <select value={pricingModelId} onChange={(event) => setPricingModelId(event.target.value)}>
                {channelModels.map((mapping) => (
                  <option key={mapping.id} value={mapping.id}>
                    {mapping.logicalModelId} → {mapping.upstreamModelId} ({mapping.channelId})
                  </option>
                ))}
              </select>
            </label>
            {pricing.length ? (
              <div className="settings-resource-list">
                {pricing.map((item, index) => (
                  <div className="settings-resource-row" key={index}>
                    <div>
                      <strong>{valueText((item as Record<string, unknown>).currency)} · 输入 {valueText((item as Record<string, unknown>).inputMicrosPerMillion)} / 输出 {valueText((item as Record<string, unknown>).outputMicrosPerMillion)}</strong>
                      <small>生效时间 {valueText((item as Record<string, unknown>).effectiveAt)}</small>
                    </div>
                  </div>
                ))}
              </div>
            ) : <SettingsEmpty>尚未设置价格。</SettingsEmpty>}
            <details className="settings-disclosure">
              <summary><Plus size={14} />新增价格版本</summary>
              <form
                className="settings-form-grid"
                onSubmit={async (event) => {
                  event.preventDefault();
                  void feedback.run('模型价格已创建。', async () => {
                    if (!pricingModelId) throw new Error('请选择渠道模型。');
                    const payload: Record<string, unknown> = {
                      currency: priceCurrency.trim().toUpperCase(),
                      inputMicrosPerMillion: numberValue(priceInput, '输入价格'),
                      outputMicrosPerMillion: numberValue(priceOutput, '输出价格'),
                    };
                    if (priceCachedInput.trim()) {
                      payload.cachedInputMicrosPerMillion = numberValue(priceCachedInput, '缓存输入价格');
                    }
                    if (priceEffectiveAt) payload.effectiveAt = new Date(priceEffectiveAt).getTime();
                    await adminRequest(
                      'POST',
                      `/api/model-gateway/channel-models/${encodeURIComponent(pricingModelId)}/pricing`,
                      payload,
                    );
                    setPriceEffectiveAt('');
                    const next = await adminRequest<unknown[]>(
                      'GET',
                      `/api/model-gateway/channel-models/${encodeURIComponent(pricingModelId)}/pricing`,
                    );
                    setPricing(next);
                  });
                }}
              >
                <div className="settings-number-grid">
                  <label className="field">
                    <span className="field-label">币种</span>
                    <input value={priceCurrency} onChange={(event) => setPriceCurrency(event.target.value)} placeholder="USD" />
                  </label>
                  <label className="field">
                    <span className="field-label">输入微单位 / 百万 Token</span>
                    <input type="number" min="0" value={priceInput} onChange={(event) => setPriceInput(event.target.value)} />
                  </label>
                  <label className="field">
                    <span className="field-label">输出微单位 / 百万 Token</span>
                    <input type="number" min="0" value={priceOutput} onChange={(event) => setPriceOutput(event.target.value)} />
                  </label>
                  <label className="field">
                    <span className="field-label">缓存输入<span className="field-optional">可选</span></span>
                    <input type="number" min="0" value={priceCachedInput} onChange={(event) => setPriceCachedInput(event.target.value)} />
                  </label>
                  <label className="field">
                    <span className="field-label">生效时间<span className="field-optional">可选</span></span>
                    <input type="datetime-local" value={priceEffectiveAt} onChange={(event) => setPriceEffectiveAt(event.target.value)} />
                  </label>
                </div>
                <div className="settings-form-actions">
                  <span />
                  <button className="button button-primary button-sm" type="submit" disabled={feedback.busy}>
                    <Plus size={14} />保存价格版本
                  </button>
                </div>
              </form>
            </details>
          </>
        ) : <SettingsEmpty>创建渠道模型映射后才能设置价格。</SettingsEmpty>}
      </SettingsDisclosure>

      <SettingsDisclosure title="预算与预留" description="当前预算预留和已记录用量。">
        <pre className="settings-json-view">{budget ? JSON.stringify(budget, null, 2) : '暂无预算数据'}</pre>
      </SettingsDisclosure>
    </div>
  );
}

function CapabilityPicker({
  value,
  onChange,
}: {
  value: string[];
  onChange: (value: string[]) => void;
}) {
  return (
    <div className="settings-checkbox-list">
      {capabilities.map(([id, label]) => (
        <label className="settings-checkbox" key={id}>
          <input
            type="checkbox"
            checked={value.includes(id)}
            onChange={() => onChange(toggleCapability(value, id))}
          />
          <span>{label}</span>
        </label>
      ))}
    </div>
  );
}
