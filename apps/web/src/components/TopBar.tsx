import {
  PanelLeft,
  PanelRight,
} from 'lucide-react';
import type { Bot } from '../types';
import type { ReactNode } from 'react';

interface TopBarProps {
  sidebarOpen: boolean;
  selectedBot: Bot | undefined;
  inspectorOpen: boolean;
  search: ReactNode;
  onToggleSidebar: () => void;
  onToggleInspector: () => void;
}

export function TopBar({
  sidebarOpen,
  selectedBot,
  inspectorOpen,
  search,
  onToggleSidebar,
  onToggleInspector,
}: TopBarProps) {
  return (
    <header className="topbar">
      <div className="topbar-left">
        <button
          className="icon-button"
          type="button"
          onClick={onToggleSidebar}
          aria-label={sidebarOpen ? '收起侧边栏' : '打开 Bot 选择器'}
          aria-controls="bot-sidebar"
          aria-expanded={sidebarOpen}
          title={sidebarOpen ? '收起侧边栏' : '打开 Bot 选择器'}
        >
          <PanelLeft size={19} />
        </button>
      </div>

      <div className="topbar-search-wrap">{search}</div>

      <div className="topbar-actions">
        <button
          className={`icon-button${inspectorOpen ? ' is-active' : ''}`}
          type="button"
          data-inspector-toggle
          onClick={onToggleInspector}
          disabled={!selectedBot}
          aria-label={inspectorOpen ? '关闭会话信息' : '打开会话信息'}
          aria-pressed={inspectorOpen}
          title="会话信息"
        >
          <PanelRight size={18} />
        </button>
      </div>
    </header>
  );
}
