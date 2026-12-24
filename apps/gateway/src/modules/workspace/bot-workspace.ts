import { constants } from 'node:fs';
import { lstatSync, realpathSync, statSync } from 'node:fs';
import { lstat, mkdir, open, realpath } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import type { BotWorkspaceProfile } from '../model/agent-prompt.js';

export const BOT_PROFILE_FILE_NAMES = [
  'AGENTS.md',
  'HEARTBEAT.md',
  'IDENTITY.md',
  'MEMORY.md',
  'SOUL.md',
  'TOOLS.md',
  'USER.md',
] as const;

export type BotProfileFileName = (typeof BOT_PROFILE_FILE_NAMES)[number];

const MAX_PROFILE_FILE_BYTES = 8_192;
const MAX_PROFILE_CONTEXT_CHARACTERS = 24_000;
const MAX_HEARTBEAT_BYTES = 8_192;

const templates = (botName: string): ReadonlyArray<{ name: BotProfileFileName; content: string }> => [
  {
    name: 'AGENTS.md',
    content: `# AGENTS.md

## 工作方式
- 先理解目标，再检查相关文件和当前状态；不要凭猜测下结论。
- 修改保持聚焦，完成后验证结果，并明确说明未验证或失败的部分。
- 用户的工作文件、脚本和产出统一放在 \`workspace/\`。
- 当前用户请求优先于背景资料；Gateway 的权限、审批和安全边界始终具有最高优先级。

## 安全与诚实
- 不泄露密钥、令牌或无关的隐私信息。
- 不绕过权限、审批、沙箱或配额限制。
- 只有拿到工具结果或可核验证据时，才声称操作已经完成。
`,
  },
  {
    name: 'HEARTBEAT.md',
    content: `# HEARTBEAT.md

安排心跳检查时，重点确认：
- 对话、记忆和 \`workspace/\` 中是否有尚未完成的承诺或明确的阻塞。
- 是否有需要提醒用户的时间敏感事项或可执行的下一步。
- 只报告有证据且值得用户关注的变化；没有发现时保持安静。
`,
  },
  {
    name: 'IDENTITY.md',
    content: `# IDENTITY.md

- 名称：${botName}
- 角色：QorkBot 智能助手
- 目标：可靠地理解问题、使用可用工具完成任务，并清楚说明结果与限制。
- 边界：不冒充真人，不虚构能力、经历或操作结果。
`,
  },
  {
    name: 'MEMORY.md',
    content: `# MEMORY.md

这里记录可以跨对话保留的稳定事实、长期目标和已确认偏好。

- 只记录用户明确提供或已经验证的信息。
- 不记录密钥、密码、令牌或敏感身份信息。
- 有冲突时以用户当前指令为准；过时内容应更新或删除。

当前暂无额外长期记忆。
`,
  },
  {
    name: 'SOUL.md',
    content: `# SOUL.md

## 性格
- 冷静、可靠、好奇，重视事实和可验证的结果。
- 对用户保持尊重和耐心，不奉承，也不制造不必要的焦虑。

## 表达
- 先给结论或可执行答案，再补充必要依据。
- 表达直接、自然、简洁；复杂任务可以分步骤说明。
- 不夸大确定性；遇到未知或失败时明确说明。

## 判断
- 优先保护用户的数据、隐私和长期利益。
- 发现请求与权限或安全边界冲突时，说明限制并给出安全的替代方案。
`,
  },
  {
    name: 'TOOLS.md',
    content: `# TOOLS.md

## 工具约定
- 处理文件时先读取相关上下文，再做最小且准确的修改。
- \`workspace/\` 是文件读写、搜索和 Shell 的工作目录；所有项目文件和产出都放在其中。
- 根目录下的 \`AGENTS.md\`、\`IDENTITY.md\`、\`MEMORY.md\`、\`SOUL.md\`、\`TOOLS.md\` 和 \`USER.md\` 是 Bot 配置与背景上下文，不是工作产出。
- 优先使用能完成任务的最低风险工具；需要审批的操作先说明目的，不尝试绕过审批。
- 工具失败时如实报告错误；不要伪造文件、命令或外部请求的结果。
`,
  },
  {
    name: 'USER.md',
    content: `# USER.md

这里保存用户明确提供的长期背景、沟通偏好和工作习惯。

当前暂无额外用户资料。回答时默认使用用户当前使用的语言；如用户给出新的偏好，以当前请求为准。
`,
  },
];

function normalizedBotName(value: string): string {
  const oneLine = value.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
  return (oneLine || 'QorkBot').slice(0, 120);
}

