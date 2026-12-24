import { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  Check,
  Cloud,
  Monitor,
  MoreHorizontal,
  Moon,
  Plus,
  RefreshCw,
  Settings,
  Sun,
  WifiOff,
} from 'lucide-react';
import type { Bot, ResolvedTheme, ThemePreference } from '../types';
import { BrandMark } from './BrandMark';
import { SidebarBotList } from './SidebarBotList';

interface SidebarProps {
  open: boolean;
  bots: Bot[];
  selectedBotId: string | null;
  workingBotId?: string | null;
  loading: boolean;
  preview: boolean;
  connected: boolean;
  themePreference: ThemePreference;
  themeResolved: ResolvedTheme;
  onClose: () => void;
  onSelectBot: (botId: string) => void;
  onCreateBot: () => void;
  onOpenConnection: () => void;
  onRestartGateway: () => void;
  restarting: boolean;
  onOpenSettings: () => void;
  onRefresh: () => void;
  onCycleTheme: () => void;
  preferenceScope: string;
  onBotsChanged: () => void;
}

function themeName(preference: ThemePreference): string {
  if (preference === 'light') return '浅色';
  if (preference === 'dark') return '深色';
  return '跟随系统';
}

export function Sidebar({
  open,
  bots,
  selectedBotId,
  workingBotId,
  loading,
  preview,
  connected,
  themePreference,
  themeResolved,
  onClose,
  onSelectBot,
  onCreateBot,
  onOpenConnection,
  onRestartGateway,
  restarting,
  onOpenSettings,
  onCycleTheme,
  preferenceScope,
  onBotsChanged,
}: SidebarProps) {
  const [moreOpen, setMoreOpen] = useState(false);
  const footerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!moreOpen) return;
    const closeOutside = (event: PointerEvent) => {
      if (!footerRef.current?.contains(event.target as Node)) setMoreOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMoreOpen(false);
    };
    document.addEventListener('pointerdown', closeOutside);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('pointerdown', closeOutside);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [moreOpen]);

  const ThemeIcon = themePreference === 'system'
    ? Monitor
    : themeResolved === 'dark'
      ? Moon
      : Sun;

  const connectionLabel = preview ? '界面预览' : connected ? 'Gateway 已连接' : 'Gateway 未连接';
  const ConnectionIcon = preview ? Cloud : connected ? Check : WifiOff;

  return (
    <aside
      className="sidebar"
      aria-label="Bot 选择器"
      aria-hidden={!open}
      inert={!open ? true : undefined}
      id="bot-sidebar"
    >
      <div className="sidebar-brand-row">
        <div className="sidebar-brand">
          <BrandMark size={26} className="brand-mark" />
          <span className="brand-wordmark">QorkBot</span>
          {preview ? <span className="preview-badge">预览</span> : null}
        </div>
        <button
          className="icon-button sidebar-close"
          type="button"
          onClick={onClose}
          aria-label="收起 Bot 选择器"
          title="收起侧边栏"
        >
          <span className="sidebar-close-glyph" aria-hidden="true">‹</span>
        </button>
      </div>

      <button className="sidebar-create" type="button" onClick={onCreateBot}>
        <span className="sidebar-create-icon"><Plus size={20} /></span>
        <span>创建 Bot</span>
      </button>

      <div className="bot-list" role="listbox" aria-label="选择要对话的 Bot" aria-busy={loading}>
        {loading ? null : bots.length > 0 ? (
          <SidebarBotList bots={bots} selectedBotId={selectedBotId} workingBotId={workingBotId} preview={preview}
            scope={preferenceScope} onSelect={onSelectBot}
            onChanged={onBotsChanged} />
        ) : null}
      </div>

      <div className="sidebar-footer" ref={footerRef}>
        <AnimatePresence>{moreOpen ? <motion.div className="sidebar-more-actions" id="sidebar-more-actions"
          initial={{ opacity: 0, y: 6, scale: 0.98 }} animate={{ opacity: 1, y: 0, scale: 1 }}
          exit={{ opacity: 0, y: 4, scale: 0.98 }} transition={{ duration: 0.16 }}>
        <div className="sidebar-connection-row">
        <button className="sidebar-footer-button" type="button" onClick={onOpenConnection}>
          <ConnectionIcon size={15} />
          <span>{connectionLabel}</span>
          <span className="sidebar-footer-action">{preview ? '连接' : connected ? '切换' : '连接'}</span>
        </button>
        <button className="sidebar-restart-button" type="button" onClick={onRestartGateway}
          disabled={preview || !connected || restarting} aria-label="重启 Gateway" title="重启 Gateway">
          <RefreshCw size={15} />
        </button>
        </div>
        <button className="sidebar-footer-button" type="button" onClick={onCycleTheme}>
          <ThemeIcon size={15} />
          <span>外观</span>
          <span className="sidebar-footer-action">{themeName(themePreference)}</span>
        </button>
        <button className="sidebar-footer-button" type="button" onClick={onOpenSettings}>
          <Settings size={15} />
          <span>设置</span>
          <span className="sidebar-footer-action">全部功能</span>
        </button>
        </motion.div> : null}</AnimatePresence>
        <button
          className="sidebar-footer-button"
          type="button"
          aria-expanded={moreOpen}
          aria-controls="sidebar-more-actions"
          onClick={() => setMoreOpen((current) => !current)}
        >
          <MoreHorizontal size={16} />
          <span>更多</span>
        </button>
      </div>
    </aside>
  );
}
