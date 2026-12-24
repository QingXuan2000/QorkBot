import { useEffect, useState, type ReactNode } from 'react';
import { useFeedback } from '../FeedbackProvider';
import { adminErrorMessage } from '../../lib/admin';

export type JsonObject = Record<string, unknown>;

interface AdminFeedbackState {
  busy: boolean;
  error?: string;
  notice?: string;
}

export function useAdminAction() {
  const [state, setState] = useState<AdminFeedbackState>({ busy: false });

  const clear = () => setState((current) => ({ ...current, error: undefined, notice: undefined }));
  const reportError = (message: string) => setState((current) => ({ ...current, error: message, notice: undefined }));

  const run = async <T,>(label: string, action: () => Promise<T>): Promise<T | undefined> => {
    setState({ busy: true });
    try {
      const value = await action();
      setState({ busy: false, notice: label });
      return value;
    } catch (error) {
      setState({ busy: false, error: adminErrorMessage(error) });
      return undefined;
    }
  };

  return { ...state, clear, reportError, run };
}

export function AdminFeedback({ state }: { state: AdminFeedbackState }) {
  const { notify } = useFeedback();
  useEffect(() => {
    if (state.error) notify(state.error, 'error');
    else if (state.notice) notify(state.notice, 'success');
  }, [state.error, state.notice, notify]);
  return null;
}

export function SettingsLoading(_props: { children?: ReactNode }) {
  return null;
}

export function SettingsEmpty({ children }: { children: ReactNode }) {
  return <div className="settings-empty">{children}</div>;
}

export function parseJsonObject(value: string, label: string, optional = false): JsonObject {
  if (!value.trim()) {
    if (optional) return {};
    throw new Error(`${label}不能为空。`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error(`${label}必须是有效的 JSON。`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${label}必须是 JSON 对象。`);
  }
  return parsed as JsonObject;
}

export function formatEpoch(value: unknown): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  return new Date(value).toLocaleString('zh-CN', { hour12: false });
}

export function formatBytes(value: unknown): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  if (value < 1024) return `${value} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let amount = value / 1024;
  let unit = units[0]!;
  for (let index = 1; index < units.length && amount >= 1024; index += 1) {
    amount /= 1024;
    unit = units[index]!;
  }
  return `${amount.toFixed(amount >= 10 ? 1 : 2)} ${unit}`;
}

export function valueText(value: unknown, fallback = '—'): string {
  if (value === null || value === undefined || value === '') return fallback;
  if (typeof value === 'boolean') return value ? '是' : '否';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}
