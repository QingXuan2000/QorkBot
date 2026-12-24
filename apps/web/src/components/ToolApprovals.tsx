import type { GatewayClient } from '@qorkbot/sdk';
import { useToolApprovals, type Approval } from '../hooks/useToolApprovals';


function impact(item: Approval): string {
  if (item.toolName === 'ask_user') return '等待你的回答';
  if (item.permissionRule === 'scope:outside') return '访问工作区外的路径';
  if (item.permissionRule === 'sensitive_path') return '访问敏感文件';
  if (item.toolName === 'shell') return item.arguments.network === true ? '在沙箱中执行命令并联网' : '在沙箱中执行命令';
  if (item.toolName === 'memory_write') return item.arguments.scope === 'global' ? '修改所有 Bot 共享的记忆' : '修改 Bot 记忆';
  if (item.toolName === 'task') return '派生子代理执行任务';
  return '执行所示工具操作';
}

export function ToolApprovals({ client, botId }: { client: GatewayClient; botId: string }) {
  const { items, answers, setAnswers, busy, error, decide } = useToolApprovals(client, botId);

  if (!items.length && !error) return null;
  return <section className="tool-approvals" aria-label="工具审批">
    {!items.length && error ? <p className="form-error" role="alert">
      无法读取审批：{error}
    </p> : null}
    {items.map(item => <article key={item.approvalId}>
      <strong>{item.toolName === 'ask_user' ? 'Agent 提问' : `审批：${item.toolName}`}</strong>
      <p>{impact(item)}</p>
      {item.resolvedTargetPath ? <p>目标路径：<code>{item.resolvedTargetPath}</code></p> : null}
      <pre>{JSON.stringify(item.arguments, null, 2)}</pre>
      {item.toolName === 'ask_user' ? (Array.isArray(item.arguments.options) ?
        <select aria-label="回答" value={answers[item.approvalId] ?? ''}
          onChange={event => setAnswers(current => ({ ...current, [item.approvalId]: event.target.value }))}>
          <option value="">选择回答</option>
          {item.arguments.options.filter((option): option is string => typeof option === 'string')
            .map(option => <option key={option} value={option}>{option}</option>)}
        </select> : <input aria-label="回答" placeholder="输入回答" value={answers[item.approvalId] ?? ''}
          onChange={event => setAnswers(current => ({ ...current, [item.approvalId]: event.target.value }))} />) : null}
      <div className="tool-approval-actions">
        <button className="button button-primary button-sm" disabled={Boolean(busy) || item.toolName === 'ask_user' && !answers[item.approvalId]?.trim()}
          onClick={() => { void decide(item, 'approve'); }}>本次允许</button>
        {!item.onceOnly ? <>
          <button className="button button-secondary button-sm" disabled={Boolean(busy)} onClick={() => { void decide(item, 'approve', 'session'); }}>本会话允许</button>
          <button className="button button-secondary button-sm" disabled={Boolean(busy)} onClick={() => { void decide(item, 'approve', 'always'); }}>始终允许</button>
        </> : null}
        <button className="button button-secondary button-sm" disabled={Boolean(busy)} onClick={() => { void decide(item, 'deny'); }}>拒绝</button>
      </div>
    </article>)}
    {error && items.length ? <p className="form-error" role="alert">{error}</p> : null}
  </section>;
}
