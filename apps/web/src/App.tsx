import { useFeedback } from './components/FeedbackProvider';
import { useGatewayConnectionActions } from './hooks/useGatewayConnectionActions';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { GatewayClient, GatewayRequestError } from '@qorkbot/sdk';
import { BotGate } from './components/BotGate';
import { BotSearch } from './components/BotSearch';
import { Composer } from './components/Composer';
import { CreateBotDialog } from './components/CreateBotDialog';
import { GatewaySettingsDialog } from './components/GatewaySettingsDialog';
import { ConnectionDialog } from './components/ConnectionDialog';
import { ConversationView } from './components/ConversationView';
import { Inspector } from './components/Inspector';
import { Sidebar } from './components/Sidebar';
import { TopBar } from './components/TopBar';
import { ToolApprovals } from './components/ToolApprovals';
import { useTheme } from './hooks/useTheme';
import { useStreamingOutput } from './hooks/useStreamingOutput';
import { useBrowserNotifications } from './plugins/browser-notifications';
import { adminErrorMessage, adminRequest, createBotThroughAdmin } from './lib/admin';
import {
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENT_COUNT,
  MAX_TOTAL_ATTACHMENT_BYTES,
  readAttachment,
  totalAttachmentBytes,
} from './lib/attachments';
import { compactAssistantMessage } from './lib/conversation-messages';
import { useConversationLoader } from './hooks/useConversationLoader';
import { useResumeChat } from './hooks/useResumeChat';
import { sendDisabledReason } from './lib/chat-availability';
import { useChatSend } from './hooks/useChatSend';
import { forgetChat } from './lib/pending-chat';
import {
  loadInitialConnection,
} from './lib/connection';
import {
  gatewayErrorMessage,
  isAbortError,
} from './lib/format';
import type {
  Bot,
  ConnectionSettings,
  ContextUsage,
  CreateBotInput,
  DialogKind,
  PendingAttachment,
  UiMessage,
} from './types';

const GATEWAY_SELECTION_KEY = 'qorkbot.web.selectedBot.gateway';
function selectionStorageKey(preview: boolean): string {
  return GATEWAY_SELECTION_KEY;
}

function readSelectedBotId(preview: boolean, bots: Bot[]): string | null {
  try {
    const saved = sessionStorage.getItem(selectionStorageKey(preview));
    return saved && bots.some((bot) => bot.id === saved) ? saved : null;
  } catch {
    return null;
  }
}

function storeSelectedBotId(preview: boolean, botId: string | null): void {
  try {
    if (botId) sessionStorage.setItem(selectionStorageKey(preview), botId);
    else sessionStorage.removeItem(selectionStorageKey(preview));
  } catch {
    // Selection remains valid for the current page even when storage is blocked.
  }
}

