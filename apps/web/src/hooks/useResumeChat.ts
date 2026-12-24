import { useEffect, type Dispatch, type RefObject, type SetStateAction } from 'react';
import { GatewayRequestError, type GatewayClient } from '@qorkbot/sdk';
import type { UiMessage } from '../types';
import { appendChatDelta, commitChatSegment, updateChatTool } from '../lib/chat-stream-state';
import { forgetChat, pendingChatId } from '../lib/pending-chat';
import { gatewayErrorMessage } from '../lib/format';

type Setter<T> = Dispatch<SetStateAction<T>>;
interface Context {
  client?: GatewayClient; botId: string | null; loadedBotId: string | null; loading: boolean; preview: boolean;
  selectedBotRef: RefObject<string | null>;
  activeRequestRef: RefObject<{ controller: AbortController; botId: string; requestId?: string; stopping?: boolean; streamEnded?: boolean } | undefined>;
  setSending: Setter<boolean>; setMessages: Setter<UiMessage[]>; setMessagesError: Setter<string | undefined>;
  loadRealConversation: (botId: string, signal: AbortSignal, showSkeleton: boolean) => Promise<void>;
}

export function useResumeChat({ client, botId, loadedBotId, loading, preview, selectedBotRef,
  activeRequestRef, setSending, setMessages, setMessagesError, loadRealConversation }: Context) {
  useEffect(() => {
    if (!client || !botId || loadedBotId !== botId || loading || preview || activeRequestRef.current) return;
    const requestId = pendingChatId(botId);
    if (!requestId) return;
    const controller = new AbortController();
    activeRequestRef.current = { controller, botId, requestId };
    setSending(true);
    setMessagesError(undefined);
    const prefix = `assistant-resume-${requestId}-`;
    const current = () => !controller.signal.aborted && selectedBotRef.current === botId;
    const pause = () => new Promise<void>(resolve => {
      const timer = window.setTimeout(done, 1500);
      function done() { window.clearTimeout(timer); controller.signal.removeEventListener('abort', done); resolve(); }
      controller.signal.addEventListener('abort', done, { once: true });
    });
    void (async () => {
      let missing = 0;
      while (current()) {
        // Each attachment starts with a fresh snapshot of the current segment.
        setMessages(old => old.filter(message => !message.id.startsWith(prefix)));
        let index = 0;
        const id = () => prefix + index;
        try {
          await client.resumeChat({
            botId, requestId, signal: controller.signal,
            onDelta(delta) {
              if (!current()) return;
              const key = id();
              setMessages(old => old.some(message => message.runId === delta.runId
                && message.role === 'assistant' && !message.toolNames?.length)
                ? old : appendChatDelta(old, key, delta.text));
            },
            onSegment(segment) {
              if (!current()) return;
              const key = id();
              index++;
              setMessages(old => old.some(message => message.id === `segment-${segment.segmentId}`)
                ? old.filter(message => message.id !== key) : commitChatSegment(old, key, segment));
            },
            onToolStatus(tool) {
              if (current()) setMessages(old => updateChatTool(old, tool.toolCallId, tool.status));
            },
          });
          if (!current()) return;
          forgetChat(botId, requestId);
          setMessages(old => old.map(message => message.id.startsWith(prefix) ? { ...message, streaming: false } : message));
          await loadRealConversation(botId, controller.signal, false);
          return;
        } catch (error) {
          if (!current()) return;
          if (activeRequestRef.current?.controller === controller && activeRequestRef.current.stopping) return;
          if (error instanceof GatewayRequestError && error.status === 404 && ++missing >= 3) {
            forgetChat(botId, requestId);
            setMessagesError('未找到待恢复的回复，它可能已经完成或被清理。请重新载入对话查看最新记录。');
            return;
          }
          if (error instanceof GatewayRequestError && [401, 403].includes(error.status)) {
            setMessagesError(gatewayErrorMessage(error));
            return;
          }
          if (error instanceof GatewayRequestError && ['completion_failed', 'context_limit_exceeded'].includes(error.code)) {
            forgetChat(botId, requestId);
            setMessages(old => old.filter(message => !message.id.startsWith(prefix)));
            await loadRealConversation(botId, controller.signal, false);
            if (current()) setMessagesError(gatewayErrorMessage(error));
            return;
          }
          await pause();
        }
      }
    })().finally(() => {
      if (activeRequestRef.current?.controller === controller) activeRequestRef.current.streamEnded = true;
      if (activeRequestRef.current?.controller === controller && !activeRequestRef.current.stopping) {
        activeRequestRef.current = undefined;
        setSending(false);
      }
    });
    return () => {
      controller.abort();
      if (activeRequestRef.current?.controller === controller) {
        activeRequestRef.current = undefined;
        setSending(false);
      }
    };
  }, [client, botId, loadedBotId, loading, preview, selectedBotRef, activeRequestRef,
    setSending, setMessages, setMessagesError, loadRealConversation]);
}
