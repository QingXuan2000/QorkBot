import { describe, expect, it } from 'vitest';
import { AVATAR_COLORS, normalizeBotAvatarColor } from './avatar-color';

const palette = AVATAR_COLORS.flatMap((option) => option.value ? [option.value] : []);

describe('Bot avatar palette', () => {
  it('exposes valid hex colors', () => {
    for (const value of palette) {
      expect(value).toMatch(/^#[0-9a-f]{6}$/);
    }
  });

  it('preserves legacy and custom colors', () => {
    expect(normalizeBotAvatarColor('#EF5350')).toBe('#ef5350');
    expect(normalizeBotAvatarColor('#5088ef')).toBe('#5088ef');
    expect(normalizeBotAvatarColor('#8c8c8f')).toBe('#8c8c8f');
  });

  it('keeps automatic colors unset and rejects invalid values', () => {
    expect(normalizeBotAvatarColor()).toBeUndefined();
    expect(normalizeBotAvatarColor('red')).toBeUndefined();
  });
});
