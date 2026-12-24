const PREFIX = 'qorkbot.web.pendingChat.';

// Store only the idempotency key. The Gateway owns the actual run and text.
export function pendingChatId(botId: string): string | null {
  try { return localStorage.getItem(PREFIX + botId); } catch { return null; }
}
export function rememberChat(botId: string, requestId: string): void {
  try { localStorage.setItem(PREFIX + botId, requestId); } catch { /* Storage may be unavailable. */ }
}
export function forgetChat(botId: string, requestId: string): void {
  try {
    if (localStorage.getItem(PREFIX + botId) === requestId) localStorage.removeItem(PREFIX + botId);
  } catch { /* Storage may be unavailable. */ }
}
