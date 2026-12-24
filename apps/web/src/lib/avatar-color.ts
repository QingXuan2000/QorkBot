export interface AvatarColorOption {
  value?: string;
  label: string;
}

export const AVATAR_COLORS: ReadonlyArray<AvatarColorOption> = [
  { label: '自适应' },
  { value: '#906846', label: '棕色' },
  { value: '#ef3947', label: '红色' },
  { value: '#f36c21', label: '橙红' },
  { value: '#f59a2b', label: '橙色' },
  { value: '#f4d43b', label: '黄色' },
  { value: '#50bf78', label: '绿色' },
  { value: '#49b5a5', label: '青色' },
  { value: '#3983f7', label: '蓝色' },
  { value: '#8958f5', label: '紫色' },
  { value: '#e83e96', label: '粉色' },
  { value: '#777777', label: '灰色' },
];

export function normalizeBotAvatarColor(value?: string): string | undefined {
  const color = value?.trim();
  return color && /^#[0-9a-f]{6}$/i.test(color) ? color.toLowerCase() : undefined;
}
