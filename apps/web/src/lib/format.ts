import { GatewayProtocolError, GatewayRequestError } from '@qorkbot/sdk';
import type { Bot, ContextUsage } from '../types';

const availabilityLabels: Record<string, string> = {
  available: '可用',
  busy: '运行中',
  paused: '已暂停',
  recovering: '恢复中',
  unavailable: '不可用',
};

export function availabilityLabel(availability: string): string {
  return availabilityLabels[availability] ?? '未知状态';
}

export function availabilityTone(availability: string): 'ok' | 'busy' | 'warn' | 'muted' {
  if (availability === 'available') return 'ok';
  if (availability === 'busy') return 'busy';
  if (availability === 'recovering') return 'warn';
  return 'muted';
}

export function formatTokenCount(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '未统计';
  if (value < 1_000) return `${Math.max(0, Math.round(value))}`;
  if (value < 1_000_000) {
    const thousands = value / 1_000;
    return `${value < 10_000 ? (Math.round(thousands * 10) / 10).toFixed(1) : Math.round(thousands)}k`;
  }
  return `${(value / 1_000_000).toFixed(1)}M`;
}

export function contextUsagePercent(usage: ContextUsage | null): number | null {
  if (!usage || usage.inputTokens === null || usage.contextWindow === null || usage.contextWindow <= 0) return null;
  return Math.max(0, Math.min(100, Math.round((usage.inputTokens / usage.contextWindow) * 100)));
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function botInitial(bot: Pick<Bot, 'name' | 'id'>): string {
  return Array.from(bot.name.trim() || bot.id)[0]?.toUpperCase() || 'Q';
}

export function botTone(botId: string): number {
  let hash = 0;
  for (const character of botId) hash = (hash * 31 + character.codePointAt(0)!) >>> 0;
  return hash % 4;
}

export function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError'
    || error instanceof Error && error.name === 'AbortError';
}

const gatewayErrorCodeMessages: Record<string, string> = {
  admission_conflict: '这条消息正在处理中，无需重复发送。请稍候查看回复。',
  approval_wait_timeout: '等待操作授权超时。请先在对话中处理待确认的授权，再继续发送。',
  backup_maintenance_active: 'Gateway 正在进行备份维护，暂时不能发送消息。请等维护结束后重试。',
  bot_busy: 'AI 正在处理上一条消息。请等当前回复结束后再发送。',
  completion_failed: 'AI 未能完成这次回复。可能是模型服务异常、上下文过长或任务被中止。请检查模型配置后重试，或新建对话再试。',
  context_limit_exceeded: '本次对话已超出模型的上下文长度。请缩短消息、减少附件，或新建对话后重试。',
  event_cursor_expired: '对话同步连接已过期，请重新载入以获取最新消息。',
  event_stream_limit_reached: '实时连接数量已达上限。请关闭其他 QorkBot 页面或稍后重试。',
  gateway_restart_unavailable: '当前运行方式不支持在页面内重启。请在启动 Gateway 的终端中停止并重新启动。',
  invalid_approval_decision: '授权操作无效。请刷新待确认列表后再试。',
  invalid_chat_request: '消息内容格式不正确。请检查文本或附件后重新发送。',
  invalid_request_id: '消息标识无效，请重新发送这条消息。',
  native_capability_unavailable: '所需的本地能力当前不可用。请检查 Gateway 的本机运行环境后重试。',
  reply_snapshot_unavailable: '回复内容暂时无法读取，可能仍在恢复。请稍后重新载入对话。',
  request_id_conflict: '这条消息可能已经在处理中。请重新载入对话确认结果，避免重复发送。',
  restore_quarantine_active: 'Gateway 处于恢复隔离保护状态。请先完成恢复检查，再继续对话。',
};

function gatewayStatusMessage(status: number): string {
  if (status === 401) return '连接凭据无效或已失效。请重新填写 Client API Key 后再试。';
  if (status === 403) return '当前 API Key 无权执行此操作。请检查 Key 的角色和 Bot 访问范围。';
  if (status === 404) return '未找到对应的 Bot 或对话记录。它可能已被删除，或当前 API Key 无法访问。';
  if (status === 408) return '等待 Gateway 响应超时。任务可能仍在运行，请先重新载入对话确认，避免重复发送。';
  if (status === 413) return '消息或附件过大，Gateway 无法接收。请缩短消息或减少附件后重试。';
  if (status === 415) return '消息格式不受支持。请移除特殊附件后重试。';
  if (status === 429) return '请求过于频繁，Gateway 或模型服务正在限流。请稍等片刻后重试。';
  if (status >= 500) return 'Gateway 正忙或暂时不可用。请稍后重试；如果消息已经提交，请重新载入确认结果，避免重复发送。';
  return '请求未能完成。请检查消息内容后重试。';
}

function readableUserMessage(message: string): string | undefined {
  return /[\u3400-\u9fff]/.test(message) ? message : undefined;
}

export function gatewayErrorMessage(error: unknown): string {
  if (error instanceof GatewayRequestError) {
    const codeMessage = gatewayErrorCodeMessages[error.code];
    if (codeMessage) return codeMessage;
    if (error.status === 409) {
      return '对话状态已经发生变化。请重新载入对话后再试。';
    }
    return gatewayStatusMessage(error.status);
  }
  if (error instanceof GatewayProtocolError) {
    return 'Gateway 返回的数据不完整或格式异常。请刷新页面重试；如果问题持续，请确认 Gateway 与前端版本一致。';
  }
  if (error instanceof TypeError) {
    return '无法连接 Gateway。请确认 Gateway 正在运行，并检查连接地址和网络状态。';
  }
  if (error instanceof DOMException && error.name === 'TimeoutError') {
    return '请求等待超时。请检查 Gateway 状态后重试。';
  }
  if (error instanceof Error) {
    return readableUserMessage(error.message)
      ?? '操作未完成。请稍后重试；如果问题持续，请检查 Gateway 运行状态和日志。';
  }
  return '操作未完成。请检查 Gateway 连接后重试。';
}

export function createMessageId(prefix: string): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) return `${prefix}-${crypto.randomUUID()}`;
  return `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}