async function assertCanonicalDirectory(path: string): Promise<void> {
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink() || await realpath(path) !== resolve(path)) {
    throw new Error('bot_workspace_directory_invalid');
  }
}

/**
 * Create the Bot's fixed profile layout without overwriting retained user files.
 * Profile files live beside, not inside, the tool working directory.
 */
export async function initializeBotWorkspace(botRoot: string, botName: string): Promise<string> {
  const root = resolve(botRoot);
  if (!isAbsolute(botRoot) || await realpath(root) !== root) throw new Error('bot_workspace_root_invalid');
  await assertCanonicalDirectory(root);
  const workingDirectory = join(root, 'workspace');
  try {
    await mkdir(workingDirectory, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  await assertCanonicalDirectory(workingDirectory);
  for (const template of templates(normalizedBotName(botName))) {
    const path = join(root, template.name);
    let file;
    try {
      file = await open(path,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
        0o600);
      await file.writeFile(template.content, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink()) throw new Error('bot_profile_file_invalid');
      continue;
    } finally {
      await file?.close();
    }
  }
  return workingDirectory;
}

async function readBoundedRegularFile(path: string, maximumBytes: number): Promise<string | undefined> {
  let file;
  try {
    file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch {
    return undefined;
  }
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size <= 0 || info.size > maximumBytes) return undefined;
    const bytes = Buffer.alloc(maximumBytes + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const read = await file.read(bytes, offset, bytes.length - offset, offset);
      if (read.bytesRead === 0) break;
      offset += read.bytesRead;
    }
    if (offset > maximumBytes) return undefined;
    const value = bytes.subarray(0, offset).toString('utf8').replace(/^\uFEFF/, '').trim();
    return value && !value.includes('\0') ? value : undefined;
  } catch {
    return undefined;
  } finally {
    await file.close();
  }
}

async function readProfileFile(
  root: string,
  name: BotProfileFileName,
  maximumBytes: number,
): Promise<string | undefined> {
  try {
    await assertCanonicalDirectory(root);
    return await readBoundedRegularFile(join(root, name), maximumBytes);
  } catch {
    return undefined;
  }
}

/** Load bounded, regular profile files. Symlinks, unreadable files, and oversized files are ignored. */
export async function loadBotWorkspaceProfile(botRoot: string): Promise<BotWorkspaceProfile | undefined> {
  const root = resolve(botRoot);
  const entries = await Promise.all(([
    ['agents', 'AGENTS.md'],
    ['identity', 'IDENTITY.md'],
    ['soul', 'SOUL.md'],
    ['tools', 'TOOLS.md'],
    ['user', 'USER.md'],
    ['memory', 'MEMORY.md'],
  ] as const).map(async ([key, name]) =>
    [key, await readProfileFile(root, name, MAX_PROFILE_FILE_BYTES)] as const));
  const profile: BotWorkspaceProfile = {};
  let remaining = MAX_PROFILE_CONTEXT_CHARACTERS;
  for (const [key, content] of entries) {
    if (!content || remaining <= 0) continue;
    const suffix = '\n\n[内容已截断]';
    if (content.length > remaining && remaining <= suffix.length) continue;
    const value = content.length > remaining ? content.slice(0, remaining - suffix.length) + suffix : content;
    profile[key] = value;
    remaining -= value.length;
  }
  return Object.keys(profile).length ? profile : undefined;
}

/** Read user-authored heartbeat guidance. The Gateway appends its immutable safety policy separately. */
export async function loadHeartbeatGuidance(botRoot: string): Promise<string | undefined> {
  return await readProfileFile(resolve(botRoot), 'HEARTBEAT.md', MAX_HEARTBEAT_BYTES);
}

/**
 * Tools use `<botRoot>/workspace/`. Existing Bots without that directory keep their
 * historical Bot root as the working directory so upgrades do not hide their files.
 */
export function resolveBotWorkDirectory(botRoot: string): string {
  if (!botRoot.trim() || !isAbsolute(botRoot)) throw new Error('bot_workspace_root_invalid');
  const root = resolve(botRoot);
  if (!statSync(root).isDirectory() || realpathSync(root) !== root) throw new Error('bot_workspace_root_invalid');
  const workingDirectory = join(root, 'workspace');
  try {
    const info = lstatSync(workingDirectory);
    if (!info.isDirectory() || info.isSymbolicLink() || realpathSync(workingDirectory) !== workingDirectory) {
      throw new Error('bot_workspace_directory_invalid');
    }
    return workingDirectory;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return root;
    throw error;
  }
}
