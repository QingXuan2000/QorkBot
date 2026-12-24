import { lazy, Suspense, useState } from 'react';
import { motion } from 'motion/react';
import {
  Bot,
  Boxes,
  Clock3,
  Puzzle,
  ShieldCheck,
  SlidersHorizontal,
} from 'lucide-react';
import type { ConnectionSettings, ThemePreference } from '../types';
import { Modal } from './Modal';
import { SettingsAdvanced } from './settings/SettingsAdvanced';
import { SettingsAutomation } from './settings/SettingsAutomation';
import { SettingsBots } from './settings/SettingsBots';
import { SettingsGeneral } from './settings/SettingsGeneral';
import { SettingsModels } from './settings/SettingsModels';
import { SettingsOperations } from './settings/SettingsOperations';
import { SettingsSecurity } from './settings/SettingsSecurity';
import { BrowserNotificationSettings } from '../plugins/browser-notifications';
import '../styles/settings.css';

const SettingsUsage = lazy(() => import('./settings/SettingsUsage').then(m => ({ default: m.SettingsUsage })));

type SettingsSection =
  | 'general'
  | 'models'
  | 'usage'
  | 'bots'
  | 'automation'
  | 'plugins'
  | 'security'
  | 'operations'
  | 'advanced';

interface GatewaySettingsDialogProps {
  open: boolean;
  preview: boolean;
  current: ConnectionSettings | undefined;
  themePreference: ThemePreference;
  streamingOutput: boolean;
  selectedBotId: string | null;
  onClose: () => void;
  onConnect: (settings: ConnectionSettings) => Promise<void>;
  onDisconnect: () => void;
  onThemeChange: (preference: ThemePreference) => void;
  onStreamingOutputChange: (enabled: boolean) => void;
}

const sections: Array<{ id: SettingsSection; label: string }> = [
  { id: 'general', label: '常规' }, { id: 'models', label: '模型' }, { id: 'usage', label: '用量' },
  { id: 'bots', label: 'Bot' }, { id: 'automation', label: '记忆与任务' },
  { id: 'plugins', label: '系统插件' },
  { id: 'security', label: '安全与凭据' }, { id: 'operations', label: '运行与运维' }, { id: 'advanced', label: '高级' },
];

const navigation: Array<{ label: string; icon: typeof SlidersHorizontal; pages: SettingsSection[] }> = [
  { label: '常规', icon: SlidersHorizontal, pages: ['general'] },
  { label: '模型', icon: Boxes, pages: ['models', 'usage'] },
  { label: 'Bot', icon: Bot, pages: ['bots'] },
  { label: '自动化', icon: Clock3, pages: ['automation'] },
  { label: '插件', icon: Puzzle, pages: ['plugins'] },
  { label: 'Gateway', icon: ShieldCheck, pages: ['security', 'operations', 'advanced'] },
];

export function GatewaySettingsDialog({
  open,
  preview,
  current,
  themePreference,
  streamingOutput,
  selectedBotId,
  onClose,
  onConnect,
  onDisconnect,
  onThemeChange,
  onStreamingOutputChange,
}: GatewaySettingsDialogProps) {
  const [section, setSection] = useState<SettingsSection>('general');
  const activeSection = sections.find((item) => item.id === section) ?? sections[0]!;

  let content;
  if (preview && section !== 'general' && section !== 'plugins') {
    content = (
      <div className="settings-preview-lock">
        <div className="settings-preview-lock-icon"><ShieldCheck size={24} /></div>
        <h3>界面预览不写入 Gateway</h3>
        <p>此设置需要连接 Gateway。连接后即可管理对应配置。</p>
        <button className="button button-primary" type="button" onClick={() => setSection('general')}>
          前往连接设置
        </button>
      </div>
    );
  } else {
    switch (section) {
      case 'general':
        content = (
          <SettingsGeneral
            current={current}
            preview={preview}
            themePreference={themePreference}
            streamingOutput={streamingOutput}
            onConnect={onConnect}
            onDisconnect={onDisconnect}
            onThemeChange={onThemeChange}
            onStreamingOutputChange={onStreamingOutputChange}
          />
        );
        break;
      case 'models':
        content = <SettingsModels />;
        break;
      case 'usage':
        content = <Suspense fallback={null}><SettingsUsage /></Suspense>;
        break;
      case 'bots':
        content = <SettingsBots initialBotId={selectedBotId ?? undefined} />;
        break;
      case 'automation':
        content = <SettingsAutomation initialBotId={selectedBotId ?? undefined} />;
        break;
      case 'plugins':
        content = <BrowserNotificationSettings />;
        break;
      case 'security':
        content = <SettingsSecurity />;
        break;
      case 'operations':
        content = <SettingsOperations />;
        break;
      case 'advanced':
        content = <SettingsAdvanced />;
        break;
    }
  }

  return (
    <Modal
      open={open}
      title="Gateway 设置"
      size="xl"
      onClose={onClose}
      className="settings-modal"
      bodyClassName="settings-modal-body"
    >
      <div className="settings-layout">
        <nav className="settings-nav" aria-label="设置分类">
          {navigation.map((group) => {
            const Icon = group.icon;
            const active = group.pages.includes(section);
            return <button key={group.label} type="button"
              className={'settings-nav-item' + (active ? ' is-active' : '')}
              aria-current={active ? 'page' : undefined}
              onClick={() => { if (!active) setSection(group.pages[0]!); }}>
              {active ? <motion.span className="settings-nav-indicator" layoutId="settings-nav-indicator"
                transition={{ type: 'spring', stiffness: 430, damping: 35 }} /> : null}
              <span className="settings-nav-icon"><Icon size={17} /></span>
              <span className="settings-nav-label">{group.label}</span>
            </button>;
          })}
        </nav>

        <div className="settings-content">
          <header className="settings-content-header">
            <div>
              <h3>{navigation.find(group => group.pages.includes(section))?.label ?? activeSection.label}</h3>
            </div>
          </header>
          {(() => {
            const group = navigation.find(item => item.pages.includes(section));
            if (!group || group.pages.length < 2) return null;
            return <div className="settings-page-tabs" aria-label="设置页面">
              {group.pages.map(page => <button type="button" key={page}
                aria-pressed={section === page} onClick={() => setSection(page)}>
                {sections.find(item => item.id === page)?.label}
              </button>)}
            </div>;
          })()}
          <div className="settings-content-body page-content-enter" key={section}>{content}</div>
        </div>
      </div>
    </Modal>
  );
}
