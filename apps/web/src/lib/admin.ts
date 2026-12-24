import type { CreateBotInput, LogicalModelOption } from '../types';

export type AdminMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

interface BridgeEnvelope<T> {
  ok: boolean;
  result?: T;
  error?: { code?: string; message?: string };
}

export class AdminBridgeError extends Error {
  constructor(readonly code: string, message?: string) {
    super(message ?? code);
    this.name = 'AdminBridgeError';
  }
}

// Injected by the Vite dev/preview server; undefined in a plain build or under test.
const bridgeToken = typeof __QORKBOT_ADMIN_BRIDGE_TOKEN__ === 'string' ? __QORKBOT_ADMIN_BRIDGE_TOKEN__ : '';

export async function adminRequest<T>(method: AdminMethod, path: string, body?: unknown): Promise<T> {
  let response: Response;
  try {
    response = await fetch('/__qorkbot/admin', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(bridgeToken ? { 'x-qorkbot-bridge-token': bridgeToken } : {}) },
      body: JSON.stringify({ method, path, ...(body === undefined ? {} : { body }) }),
    });
  } catch {
    throw new AdminBridgeError('admin_bridge_unavailable', '本地 Admin 桥接不可用。');
  }
  let payload: BridgeEnvelope<T>;
  try {
    payload = await response.json() as BridgeEnvelope<T>;
  } catch {
    throw new AdminBridgeError('invalid_bridge_response', '本地 Admin 桥接返回了无法识别的响应。');
  }
  if (!response.ok || !payload.ok) {
    throw new AdminBridgeError(payload.error?.code ?? 'admin_request_failed', payload.error?.message);
  }
  return payload.result as T;
}

export async function listLogicalModels(): Promise<LogicalModelOption[]> {
  return adminRequest<LogicalModelOption[]>('GET', '/api/model-gateway/logical-models');
}

export async function createBotThroughAdmin(input: CreateBotInput): Promise<unknown> {
  return adminRequest('POST', '/api/bots', input);
}

const adminErrorCodeMessages: Record<string, string> = {
  admin_bridge_unavailable: '无法连接本地管理服务。请确认 Gateway 和 QorkBot Web 开发服务正在运行。',
  admin_socket_timeout: 'Gateway 管理服务响应超时。请稍后重试，并确认刚才的操作是否已经生效。',
  bot_scope_not_found: '密钥授权范围中包含不存在的 Bot。请刷新 Bot 列表后重新选择。',
  conflict: '配置已被其他操作更新。请刷新页面后重新提交。',
  credential_in_use: '该凭据仍被启用的渠道使用。请先修改或停用相关渠道。',
  forbidden: '当前管理操作未获本地桥接允许。请确认操作入口，并从 Gateway 所在环境打开管理页面。',
  gateway_restart_unavailable: '当前运行方式不支持在页面内重启。请在启动 Gateway 的终端中停止并重新启动。',
  internal_error: 'Gateway 内部处理出错。请稍后重试；如果问题持续，请查看 Gateway 日志。',
  invalid_bridge_response: '管理服务返回了无法识别的数据。请刷新页面后重试。',
  invalid_cron: 'Cron 表达式或时区无效。请使用五段表达式，例如 0 9 * * *。',
  invalid_json: '提交的数据格式不正确。请刷新页面后重新提交。',
  invalid_request: '管理请求内容不完整或格式不正确，请检查后重试。',
  invalid_workspace_path: '工作区必须是有效的绝对目录路径，且不能经过符号链接。',
  model_in_use: '该模型不存在、已停用，或正被其他配置使用。请刷新模型列表后重新选择。',
  not_found: '目标不存在或已被删除。请刷新页面后重试。',
  request_too_large: '请求内容过大。请缩短文本或减少配置项后重试。',
  route_in_use: '该路由仍被其他配置引用。请先解除关联后再试。',
  unresolved_execution: '该 Bot 有待审查的执行记录。请先在安全与运维中处理恢复审查。',
  unsafe_workspace_path: '工作区不能使用 Gateway 的控制目录。请选择独立目录或 workspaces 下的子目录。',
  workspace_create_failed: '无法创建工作区。请检查目录路径和 Gateway 的写入权限。',
  workspace_in_use: '该工作区已被其他 Bot 使用。请为当前 Bot 选择独立路径。',
  workspace_recovery_pending: '该工作区仍有未确认关闭的旧执行。请先处理恢复审查。',
};

export function adminErrorMessage(error: unknown): string {
  if (error instanceof AdminBridgeError) {
    const codeMessage = adminErrorCodeMessages[error.code];
    if (codeMessage) return codeMessage;
    if (/[\u3400-\u9fff]/.test(error.message)) return error.message;
    return 'Gateway 管理操作未完成。请稍后重试；如果问题持续，请查看 Gateway 日志。';
  }
  if (error instanceof Error && /[\u3400-\u9fff]/.test(error.message)) return error.message;
  return 'Gateway 管理操作未完成。请稍后重试；如果问题持续，请查看 Gateway 日志。';
}
