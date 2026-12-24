// 放在 apps/web/src/components/ 下使用。由宿主提供已连接的 SDK、选中 Bot 和会话状态。
import { useEffect, useState, type ComponentProps } from 'react';
import type { GatewayClient } from '@qorkbot/sdk';
import { RefreshCw } from 'lucide-react';
import { availabilityLabel, contextUsagePercent, formatTokenCount } from '../lib/format';
import { sendDisabledReason } from '../lib/chat-availability';
import type { Bot, ContextUsage } from '../types';
import { Composer } from './Composer';
import { ConversationView } from './ConversationView';
import { ToolApprovals } from './ToolApprovals';
import { Modal } from './Modal';
import { SettingsRow, SettingsSection } from './settings/SettingsSection';

type Session = { client: GatewayClient; bot: Bot };
type ChatProps = Session & {
  view: Omit<ComponentProps<typeof ConversationView>, 'bot' | 'sending' | 'composer'>;
  input: Omit<ComponentProps<typeof Composer>, 'bot'>;
};

// 保留 App 的加载判断、队列与停止回调。审批与输入框共用固定底部区域。
export function GatewayConversation({ client, bot, view, input }: ChatProps) {
  return (
    <ConversationView key={bot.id} {...view} bot={bot} sending={input.sending}
      composer={<>
        <ToolApprovals client={client} botId={bot.id} />
        <Composer {...input} bot={bot}
          disabledReason={input.disabledReason ?? sendDisabledReason(bot)} />
      </>}
    />
  );
}

type Snapshot = { bot: Bot; usage: ContextUsage };
type Result = { client: GatewayClient; id: string; revision: number } & (
  | { ok: true; data: Snapshot }
  | { ok: false }
);

// 嵌入 settings-content。连接、Bot 或刷新次数改变时，旧数据不再展示。
export function GatewayStatusSection({ client, bot }: Session) {
  const [revision, refresh] = useState(0);
  const [result, setResult] = useState<Result>();
  const id = bot.id;
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    Promise.all([client.getBot(id, signal), client.getContextUsage(id, signal)])
      .then(([current, usage]) => {
        if (!signal.aborted) setResult({ client, id, revision, ok: true, data: { bot: current, usage } });
      })
      .catch(() => {
        if (!signal.aborted) setResult({ client, id, revision, ok: false });
      });
    return () => controller.abort();
  }, [client, id, revision]);

  const current = result?.client === client && result.id === id && result.revision === revision
    ? result : undefined;
  const percent = current?.ok ? contextUsagePercent(current.data.usage) : null;
  return (
    <SettingsSection title="会话状态" actions={
      <button type="button" className="button button-secondary button-sm"
        disabled={!current} onClick={() => refresh(n => n + 1)}>
        <RefreshCw size={14} aria-hidden="true" />刷新
      </button>
    }>
      {!current ? <span role="status">正在读取会话状态…</span>
        : current.ok ? <>
          <SettingsRow title={current.data.bot.name} description={current.data.bot.model}>
            {availabilityLabel(current.data.bot.availability)}
          </SettingsRow>
          <SettingsRow title="上下文用量" description={'输入 Token · ' + formatTokenCount(current.data.usage.inputTokens)}>
            {percent === null ? '尚未统计' : percent + '%'}
          </SettingsRow>
        </> : <p role="alert">读取失败，请检查 Gateway 连接后刷新。</p>}
    </SettingsSection>
  );
}

// 需要独立查看时使用；关闭即卸载查询，复用项目焦点管理、移动端底部弹层和 G2 阴影。
export function GatewayStatusDialog({ open, onClose, ...session }: Session & {
  open: boolean; onClose: () => void;
}) {
  return (
    <Modal open={open} title="会话信息" size="sm" onClose={onClose}>
      <div className="settings-content">
        {open && <GatewayStatusSection {...session} />}
      </div>
    </Modal>
  );
}
