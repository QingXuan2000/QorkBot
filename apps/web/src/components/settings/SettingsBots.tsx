import { useFeedback } from '../FeedbackProvider';
import { useEffect, useRef, useState } from 'react';
import { motion } from 'motion/react';
import {
  Activity,
  Bot as BotIcon,
  Settings2,
  ShieldCheck,
  SlidersHorizontal,
  Pencil,
  Pause,
  RotateCcw,
  Save,
  Trash2,
} from 'lucide-react';
import { adminErrorMessage, adminRequest } from '../../lib/admin';
import { normalizeBotAvatarColor } from '../../lib/avatar-color';
import type { PermissionToolDescriptor } from '../../lib/permission-profile';
import type { BotAvatarShape } from '../../types';
import { BotAvatar, botAvatarTypeFor } from '../BotAvatar';
import { PermissionProfileEditor } from './PermissionProfileEditor';
import { CreateBotDialog } from '../CreateBotDialog';
import { Spotlight } from '../Spotlight';
import { SettingsDisclosure, SettingsSection } from './SettingsSection';
import '../../styles/bot-settings.css';
import {
  AdminFeedback,
  SettingsEmpty,
  SettingsLoading,
  parseJsonObject,
  useAdminAction,
} from './shared';

interface AdminBot {
  id: string;
  name: string;
  lifecycleStatus: string;
  workspacePath: string;
  model: string;
  configRevision: number;
  contextVersion: number;
  historyRevision: number;
  soul?: string;
  avatarType?: BotAvatarShape;
  avatarColor?: string;
}

interface HeartbeatConfig {
  botId: string;
  enabled: boolean;
  revision: number;
  intervalMs: number;
  nextRunAt: number | null;
  instructionSource: 'system';
  lastRun?: {
    outcome: string;
    reason: string | null;
    completedAt: number | null;
  } | null;
}

interface PermissionProfile {
  profileId: string;
  version: number;
  profile: Record<string, unknown>;
}

interface PermissionDefaults {
  revision: number;
  profile: Record<string, unknown>;
}

