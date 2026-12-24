import { useCallback, useRef, type Dispatch, type SetStateAction, type RefObject } from 'react';
import { GatewayRequestError, type GatewayClient } from '@qorkbot/sdk';
import type { ContextUsage, UiMessage } from '../types';
import { latestAssistantMessagePreview, mapMessages } from '../lib/conversation-messages';
import { reconcileConversation } from '../lib/chat-stream-state';
import { gatewayErrorMessage, isAbortError } from '../lib/format';
type Setter<T> = Dispatch<SetStateAction<T>>;
interface Context {
  client: GatewayClient | undefined; selectedBotRef: RefObject<string | null>;
  setMessages: Setter<UiMessage[]>; setUsage: Setter<ContextUsage | null>; setMessagesError: Setter<string | undefined>;
  setMessagesLoading: Setter<boolean>; setLoadedConversationBotId: Setter<string | null>;
  updateBotLastAssistantMessage: (botId: string, content: string | null) => void;
}
export function useConversationLoader(context: Context) {
  const { client, selectedBotRef, setMessages, setUsage, setMessagesError, setMessagesLoading,
    setLoadedConversationBotId, updateBotLastAssistantMessage } = context;
  const cache = useRef({ client, entries: new Map<string, { messages: UiMessage[]; usage: ContextUsage | null }>() });
  if (cache.current.client !== client) cache.current = { client, entries: new Map() };
  const restoreCachedConversation = useCallback((botId: string) => {
    const entry = cache.current.entries.get(botId);
    if (!entry) return false;
    setMessages(entry.messages);
    setUsage(entry.usage);
    setMessagesError(undefined);
    setLoadedConversationBotId(botId);
    setMessagesLoading(false);
    return true;
  }, [setMessages, setUsage, setMessagesError, setLoadedConversationBotId, setMessagesLoading]);
  const loadRealConversation = useCallback(async (
    botId: string,
    signal: AbortSignal,
    showSkeleton: boolean,
  ) => {
    if (!client) return;
    const restored = showSkeleton && restoreCachedConversation(botId);
    if (showSkeleton && !restored) {
      setMessages([]);
      setUsage(null);
      setMessagesError(undefined);
      setMessagesLoading(true);
    }
    try {
      const readMessages = async () => {
        for (let attempt = 0; ; attempt++) {
          try { return await client.getMessages(botId, signal); }
          catch (error) {
            if (signal.aborted || attempt >= 2 || error instanceof GatewayRequestError && error.status < 500 && error.status !== 429) throw error;
            await new Promise<void>((resolve) => window.setTimeout(resolve, 300 * (attempt + 1)));
            signal.throwIfAborted();
          }
        }
      };
      const [records, nextUsage] = await Promise.all([
        readMessages(),
        client.getContextUsage(botId, signal).catch((error: unknown) => {
          if (isAbortError(error)) throw error;
          return null;
        }),
      ]);
      if (signal.aborted || selectedBotRef.current !== botId) return;
      const mappedMessages = mapMessages(records);
      const entries = cache.current.entries;
      entries.delete(botId);
      entries.set(botId, { messages: mappedMessages, usage: nextUsage });
      if (entries.size > 20) entries.delete(entries.keys().next().value!);
      setMessages(current => showSkeleton ? mappedMessages : reconcileConversation(current, mappedMessages));
      setLoadedConversationBotId(botId);
      updateBotLastAssistantMessage(botId, latestAssistantMessagePreview(mappedMessages));
      setUsage(nextUsage);
      setMessagesError(undefined);
    } catch (error) {
      if (signal.aborted || isAbortError(error) || selectedBotRef.current !== botId) return;
      setLoadedConversationBotId(botId);
      setMessagesError(
        showSkeleton
          ? `无法载入对话：${gatewayErrorMessage(error)}`
          : `回复已显示，但对话记录尚未完全同步：${gatewayErrorMessage(error)}`,
      );
    } finally {
      if (!signal.aborted && selectedBotRef.current === botId) setMessagesLoading(false);
    }
  }, [client, updateBotLastAssistantMessage, restoreCachedConversation]);

  return { loadRealConversation, restoreCachedConversation };
}
