import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction, type RefObject } from 'react';
import type { GatewayClient, BotChatSegment, BotChatToolStatus } from '@qorkbot/sdk';
import type { Bot, ContextUsage, PendingAttachment, UiMessage } from '../types';
import { attachmentPreviewUrl, toMessageParts } from '../lib/attachments';
import { appendChatDelta, commitChatSegment, completeChat, updateChatTool } from '../lib/chat-stream-state';
import { canStartQueuedChat, sendDisabledReason } from '../lib/chat-availability';
import {
  isDefinitiveSendFailure,
  isPendingReplyOutcome,
  isSettledReplyFailure,
  shouldRestoreDraft,
} from '../lib/chat-errors';
import { createMessageId, gatewayErrorMessage, isAbortError } from '../lib/format';
import { rememberChat, forgetChat } from '../lib/pending-chat';

type Setter<T> = Dispatch<SetStateAction<T>>;
interface ChatSendContext {
  selectedBot: Bot | undefined; selectedBotId: string | null; sending: boolean; attachmentsBusy: boolean;
  composerValue: string; attachments: PendingAttachment[]; preview: boolean; client: GatewayClient | undefined; streamingOutput: boolean;
  selectedBotRef: RefObject<string | null>;
  activeRequestRef: RefObject<{ controller: AbortController; botId: string; requestId?: string; stopping?: boolean; streamEnded?: boolean } | undefined>;
  composerValueRef: RefObject<string>; attachmentsRef: RefObject<PendingAttachment[]>;
  conversationAbortRef: RefObject<AbortController | undefined>;
  setSending: Setter<boolean>; setMessages: Setter<UiMessage[]>; setMessagesError: Setter<string | undefined>;
  setComposerValue: Setter<string>; setAttachments: Setter<PendingAttachment[]>; setUsage: Setter<ContextUsage | null>;
  updateBotLastAssistantMessage: (botId: string, content: string | null) => void;
  loadRealConversation: (botId: string, signal: AbortSignal, showSkeleton: boolean) => Promise<void>;
}
export function useChatSend(context: ChatSendContext) {
  const {
    selectedBot, selectedBotId, sending, attachmentsBusy, composerValue, attachments, preview, client, streamingOutput,
    selectedBotRef, activeRequestRef, composerValueRef, attachmentsRef, conversationAbortRef,
    setSending, setMessages, setMessagesError, setComposerValue, setAttachments, setUsage,
    updateBotLastAssistantMessage, loadRealConversation,
  } = context;
  type FollowUp = { botId: string; text: string; attachments: PendingAttachment[]; requestId: string; runId?: string };
  const [queued, setQueued] = useState<FollowUp[]>([]);
  const admitting = useRef(false);
  const execute = useCallback(async (followUp?: FollowUp) => {
    if (
      !selectedBot
      || !selectedBotId
      || sending
      || activeRequestRef.current
      || attachmentsBusy
      || sendDisabledReason(selectedBot)
      || (followUp && followUp.botId !== selectedBotId)
    ) return;
    const text = followUp ? followUp.text : composerValue.trim();
    const draftAttachments = followUp ? followUp.attachments : [...attachments];
    if (!text && draftAttachments.length === 0) return;

    const botId = selectedBot.id;
    const optimisticId = createMessageId('user');
    const controller = new AbortController();
    activeRequestRef.current = { controller, botId };
    setSending(true);
    setMessagesError(undefined);
    setMessages((current) => followUp?.runId && current.some(message => message.role === 'user' && message.runId === followUp.runId)
      ? current : [
      ...current,
      {
        id: optimisticId,
        role: 'user',
        content: text,
        state: 'sending',
        ...(draftAttachments.length
          ? {
              attachments: draftAttachments.map((attachment) => ({
                name: attachment.name,
                previewUrl: attachmentPreviewUrl(attachment),
              })),
            }
          : {}),
      },
    ]);
    if (!followUp) {
      setComposerValue('');
      setAttachments([]);
    }

    let pendingRequestId: string | undefined;
    try {
      if (!client) throw new Error('请先连接 Gateway。');
      const parts = toMessageParts(draftAttachments);
      const requestId = followUp?.requestId ?? createMessageId('chat');
      pendingRequestId = requestId;
      if (activeRequestRef.current?.controller === controller) activeRequestRef.current.requestId = requestId;
      rememberChat(botId, requestId);
      let segmentIndex = 0;
      const provisionalId = () => `assistant-stream-${requestId}-${segmentIndex}`;
      let pendingText = '';
      let deltaFrame: number | null = null;
      const flushDelta = () => {
        if (deltaFrame !== null) cancelAnimationFrame(deltaFrame);
        deltaFrame = null;
        const text = pendingText;
        pendingText = '';
        if (!text || controller.signal.aborted || selectedBotRef.current !== botId) return;
        const id = provisionalId();
        setMessages(current => appendChatDelta(current, id, text));
      };
      const useStreaming = streamingOutput;
      const callbacks = {
        onDelta(delta: { text: string }) {
          if (controller.signal.aborted || selectedBotRef.current !== botId) return;
          pendingText += delta.text;
          if (deltaFrame === null) deltaFrame = requestAnimationFrame(flushDelta);
        },
        onSegment(segment: BotChatSegment) {
          if (controller.signal.aborted || selectedBotRef.current !== botId) return;
          flushDelta();
          const id = provisionalId();
          segmentIndex += 1;
          setMessages(current => commitChatSegment(current, id, segment));
        },
        onToolStatus(tool: BotChatToolStatus) {
          if (controller.signal.aborted || selectedBotRef.current !== botId) return;
          setMessages(current => updateChatTool(current, tool.toolCallId, tool.status));
        },
      };
      const response = await (followUp ? client.resumeChat({
        botId, requestId, signal: controller.signal, ...callbacks,
      }) : client.chat({
        botId,
        ...(text ? { message: text } : {}),
        ...(parts.length ? { parts } : {}),
        requestId,
        stream: useStreaming,
        signal: controller.signal,
        ...(useStreaming
          ? {
              onDelta(delta: { text: string }) {
                if (controller.signal.aborted || selectedBotRef.current !== botId) return;
                pendingText += delta.text;
                if (deltaFrame === null) deltaFrame = requestAnimationFrame(flushDelta);
              },
              onSegment(segment: BotChatSegment) {
                if (controller.signal.aborted || selectedBotRef.current !== botId) return;
                flushDelta();
                const id = provisionalId();
                segmentIndex += 1;
                setMessages((current) => commitChatSegment(current, id, segment));
              },
              onToolStatus(tool: BotChatToolStatus) {
                if (controller.signal.aborted || selectedBotRef.current !== botId) return;
                setMessages((current) => updateChatTool(current, tool.toolCallId, tool.status));
              },
            }
          : {}),
      })).finally(flushDelta);
      if (controller.signal.aborted || selectedBotRef.current !== botId) return;
      forgetChat(botId, requestId);
      const activeId = provisionalId();
      setMessages((current) => completeChat(current, optimisticId, activeId, response.runId, response.reply));
      updateBotLastAssistantMessage(botId, response.reply);
      setSending(false);
      const refreshController = new AbortController();
      conversationAbortRef.current?.abort();
      conversationAbortRef.current = refreshController;
      void loadRealConversation(botId, refreshController.signal, false);
    } catch (error) {
      if (activeRequestRef.current?.controller === controller && activeRequestRef.current.stopping) return;
      if (controller.signal.aborted || isAbortError(error) || selectedBotRef.current !== botId) return;
      const definitive = isDefinitiveSendFailure(error);
      const settledReplyFailure = isSettledReplyFailure(error);
      const pendingReplyOutcome = isPendingReplyOutcome(error);
      if ((definitive || settledReplyFailure) && pendingRequestId) forgetChat(botId, pendingRequestId);
      setMessages((current) => current.flatMap((message) => {
        if (message.streaming) return [];
        return message.id === optimisticId
          ? [
            {
              ...message,
              state: settledReplyFailure
                ? 'reply_failed' as const
                : definitive ? 'failed' as const : 'uncertain' as const,
            },
          ]
          : [message];
      }));
      setMessagesError(
        definitive || settledReplyFailure || pendingReplyOutcome
          ? gatewayErrorMessage(error)
          : '与 Gateway 的连接在等待回复时中断，暂时无法确认消息是否已经提交。为避免重复发送，请先重新载入对话查看最新回复。',
      );
      if (
        shouldRestoreDraft(error)
        && !composerValueRef.current
        && attachmentsRef.current.length === 0
      ) {
        setComposerValue(text);
        setAttachments(draftAttachments);
      }
      setSending(false);
    } finally {
      if (activeRequestRef.current?.controller === controller) activeRequestRef.current.streamEnded = true;
      if (activeRequestRef.current?.controller === controller && !activeRequestRef.current.stopping) {
        activeRequestRef.current = undefined;
      }
    }
  }, [
    attachments,
    attachmentsBusy,
    client,
    composerValue,
    loadRealConversation,
    preview,
    selectedBot,
    selectedBotId,
    sending,
    streamingOutput,
    updateBotLastAssistantMessage,
  ]);

  const handleSend = useCallback(async () => {
    if (!sending) return execute();
    if (!selectedBot || !selectedBotId || attachmentsBusy || admitting.current || sendDisabledReason(selectedBot)) return;
    const text = composerValue.trim();
    const files = [...attachments];
    if (!text && !files.length) return;
    const requestId = createMessageId('chat');
    const botId = selectedBotId;
    admitting.current = true;
    try {
      let runId: string | undefined;
      if (!preview) {
        if (!client) throw new Error('请先连接 Gateway。');
        const parts = toMessageParts(files);
        const admitted = await client.sendMessage({ botId, ...(text ? { message: text } : {}),
          ...(parts.length ? { parts } : {}), requestId });
        runId = admitted.runId;
      }
      setQueued(current => [...current, { botId, text, attachments: files, requestId, runId }]);
      if (composerValueRef.current === composerValue) setComposerValue('');
      if (attachmentsRef.current === attachments) setAttachments([]);
    } catch (error) {
      setMessagesError('插话未能发送：' + gatewayErrorMessage(error));
    } finally {
      admitting.current = false;
    }
  }, [sending, execute, selectedBot, selectedBotId, attachmentsBusy, composerValue, attachments,
    preview, client, composerValueRef, attachmentsRef, setComposerValue, setAttachments, setMessagesError]);

  useEffect(() => {
    if (!canStartQueuedChat(selectedBot, selectedBotId, sending, attachmentsBusy, !!activeRequestRef.current)) return;
    const next = queued.find(item => item.botId === selectedBotId);
    if (!next) return;
    void execute(next);
    setQueued(current => current.filter(item => item.requestId !== next.requestId));
  }, [sending, attachmentsBusy, selectedBot, selectedBotId, queued, execute, activeRequestRef]);

  return { handleSend, queued: queued.filter(item => item.botId === selectedBotId) };
}
