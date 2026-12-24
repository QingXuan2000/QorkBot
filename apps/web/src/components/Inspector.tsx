import { Activity, Bot as BotIcon, PanelRightClose } from 'lucide-react';
import {
  contextUsagePercent,
  formatTokenCount,
} from '../lib/format';
import type { Bot, ContextUsage } from '../types';
import { BotAvatar } from './BotAvatar';

interface InspectorProps {
  open: boolean;
  bot: Bot | undefined;
  usage: ContextUsage | null;
  onClose: () => void;
}

export function Inspector({
  open,
  bot,
  usage,
  onClose,
}: InspectorProps) {
  const percent = contextUsagePercent(usage);
  const usageLabel = percent === null ? '尚未统计' : `${percent}%`;

  return (
    <div className="g2-inspector-frame">
    <aside
      className={`inspector${open ? ' is-open' : ''}`}
      aria-label="会话信息"
      aria-hidden={!open}
      inert={!open ? true : undefined}
    >
      <header className="inspector-header">
        <h2>会话信息</h2>
        <button type="button" className="icon-button inspector-close" onClick={onClose} aria-label="关闭会话信息">
          <PanelRightClose size={17} />
        </button>
      </header>

      {bot ? (
        <div className="inspector-scroll">
          <section className="inspector-bot-card">
            <BotAvatar bot={bot} size="md" />
            <div className="inspector-bot-copy">
              <strong>{bot.name}</strong>
              <span>当前 Bot</span>
            </div>
          </section>

          <section className="inspector-section inspector-usage">
            <h3><Activity size={16} />上下文用量</h3>
            <div className="usage-head">
              <strong>{usageLabel}</strong>
              {usage ? (
                <span>{formatTokenCount(usage.inputTokens)} / {formatTokenCount(usage.contextWindow)}</span>
              ) : (
                <span>等待模型上报</span>
              )}
            </div>
            <div className="usage-bar" role="progressbar" aria-label="上下文用量" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent ?? 0}>
              <span style={{ width: `${percent ?? 0}%` }} />
            </div>
            <p className="inspector-hint">
              {usage?.measuredAt
                ? `最近测量：${new Date(usage.measuredAt).toLocaleString('zh-CN', { hour12: false })}`
                : '成功调用模型后显示上下文用量。'}
            </p>
          </section>

          <section className="inspector-section">
            <h3><BotIcon size={16} />Bot 详情</h3>
            <dl className="detail-list">
              <div><dt>模型</dt><dd>{bot.model}</dd></div>
              <div><dt>配置修订</dt><dd>#{bot.configRevision}</dd></div>
              <div><dt>上下文版本</dt><dd>#{bot.contextVersion}</dd></div>
              <div><dt>历史修订</dt><dd>#{bot.historyRevision}</dd></div>
              <div><dt>Bot ID</dt><dd className="mono-value">{bot.id}</dd></div>
            </dl>
          </section>

        </div>
      ) : (
        <div className="inspector-empty">
          <BotIcon size={24} />
          <p>先从侧边栏选择一个 Bot。</p>
        </div>
      )}
    </aside>
    </div>
  );
}
