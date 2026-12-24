import type {
  BotAvatarShape,
  ContextUsage,
  MessageContentPart,
  PublicBot,
  PublicMessage,
} from '@qorkbot/gateway-contracts';

export type Bot = PublicBot;
export type { BotAvatarShape, ContextUsage, MessageContentPart, PublicMessage };

export type ThemePreference = 'light' | 'dark' | 'system';
export type ResolvedTheme = 'light' | 'dark';
export type DialogKind = 'connection' | 'create-bot' | 'gateway-settings' | null;

export interface ConnectionSettings {
  baseUrl: string;
  apiKey: string;
}

export interface PendingAttachment {
  id: string;
  name: string;
  size: number;
  mediaType: string;
  data: string;
  kind: 'image' | 'file';
}

export interface UiAttachment {
  name: string;
  previewUrl?: string;
}

export interface UiMessage {
  id: string;
  runId?: string;
  renderKey?: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  state?: 'sending' | 'sent' | 'failed' | 'reply_failed' | 'uncertain';
  streaming?: boolean;
  toolNames?: string[];
  toolCalls?: Array<{ id: string; name: string; status: string }>;
  attachments?: UiAttachment[];
}

export interface LogicalModelOption {
  id: string;
  displayName?: string;
  enabled: boolean;
}

export interface CreateBotInput {
  name: string;
  workspacePath: string;
  model: string;
  soul?: string;
  avatarType?: BotAvatarShape;
  avatarColor?: string;
}