export function SettingsBots({ initialBotId }: { initialBotId?: string }) {
  const { confirm, notify } = useFeedback();
  const feedback = useAdminAction();
  const [editing, setEditing] = useState(false);
  const [tab, setTab] = useState<'general' | 'permissions' | 'heartbeat' | 'manage'>('general');
  const detailRequest = useRef(0);
  const [bots, setBots] = useState<AdminBot[]>([]);
  const [selectedId, setSelectedId] = useState(initialBotId ?? '');
  const [loading, setLoading] = useState(true);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [detail, setDetail] = useState<AdminBot>();
  const [permissions, setPermissions] = useState<PermissionProfile>();
  const [permissionDefaults, setPermissionDefaults] = useState<PermissionDefaults>();
  const [permissionTools, setPermissionTools] = useState<PermissionToolDescriptor[]>([]);
  const [heartbeat, setHeartbeat] = useState<HeartbeatConfig>();
  const [permissionJson, setPermissionJson] = useState('{}');
  const [defaultPermissionJson, setDefaultPermissionJson] = useState('{}');
  const [heartbeatEnabled, setHeartbeatEnabled] = useState(false);
  const [heartbeatInterval, setHeartbeatInterval] = useState('1800');

  const applyDetail = (nextBot: AdminBot, nextPermissions: PermissionProfile, nextHeartbeat: HeartbeatConfig) => {
    setDetail(nextBot);
    setPermissions(nextPermissions);
    setPermissionJson(JSON.stringify(nextPermissions.profile, null, 2));
    setHeartbeat(nextHeartbeat);
    setHeartbeatEnabled(nextHeartbeat.enabled);
    setHeartbeatInterval(String(Math.round(nextHeartbeat.intervalMs / 1000)));
  };

  const refreshBots = async () => {
    const nextBots = await adminRequest<AdminBot[]>('GET', '/api/bots');
    setBots(nextBots);
    setSelectedId((current) => (
      nextBots.some((bot) => bot.id === current) ? current : nextBots[0]?.id ?? ''
    ));
  };

  const refreshPermissionConfiguration = async () => {
    const [defaults, catalog] = await Promise.all([
      adminRequest<PermissionDefaults>('GET', '/api/permission-defaults'),
      adminRequest<{ tools: PermissionToolDescriptor[] }>('GET', '/api/permission-tools'),
    ]);
    setPermissionDefaults(defaults);
    setDefaultPermissionJson(JSON.stringify(defaults.profile, null, 2));
    setPermissionTools(catalog.tools);
  };

  const loadDetail = async (botId: string) => {
    const request = ++detailRequest.current;
    const [nextBot, nextPermissions, nextHeartbeat] = await Promise.all([
      adminRequest<AdminBot>('GET', `/api/bots/${encodeURIComponent(botId)}`),
      adminRequest<PermissionProfile>('GET', `/api/bots/${encodeURIComponent(botId)}/permissions`),
      adminRequest<HeartbeatConfig>('GET', `/api/bots/${encodeURIComponent(botId)}/heartbeat`),
    ]);
    if (request === detailRequest.current) applyDetail(nextBot, nextPermissions, nextHeartbeat);
  };

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    Promise.all([refreshBots(), refreshPermissionConfiguration()])
      .catch((error) => {
        if (!cancelled) feedback.reportError(adminErrorMessage(error));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!selectedId) {
      setDetail(undefined);
      return;
    }
    let cancelled = false;
    setLoadingDetail(true);
    loadDetail(selectedId)
      .catch((error) => {
        if (!cancelled) feedback.reportError(adminErrorMessage(error));
      })
      .finally(() => {
        if (!cancelled) setLoadingDetail(false);
      });
    return () => { cancelled = true; ++detailRequest.current; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId]);

  const defaultPermissionsPanel = (
    <SettingsDisclosure title="新 Bot 默认权限" description="仅影响新建的 Bot。">
      <form className="settings-form-grid" onSubmit={(event) => {
        event.preventDefault();
        void feedback.run('默认权限已保存。', async () => {
          if (!permissionDefaults) throw new Error('尚未读取默认权限配置。');
          const profile = parseJsonObject(defaultPermissionJson, '默认权限档案');
          const next = await adminRequest<PermissionDefaults>('PATCH', '/api/permission-defaults', {
            expectedRevision: permissionDefaults.revision,
            profile,
          });
          setPermissionDefaults(next);
          setDefaultPermissionJson(JSON.stringify(next.profile, null, 2));
        });
      }}>
        <PermissionProfileEditor json={defaultPermissionJson} tools={permissionTools}
          disabled={feedback.busy || !permissionDefaults} onJsonChange={setDefaultPermissionJson} />
        <div className="settings-form-actions">
          <button className="button button-primary button-sm" type="submit" disabled={feedback.busy || !permissionDefaults}>
            <Save size={14} />保存默认权限
          </button>
        </div>
      </form>
    </SettingsDisclosure>
  );

  const dirty = Boolean(detail && (
    permissionJson !== JSON.stringify(permissions?.profile, null, 2)
    || heartbeatEnabled !== heartbeat?.enabled
    || heartbeatInterval !== String(Math.round((heartbeat?.intervalMs ?? 0) / 1000))
  ));

  const saveBot = async (input: import('../../types').CreateBotInput) => {
    if (!detail) throw new Error('尚未读取 Bot。');
    if (input.workspacePath !== detail.workspacePath
      && !await confirm('修改工作区路径会改变 Bot 的文件访问范围，确认继续？')) {
      throw new Error('已取消保存。');
    }
    if (dirty && !await confirm('保存编辑会丢弃当前未保存的权限或心跳修改，继续？')) {
      throw new Error('已取消保存。');
    }
    await adminRequest('PATCH', '/api/bots/' + encodeURIComponent(detail.id), {
      expectedConfigRevision: detail.configRevision,
      update: {
        ...(input.name !== detail.name ? { name: input.name } : {}),
        ...(input.model !== detail.model ? { model: input.model } : {}),
        ...(input.workspacePath !== detail.workspacePath ? { workspacePath: input.workspacePath } : {}),
        ...((input.soul ?? '') !== (detail.soul ?? '') ? { soul: input.soul ?? '' } : {}),
        ...(input.avatarType !== (detail.avatarType ?? botAvatarTypeFor(detail.id)) ? { avatarType: input.avatarType } : {}),
        ...(normalizeBotAvatarColor(input.avatarColor) !== normalizeBotAvatarColor(detail.avatarColor)
          ? { avatarColor: input.avatarColor ?? null } : {}),
      },
    });
    await refreshBots();
    await loadDetail(detail.id);
    setEditing(false);
    notify('Bot 配置已保存。', 'success');
  };

  const selectBot = async (id: string) => {
    if (id === selectedId) return;
    if (dirty && !await confirm('切换 Bot 会丢弃当前 Bot 尚未保存的修改，继续？')) return;
    setDetail(undefined);
    setTab('general');
    setSelectedId(id);
  };

  const changeTab = async (next: typeof tab) => {
    if (next === tab) return;
    if (dirty && !await confirm('切换分类会丢弃尚未保存的 Bot 修改，继续？')) return;
    if (dirty && detail && permissions && heartbeat) applyDetail(detail, permissions, heartbeat);
    setTab(next);
  };

  const tabs = [
    { id: 'general', label: '常规', icon: Settings2 },
    { id: 'permissions', label: '权限', icon: ShieldCheck },
    { id: 'heartbeat', label: '心跳', icon: Activity },
    { id: 'manage', label: '管理', icon: SlidersHorizontal },
  ] as const;

  return (
    <div className="settings-panel-stack bot-settings-page">
      <AdminFeedback state={feedback} />
      {loading ? <SettingsLoading /> : null}
      <div className="bot-settings-selector">
        <Spotlight />
        <div className="bot-settings-selector-icon">
          {detail ? <BotAvatar bot={{ id: detail.id, name: detail.name,
            avatarType: detail.avatarType ?? botAvatarTypeFor(detail.id),
            ...(detail.avatarColor ? { avatarColor: detail.avatarColor } : {}) }}
            size="lg" interactive={false} /> : <BotIcon size={22} />}
        </div>
        <label className="field">
          <span className="field-label">当前 Bot</span>
          <select value={selectedId} disabled={feedback.busy || loading || !bots.length}
            onChange={(event) => { void selectBot(event.target.value); }}>
            {!bots.length ? <option value="">暂无 Bot</option> : null}
            {bots.map(bot => <option key={bot.id} value={bot.id}>{bot.name}</option>)}
          </select>
          {detail ? <small className="bot-settings-model">{detail.model}</small> : null}
        </label>
        {detail ? <button className="button button-secondary button-sm" type="button"
          disabled={feedback.busy} onClick={() => { void (async () => {
            if (dirty && !await confirm('编辑 Bot 会丢弃未保存的权限或心跳修改，继续？')) return;
            if (dirty && permissions && heartbeat) applyDetail(detail, permissions, heartbeat);
            setEditing(true);
          })(); }}><Pencil size={14} />编辑</button> : null}
      </div>
      {!loading && !bots.length ? <SettingsEmpty>还没有 Bot，请从侧栏创建。</SettingsEmpty> : null}
      {loadingDetail ? <SettingsLoading>正在读取 Bot 配置…</SettingsLoading> : null}
      {!loading && !bots.length ? defaultPermissionsPanel : null}
      {detail && !loadingDetail ? <>
        <div className="bot-settings-tabs" role="group" aria-label="Bot 设置分类">
          {tabs.map(({ id, label, icon: Icon }) => <button key={id} type="button"
            aria-pressed={tab === id} disabled={feedback.busy}
            onClick={() => { void changeTab(id); }}>
            {tab === id ? <motion.span className="bot-tab-indicator" layoutId="bot-tab-indicator"
              transition={{ type: 'spring', stiffness: 430, damping: 35 }} /> : null}
            <Icon size={15} />{label}</button>)}
        </div>
        <div hidden={tab !== 'general'} className="bot-settings-panel">
          <SettingsSection title="基本信息">
            <div className="bot-settings-facts">
              <div><span>名称</span><strong>{detail.name}</strong></div>
              <div><span>模型</span><strong>{detail.model}</strong></div>
              <div><span>工作区</span><strong>{detail.workspacePath}</strong></div>
              <div><span>人格与工作约定</span><strong>{detail.soul ? '已配置' : '未配置'}</strong></div>
            </div>
          </SettingsSection>
        </div>
        <div hidden={tab !== 'permissions'} className="bot-settings-panel">
          <SettingsSection title="当前 Bot 权限" description="配置工具访问和审批规则。">
            <form
              className="settings-form-grid"
              onSubmit={async (event) => {
                event.preventDefault();
                void feedback.run('权限档案已保存。', async () => {
                  const profile = parseJsonObject(permissionJson, '权限档案');
                  await adminRequest('PATCH', `/api/bots/${encodeURIComponent(detail.id)}/permissions`, {
                    expectedConfigRevision: detail.configRevision,
                    profile,
                  });
                  await refreshBots();
                  await loadDetail(detail.id);
                });
              }}
            >
              <p className="field-help">每个工具可设为“允许”或“需要审批”；两者关闭即禁用，允许优先。</p>
              <PermissionProfileEditor
                json={permissionJson}
                tools={permissionTools}
                disabled={feedback.busy}
                onJsonChange={setPermissionJson}
              />
              <div className="settings-form-actions">
                <span />
                <button className="button button-primary button-sm" type="submit" disabled={feedback.busy}>
                  <Save size={14} />保存 Bot 权限
                </button>
              </div>
            </form>
          
          </SettingsSection>
          {defaultPermissionsPanel}
        </div>
        <div hidden={tab !== 'heartbeat'} className="bot-settings-panel">
          <SettingsSection title="心跳" description="定期唤醒 Bot，检查是否有事项需要关注。">
            <form
              className="settings-form-grid"
              onSubmit={async (event) => {
                event.preventDefault();
                void feedback.run('Heartbeat 配置已保存。', async () => {
                  if (!heartbeat) throw new Error('尚未读取到 Heartbeat 配置。');
                  const seconds = Number(heartbeatInterval);
                  if (!Number.isSafeInteger(seconds) || seconds < 1) throw new Error('Heartbeat 间隔必须是正整数秒。');
                  const next = await adminRequest<HeartbeatConfig>(
                    'PATCH',
                    `/api/bots/${encodeURIComponent(detail.id)}/heartbeat`,
                    {
                      expectedRevision: heartbeat.revision,
                      enabled: heartbeatEnabled,
                      intervalMs: seconds * 1000,
                    },
                  );
                  setHeartbeat(next);
                  setHeartbeatInterval(String(Math.round(next.intervalMs / 1000)));
                });
              }}
            >
              <label className="settings-switch">
                <input
                  type="checkbox"
                  role="switch"
                  checked={heartbeatEnabled}
                  onChange={(event) => setHeartbeatEnabled(event.target.checked)}
                />
                <span className="settings-switch-track" aria-hidden="true">
                  <span className="settings-switch-thumb" />
                </span>
                <span>启用定时 Heartbeat</span>
              </label>
              <label className="field">
                <span className="field-label">间隔（秒）</span>
                <input type="number" min="1" value={heartbeatInterval} onChange={(event) => setHeartbeatInterval(event.target.value)} />
              </label>
              <p className="field-help">
                修订 {heartbeat?.revision ?? 0} · 上次结果 {heartbeat?.lastRun?.outcome ?? '尚无'} · 安全上限 180 秒 / 8 次模型调用 / 16 次工具调用。
              </p>
              <div className="settings-form-actions">
                <span />
                <button className="button button-primary button-sm" type="submit" disabled={feedback.busy || !heartbeat}>
                  <Save size={14} />保存 Heartbeat
                </button>
              </div>
            </form>
          
          </SettingsSection>
        </div>
        <div hidden={tab !== 'manage'} className="bot-settings-panel">
          <SettingsSection title="生命周期" description="管理当前 Bot 的运行状态和上下文。">
            <div className="bot-settings-management">

            <div className="settings-inline-actions">
                  <button
                    className="button button-quiet button-sm"
                    type="button"
                    disabled={feedback.busy || detail.lifecycleStatus === 'paused'}
                    onClick={async () => {
                      void feedback.run('Bot 已暂停。', async () => {
                        await adminRequest('POST', `/api/bots/${encodeURIComponent(detail.id)}/pause`, {});
                        await refreshBots();
                        await loadDetail(detail.id);
                      });
                    }}
                  >
                    <Pause size={14} />暂停
                  </button>
                  <button
                    className="button button-quiet button-sm"
                    type="button"
                    disabled={feedback.busy || detail.lifecycleStatus === 'enabled'}
                    onClick={async () => {
                      void feedback.run('Bot 已恢复。', async () => {
                        await adminRequest('POST', `/api/bots/${encodeURIComponent(detail.id)}/resume`, {});
                        await refreshBots();
                        await loadDetail(detail.id);
                      });
                    }}
                  >
                    恢复
                  </button>
                </div>
                <div className="settings-inline-actions bot-settings-danger-actions">
                  <button
                    className="button button-quiet button-sm"
                    type="button"
                    disabled={feedback.busy}
                    onClick={async () => {
                      if (!await confirm('重置该 Bot 的上下文？历史消息仍会保留，但后续对话使用新的上下文版本。')) return;
                      void feedback.run('Bot 上下文已重置。', async () => {
                        await adminRequest('POST', `/api/bots/${encodeURIComponent(detail.id)}/reset`, {});
                        await refreshBots();
                        await loadDetail(detail.id);
                      });
                    }}
                  >
                    <RotateCcw size={14} />重置上下文
                  </button>
                  <button
                    className="button button-quiet button-sm danger-text"
                    type="button"
                    disabled={feedback.busy}
                    onClick={async () => {
                      if (!await confirm(`删除 Bot ${detail.name}？工作区文件和恢复审查记录将保留。`)) return;
                      void feedback.run('Bot 删除请求已完成。', async () => {
                        await adminRequest('DELETE', `/api/bots/${encodeURIComponent(detail.id)}`);
                        await refreshBots();
                      });
                    }}
                  >
                    <Trash2 size={14} />删除 Bot
                  </button>
                </div>

            </div>
          </SettingsSection>
          <p className="field-help">配置修订 #{detail.configRevision} · 上下文 #{detail.contextVersion} · 历史 #{detail.historyRevision}</p>
        </div>
      </> : null}
      {detail ? <CreateBotDialog open={editing} preview={false} editing={detail}
        onClose={() => setEditing(false)} onSubmit={saveBot} /> : null}
    </div>
  );
}