export function App() {
  const { confirm, notify } = useFeedback();
  const preview = false;
  const theme = useTheme();
  const [streamingOutput, setStreamingOutput] = useStreamingOutput();
  const initialBots: Bot[] = [];
  const [connection, setConnection] = useState<ConnectionSettings | undefined>(
    () => (preview ? undefined : loadInitialConnection()),
  );
  const client = useMemo(() => {
    if (!connection) return undefined;
    try {
      return new GatewayClient(connection);
    } catch {
      return undefined;
    }
  }, [connection]);

  const [bots, setBots] = useState<Bot[]>(initialBots);
  const [botsLoading, setBotsLoading] = useState(!preview);
  const [listError, setListError] = useState<string>();
  const [botQuery, setBotQuery] = useState('');
  const [selectedBotId, setSelectedBotId] = useState<string | null>(
    () => readSelectedBotId(preview, initialBots),
  );
  const [messages, setMessages] = useState<UiMessage[]>([]);
  const [messagesLoading, setMessagesLoading] = useState(false);
  const [loadedConversationBotId, setLoadedConversationBotId] = useState<string | null>(null);
  const [messagesError, setMessagesError] = useState<string>();
  const [usage, setUsage] = useState<ContextUsage | null>(null);
  const [composerValue, setComposerValue] = useState('');
  const [attachments, setAttachments] = useState<PendingAttachment[]>([]);
  const [attachmentsBusy, setAttachmentsBusy] = useState(false);
  const [sending, setSending] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(
    () => window.matchMedia('(min-width: 901px)').matches,
  );
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [dialog, setDialog] = useState<DialogKind>(null);
  const [actionNotice, setActionNotice] = useState<{ message: string; tone: 'success' | 'info' | 'error' }>();
  const [restartingGateway, setRestartingGateway] = useState(false);

  const restartGateway = async () => {
    if (restartingGateway || !await confirm('重启 Gateway 会中断正在运行的任务。确定重启？')) return;
    setRestartingGateway(true);
    try {
      await adminRequest('POST', '/api/ops/restart', {});
      setActionNotice({ message: 'Gateway 正在重启…', tone: 'info' });
      for (let attempt = 0; attempt < 30; attempt++) {
        await new Promise((resolve) => window.setTimeout(resolve, 1000));
        try {
          await adminRequest('GET', '/api/ops/status');
          setActionNotice({ message: 'Gateway 已恢复连接。', tone: 'success' });
          return;
        } catch { /* Gateway may still be starting. */ }
      }
      setActionNotice({ message: 'Gateway 尚未恢复。请查看启动终端或 Gateway 日志。', tone: 'error' });
    } catch (error) {
      setActionNotice({ message: '重启未完成：' + adminErrorMessage(error), tone: 'error' });
    } finally {
      setRestartingGateway(false);
    }
  };

  const selectedBot = useMemo(
    () => bots.find((bot) => bot.id === selectedBotId),
    [bots, selectedBotId],
  );
  const selectedBotRef = useRef<string | null>(selectedBotId);
  const botsAbortRef = useRef<AbortController | undefined>(undefined);
  const conversationAbortRef = useRef<AbortController | undefined>(undefined);
  const activeRequestRef = useRef<{ controller: AbortController; botId: string; requestId?: string; stopping?: boolean; streamEnded?: boolean } | undefined>(undefined);
  const composerValueRef = useRef(composerValue);
  const attachmentsRef = useRef(attachments);

  const updateBotLastAssistantMessage = useCallback((botId: string, content: string | null) => {
    const lastAssistantMessage = compactAssistantMessage(content);
    setBots((current) => {
      const index = current.findIndex((bot) => bot.id === botId);
      if (index < 0 || current[index]?.lastAssistantMessage === lastAssistantMessage) return current;
      return current.map((bot, botIndex) => (
        botIndex === index ? { ...bot, lastAssistantMessage } : bot
      ));
    });
  }, []);

  useEffect(() => {
    selectedBotRef.current = selectedBotId;
    storeSelectedBotId(preview, selectedBotId);
  }, [preview, selectedBotId]);

  useEffect(() => {
    if (!inspectorOpen) return undefined;

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (
        target.closest('.inspector')
        || target.closest('[data-inspector-toggle]')
        || target.closest('.bot-list, .bot-search-result')
      ) {
        return;
      }
      setInspectorOpen(false);
    };

    document.addEventListener('pointerdown', handlePointerDown, true);
    return () => document.removeEventListener('pointerdown', handlePointerDown, true);
  }, [inspectorOpen]);

  useEffect(() => {
    composerValueRef.current = composerValue;
  }, [composerValue]);

  useEffect(() => {
    attachmentsRef.current = attachments;
  }, [attachments]);

  useEffect(() => () => {
    botsAbortRef.current?.abort();
    conversationAbortRef.current?.abort();
    activeRequestRef.current?.controller.abort();
  }, []);

  const reloadBots = useCallback(async (silent = false) => {
    if (!client) {
      setBots([]);
      setSelectedBotId(null);
      setBotsLoading(false);
      setListError(undefined);
      return;
    }
    botsAbortRef.current?.abort();
    const controller = new AbortController();
    botsAbortRef.current = controller;
    if (!silent) setBotsLoading(true);
    setListError(undefined);
    try {
      const nextBots = await client.listBots(controller.signal);
      if (controller.signal.aborted) return;
      setBots(nextBots);
      setSelectedBotId((current) => (
        current && nextBots.some((bot) => bot.id === current) ? current : null
      ));
    } catch (error) {
      if (controller.signal.aborted || isAbortError(error)) return;
      setListError(gatewayErrorMessage(error));
    } finally {
      if (botsAbortRef.current === controller) setBotsLoading(false);
    }
  }, [client, preview]);

  useEffect(() => {
    if (preview || !client) return;
    const needsRefresh = Boolean(listError) || bots.some((bot) =>
      bot.lifecycleStatus === 'enabled' && ['unavailable', 'recovering', 'busy'].includes(bot.availability));
    const refresh = () => { void reloadBots(true); };
    window.addEventListener('focus', refresh);
    const timer = needsRefresh ? window.setInterval(refresh, 5000) : undefined;
    return () => {
      window.removeEventListener('focus', refresh);
      if (timer !== undefined) window.clearInterval(timer);
    };
  }, [bots, client, listError, preview, reloadBots]);

  useEffect(() => {
    void reloadBots();
    return () => botsAbortRef.current?.abort();
  }, [preview, reloadBots]);

  useEffect(() => {
    if (botsLoading || selectedBotId === null || selectedBot) return;
    setSelectedBotId(null);
  }, [botsLoading, selectedBot, selectedBotId]);

  const { loadRealConversation, restoreCachedConversation } = useConversationLoader({
    client, selectedBotRef, setMessages, setUsage, setMessagesError, setMessagesLoading,
    setLoadedConversationBotId, updateBotLastAssistantMessage,
  });
  useResumeChat({
    client, botId: selectedBotId, loadedBotId: loadedConversationBotId, loading: messagesLoading,
    preview, selectedBotRef, activeRequestRef, setSending, setMessages, setMessagesError, loadRealConversation,
  });

  const selectedBotRecordId = selectedBot?.id;

  useEffect(() => {
    conversationAbortRef.current?.abort();
    setMessagesError(undefined);
    if (!selectedBotId || !selectedBotRecordId) {
      setMessages([]);
      setUsage(null);
      setMessagesLoading(false);
      return;
    }
    if (!client) return;
    const controller = new AbortController();
    conversationAbortRef.current = controller;
    void loadRealConversation(selectedBotRecordId, controller.signal, true);
    return () => controller.abort();
  }, [
    client,
    loadRealConversation,
    preview,
    selectedBotId,
    selectedBotRecordId,
    updateBotLastAssistantMessage,
  ]);

  const requestStopWaiting = useCallback(async () => {
    const active = activeRequestRef.current;
    if (!active || active.stopping) return;
    active.stopping = true;
    try {
      let stoppingRunId: string | undefined;
      if (!preview) {
        if (!client || !active.requestId) throw new Error('当前任务尚未提交，请稍后重试。');
        let result;
        for (let attempt = 0; ; attempt++) {
          try {
            result = await client.getChatResult(active.botId, active.requestId);
            break;
          } catch (error) {
            if (!(error instanceof GatewayRequestError) || error.status !== 404 || attempt >= 5
              || activeRequestRef.current !== active) throw error;
            await new Promise(resolve => window.setTimeout(resolve, 250));
          }
        }
        if (['queued', 'running', 'cancelling', 'recovering', 'awaiting_approval'].includes(result.status)) {
          const stopped = await client.stopRun(result.runId);
          if (['queued', 'running', 'cancelling', 'recovering', 'awaiting_approval'].includes(stopped.status)) {
            stoppingRunId = stopped.runId;
          }
        }
      }
      if (activeRequestRef.current !== active) return;
      active.controller.abort();
      if (active.requestId) forgetChat(active.botId, active.requestId);
      activeRequestRef.current = undefined;
      setSending(false);
      if (selectedBotRef.current === active.botId) {
        setMessages(current => current.map(message => ({
          ...message,
          ...(message.streaming ? { streaming: false } : {}),
          ...(message.state === 'sending' ? { state: 'sent' as const } : {}),
        })));
        setMessagesError(undefined);
        if (!preview) {
          conversationAbortRef.current?.abort();
          const controller = new AbortController();
          conversationAbortRef.current = controller;
          void loadRealConversation(active.botId, controller.signal, false);
          if (client && stoppingRunId) {
            const runId = stoppingRunId;
            void (async () => {
              for (let attempt = 0; attempt < 60; attempt++) {
                await new Promise(resolve => window.setTimeout(resolve, 1000));
                if (selectedBotRef.current !== active.botId || activeRequestRef.current) return;
                try {
                  const run = await client.getRun(runId);
                  if (['queued', 'running', 'cancelling', 'recovering', 'awaiting_approval'].includes(run.status)) continue;
                  if (selectedBotRef.current !== active.botId || activeRequestRef.current) return;
                  conversationAbortRef.current?.abort();
                  const refresh = new AbortController();
                  conversationAbortRef.current = refresh;
                  await loadRealConversation(active.botId, refresh.signal, false);
                  return;
                } catch { /* Retry observing the committed run state. */ }
              }
            })();
          }
        }
      }
    } catch (error) {
      active.stopping = false;
      if (activeRequestRef.current === active) {
        notify('停止生成未成功：' + gatewayErrorMessage(error), 'error');
        if (active.streamEnded) {
          active.controller.abort();
          activeRequestRef.current = undefined;
          setSending(false);
          if (selectedBotRef.current === active.botId) {
            const controller = new AbortController();
            conversationAbortRef.current?.abort();
            conversationAbortRef.current = controller;
            void loadRealConversation(active.botId, controller.signal, false);
          }
        }
      }
    }
  }, [client, preview, loadRealConversation, notify]);

  const handleSelectBot = useCallback((botId: string) => {
    if (botId === selectedBotRef.current) {
      if (!window.matchMedia('(min-width: 901px)').matches) setSidebarOpen(false);
      return;
    }
    if (activeRequestRef.current) {
      activeRequestRef.current.controller.abort();
      activeRequestRef.current = undefined;
      setSending(false);
    }
    restoreCachedConversation(botId);
    setSelectedBotId(botId);
    setMessagesError(undefined);
    setComposerValue('');
    setAttachments([]);
    if (!window.matchMedia('(min-width: 901px)').matches) setSidebarOpen(false);
  }, [restoreCachedConversation]);

  useBrowserNotifications(preview ? undefined : client, handleSelectBot);

  const handleReloadConversation = useCallback(() => {
    if (!selectedBotId || !selectedBot) return;
    if (!client) return;
    conversationAbortRef.current?.abort();
    const controller = new AbortController();
    conversationAbortRef.current = controller;
    void loadRealConversation(selectedBot.id, controller.signal, !activeRequestRef.current);
  }, [
    client,
    loadRealConversation,
    preview,
    selectedBot,
    selectedBotId,
    updateBotLastAssistantMessage,
  ]);

  const handleAddFiles = useCallback(async (files: File[]) => {
    if (!files.length) return;
    const availableCount = MAX_ATTACHMENT_COUNT - attachmentsRef.current.length;
    if (availableCount <= 0) {
      setActionNotice({ message: `每条消息最多添加 ${MAX_ATTACHMENT_COUNT} 个附件。`, tone: 'error' });
      return;
    }
    const accepted = files.slice(0, availableCount);
    if (accepted.length < files.length) {
      setActionNotice({ message: `只添加了前 ${availableCount} 个附件；每条消息最多 ${MAX_ATTACHMENT_COUNT} 个。`, tone: 'info' });
    }
    const oversized = accepted.find((file) => file.size > MAX_ATTACHMENT_BYTES);
    if (oversized) {
      setActionNotice({ message: `无法添加 ${oversized.name}：单个文件不能超过 3 MB。`, tone: 'error' });
      return;
    }
    const nextTotal = totalAttachmentBytes(attachmentsRef.current)
      + accepted.reduce((sum, file) => sum + file.size, 0);
    if (nextTotal > MAX_TOTAL_ATTACHMENT_BYTES) {
      setActionNotice({ message: '附件总大小不能超过 4 MB。请移除部分文件后再试。', tone: 'error' });
      return;
    }
    setAttachmentsBusy(true);
    try {
      const pending = await Promise.all(accepted.map(readAttachment));
      setAttachments((current) => {
        const room = Math.max(0, MAX_ATTACHMENT_COUNT - current.length);
        return [...current, ...pending.slice(0, room)];
      });
      if (accepted.length === files.length) setActionNotice(undefined);
    } catch (error) {
      setActionNotice({
        message: error instanceof Error && /[\u3400-\u9fff]/.test(error.message)
          ? error.message
          : '读取附件失败。请确认文件仍可访问，然后重新添加。',
        tone: 'error',
      });
    } finally {
      setAttachmentsBusy(false);
    }
  }, []);

  const { handleSend, queued } = useChatSend({
    selectedBot, selectedBotId, sending, attachmentsBusy, composerValue, attachments, preview, client, streamingOutput,
    selectedBotRef, activeRequestRef, composerValueRef, attachmentsRef, conversationAbortRef,
    setSending, setMessages, setMessagesError, setComposerValue, setAttachments, setUsage,
    updateBotLastAssistantMessage, loadRealConversation,
  });

  const { handleConnect, handleDisconnect } = useGatewayConnectionActions({
    preview, activeRequestRef, botsAbortRef, conversationAbortRef, setConnection, setListError, setDialog,
    setBots, setSelectedBotId, setMessages, setUsage, setComposerValue, setAttachments, setInspectorOpen, setSending,
  });

  const handleOpenCreateBot = useCallback(() => {
    if (!preview && !client) {
      setActionNotice({ message: '请先连接 Gateway，再创建 Bot。', tone: 'info' });
      setDialog('connection');
      return;
    }
    setDialog('create-bot');
  }, [client, preview]);

  const handleCreateBot = useCallback(async (input: CreateBotInput) => {
    if (!client) throw new Error('请先连接 Gateway。');
    const created = await createBotThroughAdmin(input) as { id?: unknown };
    const nextBots = await client.listBots();
    setBots(nextBots);
    const createdId = typeof created.id === 'string'
      && nextBots.some((bot) => bot.id === created.id)
      ? created.id
      : nextBots.find((bot) => (
        bot.name === input.name && !bots.some((existing) => existing.id === bot.id)
      ))?.id;
    if (!createdId) {
      throw new Error('Bot 已创建，但当前 Client API Key 无法读取它。请给 Key 授权后刷新 Bot 列表。');
    }
    setSelectedBotId(createdId);
    setInspectorOpen(false);
    setComposerValue('');
    setAttachments([]);
    setDialog(null);
    setListError(undefined);
  }, [bots, client, preview]);

  const connected = preview || Boolean(connection) && !listError;
  const disabledReason = selectedBot ? sendDisabledReason(selectedBot) : undefined;
  useEffect(() => {
    if (actionNotice) { notify(actionNotice.message, actionNotice.tone); setActionNotice(undefined); }
  }, [actionNotice, notify]);
  useEffect(() => { if (listError) notify(listError, 'error'); }, [listError, notify]);

  const conversationComposer = selectedBot ? (
    <>
    {client && !preview ? <ToolApprovals key={selectedBot.id} client={client} botId={selectedBot.id} /> : null}
    <Composer
      bot={selectedBot}
      value={composerValue}
      attachments={attachments}
      attachmentsBusy={attachmentsBusy}
      sending={sending}
      queued={queued.map(item => ({ id: item.requestId, text: item.text || '附件' }))}
      disabledReason={disabledReason}
      onChange={setComposerValue}
      onSubmit={() => { void handleSend(); }}
      onStop={() => { void requestStopWaiting(); }}
      onAddFiles={(files) => { void handleAddFiles(files); }}
      onRemoveAttachment={(id) => setAttachments((current) => (
        current.filter((attachment) => attachment.id !== id)
      ))}
    />
    </>
  ) : null;

  let mainContent;
  if (selectedBot) {
    mainContent = (
      <ConversationView
        composer={conversationComposer}
        key={selectedBot.id}
        bot={selectedBot}
        messages={messages}
        loading={messagesLoading || loadedConversationBotId !== selectedBot.id}
        error={messagesError}
        sending={sending}
        onReload={handleReloadConversation}
      />
    );
  } else {
    mainContent = (
      <BotGate />
    );
  }

  return (
    <div className={`app-shell${sidebarOpen ? '' : ' sidebar-collapsed'}`}>
      <Sidebar
        open={sidebarOpen}
        bots={bots}
        selectedBotId={selectedBotId}
        workingBotId={sending ? selectedBotId : null}
        loading={botsLoading}
        preview={preview}
        connected={connected}
        themePreference={theme.preference}
        themeResolved={theme.resolved}
        onClose={() => setSidebarOpen(false)}
        onSelectBot={handleSelectBot}
        preferenceScope={preview ? 'preview' : connection?.baseUrl ?? 'disconnected'}
        onBotsChanged={() => { void reloadBots(true); }}
        onCreateBot={handleOpenCreateBot}
        onOpenConnection={() => setDialog('connection')}
        onRestartGateway={() => { void restartGateway(); }}
        restarting={restartingGateway}
        onOpenSettings={() => setDialog('gateway-settings')}
        onRefresh={() => { void reloadBots(); }}
        onCycleTheme={theme.cycleTheme}
      />
      <button
        className="sidebar-backdrop"
        type="button"
        aria-label="关闭 Bot 选择器"
        tabIndex={sidebarOpen ? 0 : -1}
        onClick={() => setSidebarOpen(false)}
      />

      <div className="app-stage">
        <TopBar
          search={<BotSearch value={botQuery} onChange={setBotQuery} bots={bots} onSelect={handleSelectBot} />}
          sidebarOpen={sidebarOpen}
          selectedBot={selectedBot}
          inspectorOpen={inspectorOpen}
          onToggleSidebar={() => setSidebarOpen((open) => !open)}
          onToggleInspector={() => setInspectorOpen((open) => !open)}
        />


        <div className="app-workspace">
          <main className={selectedBot ? 'main-pane' : 'main-pane page-enter'} key={selectedBotId ?? 'bot-gate'}>{mainContent}</main>
          <Inspector
            open={inspectorOpen}
            bot={selectedBot}
            usage={usage}
            onClose={() => setInspectorOpen(false)}
          />
        </div>
      </div>

      <ConnectionDialog
        open={dialog === 'connection'}
        preview={preview}
        current={connection}
        onClose={() => setDialog(null)}
        onConnect={handleConnect}
        onDisconnect={handleDisconnect}
      />
      <CreateBotDialog
        open={dialog === 'create-bot'}
        preview={preview}
        onClose={() => setDialog(null)}
        onSubmit={handleCreateBot}
      />
      <GatewaySettingsDialog
        open={dialog === 'gateway-settings'}
        preview={preview}
        current={connection}
        themePreference={theme.preference}
        streamingOutput={streamingOutput}
        selectedBotId={selectedBotId}
        onClose={() => {
          setDialog(null);
          void reloadBots();
        }}
        onConnect={(settings) => handleConnect(settings, true)}
        onDisconnect={handleDisconnect}
        onThemeChange={theme.setPreference}
        onStreamingOutputChange={setStreamingOutput}
      />
    </div>
  );
}
