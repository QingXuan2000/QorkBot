import { describe, expect, it } from 'vitest';
import { GatewayProtocolError, GatewayRequestError } from '@qorkbot/sdk';
import {
  availabilityLabel,
  availabilityTone,
  botInitial,
  botTone,
  contextUsagePercent,
  formatBytes,
  formatTokenCount,
  gatewayErrorMessage,
  isAbortError,
} from './format';

describe('format helpers', () => {
  it('maps Bot availability to concise labels and tones', () => {
    expect(availabilityLabel('available')).toBe('可用');
    expect(availabilityLabel('busy')).toBe('运行中');
    expect(availabilityLabel('unexpected')).toBe('未知状态');
    expect(availabilityTone('available')).toBe('ok');
    expect(availabilityTone('recovering')).toBe('warn');
    expect(availabilityTone('paused')).toBe('muted');
  });

  it('formats token and byte counts without inventing precision', () => {
    expect(formatTokenCount(null)).toBe('未统计');
    expect(formatTokenCount(999.4)).toBe('999');
    expect(formatTokenCount(9_450)).toBe('9.5k');
    expect(formatTokenCount(450_000)).toBe('450k');
    expect(formatTokenCount(2_400_000)).toBe('2.4M');
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(1_536)).toBe('1.5 KB');
    expect(formatBytes(5 * 1024 * 1024)).toBe('5.0 MB');
  });

  it('clamps context usage to a valid progress percentage', () => {
    expect(contextUsagePercent(null)).toBeNull();
    expect(contextUsagePercent({ inputTokens: null, contextWindow: 100, measuredAt: null })).toBeNull();
    expect(contextUsagePercent({ inputTokens: 20, contextWindow: 0, measuredAt: null })).toBeNull();
    expect(contextUsagePercent({ inputTokens: 25, contextWindow: 100, measuredAt: null })).toBe(25);
    expect(contextUsagePercent({ inputTokens: 140, contextWindow: 100, measuredAt: null })).toBe(100);
  });

  it('gives stable Bot initials and tones', () => {
    expect(botInitial({ id: 'research', name: '研究助手' })).toBe('研');
    expect(botInitial({ id: 'q', name: '  ' })).toBe('Q');
    expect(botTone('research')).toBe(botTone('research'));
    expect(botTone('research')).toBeGreaterThanOrEqual(0);
    expect(botTone('research')).toBeLessThan(4);
  });

  it('keeps authorization errors actionable and large server failures conservative', () => {
    expect(gatewayErrorMessage(new GatewayRequestError(401, 'unauthorized')))
      .toContain('Client API Key');
    expect(gatewayErrorMessage(new GatewayRequestError(503, 'unavailable')))
      .toContain('重新载入');
    expect(gatewayErrorMessage(new GatewayRequestError(409, 'bot_busy')))
      .toContain('上一条消息');
  });

  it('explains common AI reply failures without exposing error codes', () => {
    const contextLimit = gatewayErrorMessage(new GatewayRequestError(400, 'context_limit_exceeded'));
    const completion = gatewayErrorMessage(new GatewayRequestError(502, 'completion_failed'));
    const approval = gatewayErrorMessage(new GatewayRequestError(409, 'approval_wait_timeout'));
    const restart = gatewayErrorMessage(new GatewayRequestError(503, 'gateway_restart_unavailable'));

    expect(contextLimit).toContain('上下文长度');
    expect(contextLimit).not.toContain('context_limit_exceeded');
    expect(completion).toContain('AI 未能完成');
    expect(completion).not.toContain('completion_failed');
    expect(approval).toContain('授权');
    expect(restart).toContain('终端');
  });

  it('turns network and protocol failures into actionable Chinese messages', () => {
    expect(gatewayErrorMessage(new TypeError('Failed to fetch')))
      .toContain('无法连接 Gateway');
    expect(gatewayErrorMessage(new GatewayProtocolError('invalid frame')))
      .toContain('返回的数据不完整');
    expect(gatewayErrorMessage(new Error('Unexpected internal failure')))
      .not.toContain('Unexpected internal failure');
  });

  it('recognises AbortError instances', () => {
    expect(isAbortError(new DOMException('aborted', 'AbortError'))).toBe(true);
    expect(isAbortError(new Error('other'))).toBe(false);
    expect(isAbortError('aborted')).toBe(false);
  });
});
