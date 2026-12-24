import { describe, expect, it } from 'vitest';
import { AdminBridgeError, adminErrorMessage } from './admin';

describe('adminErrorMessage', () => {
  it('maps common Gateway management failures to actionable Chinese messages', () => {
    expect(adminErrorMessage(new AdminBridgeError('gateway_restart_unavailable')))
      .toContain('终端');
    expect(adminErrorMessage(new AdminBridgeError('conflict')))
      .toContain('刷新页面');
    expect(adminErrorMessage(new AdminBridgeError('model_in_use')))
      .toContain('模型列表');
    expect(adminErrorMessage(new AdminBridgeError('admin_bridge_unavailable')))
      .toContain('本地管理服务');
  });

  it('does not expose unknown English error codes to the user', () => {
    const message = adminErrorMessage(new AdminBridgeError('unexpected_internal_failure'));
    expect(message).toContain('管理操作未完成');
    expect(message).not.toContain('unexpected_internal_failure');
  });
});
