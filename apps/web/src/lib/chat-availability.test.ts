import { describe, expect, it } from 'vitest';
import type { Bot } from '../types';
import { canStartQueuedChat } from './chat-availability';

const bot = { id: 'bot-1', lifecycleStatus: 'enabled', availability: 'available' } as Bot;

describe('queued chat admission', () => {
  it('keeps an admitted follow-up queued while the composer or the bot is not ready', () => {
    expect(canStartQueuedChat(bot, bot.id, false, true, false)).toBe(false);
    expect(canStartQueuedChat(undefined, bot.id, false, false, false)).toBe(false);
    expect(canStartQueuedChat(bot, 'bot-2', false, false, false)).toBe(false);
    expect(canStartQueuedChat(bot, bot.id, true, false, false)).toBe(false);
    expect(canStartQueuedChat(bot, bot.id, false, false, true)).toBe(false);
    expect(canStartQueuedChat({ ...bot, availability: 'paused' }, bot.id, false, false, false)).toBe(false);
  });

  it('starts the admitted follow-up once the same bot is ready', () => {
    expect(canStartQueuedChat(bot, bot.id, false, false, false)).toBe(true);
  });
});
