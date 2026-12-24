import { Fragment, useMemo } from 'react';
import {
  parsePermissionProfile,
  type PermissionProfile,
  type PermissionToolDescriptor,
  type PermissionToolKind,
} from '../../lib/permission-profile';

const kindLabels: Record<PermissionToolKind, string> = {
  builtin: '内置工具',
  plugin: '插件工具',
  capability: '范围与模式',
};

const toolCopy: Record<string, [string, string]> = {
  read: ['读取文件', '读取工作区中的文本文件。'],
  write: ['写入文件', '新建或覆盖文本文件。'],
  edit: ['编辑文件', '替换文件中的指定内容。'],
  glob: ['查找文件', '按名称或路径模式查找文件。'],
  grep: ['搜索内容', '在文件中搜索匹配内容。'],
  shell: ['系统终端', '在沙箱中运行系统命令；联网需单独审批。'],
  memory_read: ['读取记忆', '查询当前 Bot 和全局记忆。'],
  memory_write: ['管理记忆', '新增、更新或删除记忆。'],
  task: ['子代理任务', '将任务委派给权限受限的子代理。'],
  todo: ['任务清单', '更新当前任务的进度。'],
  schedule: ['定时任务', '为当前 Bot 创建周期任务，按权限模式决定是否审批。'],
  ask_user: ['询问用户', '向用户提问并等待回答。'],
  'web.fetch': ['网页抓取', '读取网页标题、链接与正文。'],
  'web.search': ['网页搜索', '搜索公开网页并返回摘要。'],
  'skill.read': ['加载技能', '读取已启用的技能说明。'],
  'skill.list': ['列出技能', '查看已启用的技能及其描述。'],
  plugins: ['插件工具', '控制插件工具的通配权限。'],
};

const modeHelp: Record<string, string> = {
  read_only: '默认允许读取，拒绝写入、终端和联网。',
  standard: '默认允许读取；写入、终端等操作按策略审批。',
  trusted: '默认允许工作区内写入；高风险操作仍需审批。',
};

function scopesFor(name: string): [string, string][] {
  if (name === 'memory_write') return [['bot', 'Bot 记忆'], ['global', '全局记忆']];
  if (name === 'shell') return [['network', '联网']];
  if (['read', 'write', 'edit', 'grep'].includes(name)) return [['outside', '工作区外']];
  return [];
}

