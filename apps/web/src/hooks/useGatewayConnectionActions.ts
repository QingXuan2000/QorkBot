import { useCallback, type Dispatch, type SetStateAction, type RefObject } from 'react';
import { GatewayClient } from '@qorkbot/sdk';
import type { Bot, ConnectionSettings, ContextUsage, DialogKind, PendingAttachment, UiMessage } from '../types';
import { clearSessionConnection, saveSessionConnection, validateConnection } from '../lib/connection';
type Setter<T> = Dispatch<SetStateAction<T>>;
interface Context {
  preview: boolean; activeRequestRef: RefObject<{ controller: AbortController; botId: string } | undefined>;
  botsAbortRef: RefObject<AbortController | undefined>; conversationAbortRef: RefObject<AbortController | undefined>;
  setConnection: Setter<ConnectionSettings | undefined>; setListError: Setter<string | undefined>; setDialog: Setter<DialogKind>;
  setBots: Setter<Bot[]>; setSelectedBotId: Setter<string | null>; setMessages: Setter<UiMessage[]>;
  setUsage: Setter<ContextUsage | null>; setComposerValue: Setter<string>; setAttachments: Setter<PendingAttachment[]>;
  setInspectorOpen: Setter<boolean>; setSending: Setter<boolean>;
}
export function useGatewayConnectionActions(context: Context) {
  const { preview, activeRequestRef, botsAbortRef, conversationAbortRef, setConnection, setListError, setDialog,
    setBots, setSelectedBotId, setMessages, setUsage, setComposerValue, setAttachments, setInspectorOpen, setSending } = context;
  const handleConnect = useCallback(async (input: ConnectionSettings, keepDialogOpen = false) => {
    const normalized = validateConnection(input);
    const nextClient = new GatewayClient(normalized);
    await nextClient.listBots();
    saveSessionConnection(normalized);
    if (preview) {
      window.location.assign(window.location.pathname);
      return;
    }
    setConnection(normalized);
    setListError(undefined);
    if (!keepDialogOpen) setDialog(null);
  }, [preview]);

  const handleDisconnect = useCallback(() => {
    activeRequestRef.current?.controller.abort();
    activeRequestRef.current = undefined;
    botsAbortRef.current?.abort();
    conversationAbortRef.current?.abort();
    clearSessionConnection();
    setConnection(undefined);
    setBots([]);
    setSelectedBotId(null);
    setMessages([]);
    setUsage(null);
    setComposerValue('');
    setAttachments([]);
    setInspectorOpen(false);
    setSending(false);
    setListError(undefined);
    setDialog(null);
  }, []);

  return { handleConnect, handleDisconnect };
}
