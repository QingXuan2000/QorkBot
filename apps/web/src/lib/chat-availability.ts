import type { Bot } from '../types';
export function sendDisabledReason(bot: Bot): string | undefined {
  if (bot.lifecycleStatus !== 'enabled') return '该 Bot 当前未启用，请先恢复后再发送。';
  if (bot.availability === 'unavailable') return '该 Bot 当前不可用。';
  if (bot.availability === 'recovering') return '该 Bot 正在恢复，完成后即可继续。';
  if (bot.availability === 'paused') return '该 Bot 已暂停。';
  return undefined;
}