export function PermissionProfileEditor({
  json,
  tools,
  disabled = false,
  onJsonChange,
}: {
  json: string;
  tools: PermissionToolDescriptor[];
  disabled?: boolean;
  onJsonChange: (value: string) => void;
}) {
  const profile = useMemo(() => parsePermissionProfile(json), [json]);
  const groups = useMemo(
    () => (['builtin', 'plugin', 'capability'] as PermissionToolKind[])
      .map((kind) => ({ kind, tools: tools.filter((tool) => tool.kind === kind) }))
      .filter((group) => group.tools.length),
    [tools],
  );

  const updateAccess = (name: string, decision: string, scope?: string) => {
    if (!profile) return;
    const rules = Array.isArray(profile.rules) ? profile.rules.filter((rule: unknown) =>
      !rule || typeof rule !== 'object' || (rule as PermissionProfile).tool !== name
      || (rule as PermissionProfile).scope !== scope) : [];
    if (decision) rules.push({ tool: name, decision, ...(scope ? { scope } : {}) });
    const next: PermissionProfile = { ...profile, rules };
    onJsonChange(JSON.stringify(next, null, 2));
  };

  const ruleFor = (name: string, scope?: string): string => {
    const rules = Array.isArray(profile?.rules) ? profile.rules as PermissionProfile[] : [];
    const matches = rules.filter(rule => rule && rule.tool === name && rule.scope === scope);
    return ['deny','ask','allow'].find(decision => matches.some(rule => rule.decision === decision)) ?? '';
  };

  const defaultFor = (tool: PermissionToolDescriptor, scope?: string): string => {
    const mode = profile?.mode === 'read_only' || profile?.mode === 'trusted' ? profile.mode : 'standard';
    return tool.defaults?.[mode]?.[scope ?? 'default'] ?? 'deny';
  };

  const selectAccess = (tool: PermissionToolDescriptor, decision: string, scope?: string) => {
    // Keep mode defaults implicit so changing the mode updates unmodified tools.
    updateAccess(tool.name, decision === defaultFor(tool, scope) ? '' : decision, scope);
  };

  return (
    <div className="settings-permission-editor">
      <div className="permission-mode-card"><label className="field">
        <span className="field-label">权限模式</span>
        <select value={String(profile?.mode ?? 'standard')} disabled={disabled || !profile}
          onChange={event => profile && onJsonChange(JSON.stringify({ ...profile, mode: event.target.value }, null, 2))}>
          <option value="read_only">只读</option>
          <option value="standard">标准</option>
          <option value="trusted">信任</option>
        </select>
      </label><p>{modeHelp[String(profile?.mode ?? 'standard')]}</p></div>
      {!profile && json.trim() ? (
        <p className="field-help settings-permission-error">JSON 无效，修复后才能使用滑块；当前文本不会被覆盖。</p>
      ) : null}
      {groups.map((group) => (
        <div className="settings-permission-group" key={group.kind}>
          <div className="permission-group-heading"><span className="settings-permission-group-title">{kindLabels[group.kind]}</span>
            <span className="permission-count">{group.tools.length}</span></div>
          <div className="settings-permission-list">
            <table className="settings-permission-table">
              <thead><tr><th scope="col">工具</th><th scope="col">权限</th></tr></thead>
              <tbody>{group.tools.map((tool) => (
                <Fragment key={tool.name}>
                <tr>
                  <td><div className="permission-tool-name">{toolCopy[tool.name]?.[0] ?? tool.name}</div>
                    <code>{tool.name}</code><p className="settings-permission-description">{toolCopy[tool.name]?.[1] ?? tool.description}</p>
                  </td>
                  <td>
                    <select aria-label={`${tool.name} 权限`} value={ruleFor(tool.name) || defaultFor(tool)} disabled={disabled || !profile}
                      onChange={event => selectAccess(tool, event.target.value)}>
                      <option value="allow">允许</option>
                      <option value="ask">需要审批</option>
                      <option value="deny">拒绝</option>
                    </select>
                  </td>
                </tr>
                {scopesFor(tool.name).length > 0 && <tr className="permission-scope-row"><td colSpan={2}>
                    {scopesFor(tool.name).length > 0 && <details className="permission-scopes">
                      <summary>范围规则 <span>{scopesFor(tool.name).filter(([scope]) => ruleFor(tool.name, scope)).length} 项自定义</span></summary>
                      <div className="permission-scope-list">{scopesFor(tool.name).map(([scope, label]) => <label key={scope}>
                        <span>{label}</span>
                        <select aria-label={`${tool.name} ${label} 权限`} value={ruleFor(tool.name, scope) || defaultFor(tool, scope)}
                          disabled={disabled || !profile} onChange={event => selectAccess(tool, event.target.value, scope)}>
                          <option value="allow">允许</option>
                          <option value="ask">需要审批</option><option value="deny">拒绝</option>
                        </select>
                      </label>)}</div>
                    </details>}
                  </td></tr>}
                </Fragment>
              ))}</tbody>
            </table>
          </div>
        </div>
      ))}
      <details className="permission-json"><summary>高级配置 · JSON</summary><label className="field">
        <span className="field-label">权限配置</span>
        <textarea
          className="settings-code-input"
          rows={7}
          value={json}
          disabled={disabled}
          onChange={(event) => onJsonChange(event.target.value)}
          spellCheck={false}
        />
      </label></details>
    </div>
  );
}
