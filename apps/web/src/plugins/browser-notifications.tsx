import { useEffect, useState } from 'react';
import type { GatewayClient } from '@qorkbot/sdk';
import { SettingsRow, SettingsSection } from '../components/settings/SettingsSection';

const KEY = 'qorkbot.web.plugins.browser-notifications';
const CHANGE = 'qorkbot:browser-notifications-changed';

function enabled() {
  try { return localStorage.getItem(KEY) === 'true'; } catch { return false; }
}

function save(value: boolean) {
  try { localStorage.setItem(KEY, String(value)); } catch { /* Storage may be unavailable. */ }
  window.dispatchEvent(new CustomEvent(CHANGE, { detail: value }));
}

function permission() {
  return window.isSecureContext && 'Notification' in window ? Notification.permission : 'unsupported';
}

export function BrowserNotificationSettings() {
  const [active, setActive] = useState(enabled);
  const [status, setStatus] = useState(permission);
  const [error, setError] = useState('');
  useEffect(() => {
    const refresh = () => { setStatus(permission()); setActive(enabled()); };
    window.addEventListener('focus', refresh);
    window.addEventListener('storage', refresh);
    return () => { window.removeEventListener('focus', refresh); window.removeEventListener('storage', refresh); };
  }, []);
  const toggle = async (next: boolean) => {
    setError('');
    if (!next) { save(false); setActive(false); return; }
    if (permission() === 'unsupported') return;
    try {
      const result = await Notification.requestPermission();
      setStatus(result);
      const allowed = result === 'granted';
      save(allowed);
      setActive(allowed);
    } catch { setError('无法请求通知权限，请检查浏览器设置。'); }
  };
  const description = status === 'unsupported' ? '需要支持通知的浏览器和安全上下文（HTTPS 或 localhost）。'
    : status === 'denied' ? '浏览器已阻止通知，请在站点权限中允许后开启。'
    : '页面保持打开且不在前台时，显示 Bot 回复内容的系统通知。';
  return <SettingsSection title="浏览器通知" description="内置系统插件 · 当前浏览器设置">
    <div className="settings-toggle-list"><SettingsRow title="消息通知" description={description}>
      <label className="settings-switch"><input type="checkbox" role="switch" aria-label="消息通知"
        checked={active && status === 'granted'} disabled={status === 'unsupported' || status === 'denied' && !active}
        onChange={event => void toggle(event.target.checked)} />
        <span className="settings-switch-track" aria-hidden="true"><span className="settings-switch-thumb" /></span>
      </label>
    </SettingsRow>
    <SettingsRow title="测试通知" description="检查当前浏览器能否显示系统通知。">
      <button className="button button-secondary" type="button" disabled={!active || status !== 'granted'}
        onClick={() => {
          setError('');
          try { new Notification('QorkBot 测试通知', { body: '浏览器通知已启用。' }); }
          catch { setError('通知发送失败，请检查浏览器和系统通知设置。'); }
        }}>发送测试</button>
    </SettingsRow></div>{error ? <p role="alert">{error}</p> : null}
  </SettingsSection>;
}

/** Bundled system plugin. Observe committed public messages, never stream deltas. */
export function useBrowserNotifications(client: GatewayClient | undefined, openBot: (id: string) => void) {
  const [active, setActive] = useState(enabled);
  useEffect(() => {
    const change = (event: Event) => setActive((event as CustomEvent<boolean>).detail);
    const storage = () => setActive(enabled());
    window.addEventListener(CHANGE, change);
    window.addEventListener('storage', storage);
    return () => { window.removeEventListener(CHANGE, change); window.removeEventListener('storage', storage); };
  }, []);
  useEffect(() => {
    if (!active || !client) return;
    const controller = new AbortController();
    const known = new Map<string, { revision: number; ids: Set<string> }>();
    let timer: number | undefined;
    const poll = async () => {
      try {
        if (permission() !== 'granted') return;
        const bots = await client.listBots(controller.signal);
        const present = new Set(bots.map(bot => bot.id));
        for (const id of known.keys()) if (!present.has(id)) known.delete(id);
        for (const bot of bots) {
          if (controller.signal.aborted) return;
          const previous = known.get(bot.id);
          if (previous?.revision === bot.historyRevision) continue;
          try {
            const messages = await client.getMessages(bot.id, controller.signal);
            const replies = messages.filter(message => message.role === 'assistant' && message.content?.trim()
              && !message.toolCalls?.length && !message.toolNames?.length);
            if (controller.signal.aborted) return;
            if (previous) for (const reply of replies) {
              if (previous.ids.has(reply.id)) continue;
              if (document.visibilityState === 'visible' && document.hasFocus()) continue;
              try {
                const notification = new Notification(`${bot.name} 发来消息`, {
                  body: reply.content!.trim(), tag: `qorkbot-${reply.id}`,
                });
                notification.onclick = () => { window.focus(); openBot(bot.id); notification.close(); };
              } catch { /* Some browsers do not support page notifications. */ }
            }
            known.set(bot.id, { revision: bot.historyRevision, ids: new Set(replies.map(reply => reply.id)) });
          } catch { /* Retry this Bot on the next poll. */ }
        }
      } catch { /* Connection may be temporarily unavailable. */ }
      finally { if (!controller.signal.aborted) timer = window.setTimeout(() => void poll(), 10_000); }
    };
    void poll();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [active, client, openBot]);
}
