import { useEffect, useState } from 'react';
import { GatewayRequestError, type GatewayClient } from '@qorkbot/sdk';
import { gatewayErrorMessage } from '../lib/format';
export type Approval = Awaited<ReturnType<GatewayClient['listToolApprovals']>>[number];
export function useToolApprovals(client: GatewayClient, botId: string) {
  const [items, setItems] = useState<Approval[]>([]);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      try {
        const next = await client.listToolApprovals(botId, controller.signal);
        if (!controller.signal.aborted) {
          setItems(next);
          setError(undefined);
        }
      } catch (cause) {
        if (controller.signal.aborted) return;
        setError(gatewayErrorMessage(cause));
        if (cause instanceof GatewayRequestError && [401, 403, 404].includes(cause.status)) return;
      }
      if (!controller.signal.aborted) timer = setTimeout(() => { void poll(); }, 3000);
    };
    void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [client, botId]);

  const decide = async (item: Approval, decision: 'approve' | 'deny', grantScope: 'once' | 'session' | 'always' = 'once') => {
    setBusy(item.approvalId);
    setError(undefined);
    try {
      await client.decideToolApproval(botId, item.approvalId, {
        decision, ...(decision === 'approve' ? { grantScope } : {}),
        ...(decision === 'approve' && item.toolName === 'ask_user' ? { answer: answers[item.approvalId] } : {}),
      });
      setItems(current => current.filter(entry => entry.approvalId !== item.approvalId));
    } catch (cause) {
      setError(gatewayErrorMessage(cause));
    } finally { setBusy(undefined); }
  };

  return { items, answers, setAnswers, busy, error, decide };
}
