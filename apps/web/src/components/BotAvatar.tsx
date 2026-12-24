import { BotAvatar as AnimatedBotAvatar, type BotAvatarType } from 'bot-avatars';
import {
  AVATAR_COLORS,
  normalizeBotAvatarColor,
} from '../lib/avatar-color';
import type { Bot } from '../types';

const BOT_AVATAR_TYPES: BotAvatarType[] = [
  'clover',
  'flower',
  'star',
  'ghost',
  'mech',
  'circle',
  'hexagon',
  'square',
];

export const BOT_AVATAR_CHOICES: ReadonlyArray<{ type: BotAvatarType; label: string }> = [
  { type: 'circle', label: '圆形' },
  { type: 'clover', label: '四叶草' },
  { type: 'square', label: '方形' },
  { type: 'star', label: '星星' },
  { type: 'flower', label: '花朵' },
  { type: 'cloud', label: '云朵' },
  { type: 'ghost', label: '小幽灵' },
  { type: 'drop', label: '水滴' },
  { type: 'pill', label: '胶囊' },
  { type: 'triangle', label: '三角' },
  { type: 'hexagon', label: '六边形' },
  { type: 'mech', label: '机甲' },
  { type: 'pebble', label: '卵石' },
];

export const BOT_AVATAR_COLORS = AVATAR_COLORS;

export const DEFAULT_BOT_AVATAR_TYPE: BotAvatarType = 'circle';

function adaptiveBotAvatarColor(): string {
  if (typeof document === 'undefined') return '#171717';
  return document.documentElement.dataset.theme === 'dark' ? '#f5f5f5' : '#171717';
}

const BOT_AVATAR_SIZES = {
  xs: 22,
  sm: 34,
  md: 46,
  lg: 58,
  xl: 168,
} as const;

export function botAvatarTypeFor(botId: string): BotAvatarType {
  let hash = 2166136261;
  for (let index = 0; index < botId.length; index += 1) {
    hash ^= botId.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return BOT_AVATAR_TYPES[(hash >>> 0) % BOT_AVATAR_TYPES.length]!;
}

interface BotAvatarProps {
  bot: Pick<Bot, 'id' | 'name'> & Partial<Pick<
    Bot,
    'availability' | 'lifecycleStatus' | 'avatarType' | 'avatarColor'
  >>;
  size?: 'xs' | 'sm' | 'md' | 'lg' | 'xl';
  pixelSize?: number;
  paused?: boolean;
  interactive?: boolean;
  working?: boolean;
  className?: string;
}

export function BotAvatar({
  bot,
  size = 'md',
  pixelSize,
  paused,
  interactive,
  working,
  className,
}: BotAvatarProps) {
  const inactive = bot.lifecycleStatus === 'paused'
    || bot.lifecycleStatus === 'deleting'
    || bot.availability === 'paused'
    || bot.availability === 'unavailable';
  const type: BotAvatarType = bot.avatarType ?? botAvatarTypeFor(bot.id);
  const color = normalizeBotAvatarColor(bot.avatarColor) ?? adaptiveBotAvatarColor();
  const isWorking = !inactive && (working ?? (bot.availability === 'busy' || bot.availability === 'recovering'));
  return (
    <AnimatedBotAvatar
      type={type}
      color={color}
      brightness={1}
      saturation={1}
      state={isWorking ? 'working' : 'default'}
      face={isWorking ? 'mouth' : 'eyes'}
      size={pixelSize ?? BOT_AVATAR_SIZES[size]}
      shading="flat"
      shadow={0}
      highlight={0}
      rim={0}
      depth={0.2}
      speed={isWorking ? 1.1 : 0.8}
      turn={isWorking ? 0.9 : 0.7}
      jumpEvery={isWorking ? 4 : 14}
      jumpSpin={0}
      jumpHeight={isWorking ? 14 : 7}
      jumpSquash={0.55}
      jumpStretch={0.45}
      jumpLean={3}
      whirl={0}
      paused={paused ?? inactive}
      interactive={interactive}
      className={className}
      aria-hidden="true"
    />
  );
}
