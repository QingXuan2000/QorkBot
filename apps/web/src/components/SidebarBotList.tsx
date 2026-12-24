import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowDown, ArrowUp, GripVertical, Pencil, Pin, PinOff, Star, Trash2 } from 'lucide-react';
import { adminErrorMessage, adminRequest } from '../lib/admin';
import type { Bot, BotAvatarShape, CreateBotInput } from '../types';
import { BotAvatar } from './BotAvatar';
import { CreateBotDialog } from './CreateBotDialog';
import { useFeedback } from './FeedbackProvider';

type Preferences = { order: string[]; pinned: string[] };
type Detail = { id: string; name: string; model: string; workspacePath: string; configRevision: number;
  soul?: string; avatarType?: BotAvatarShape; avatarColor?: string };
const empty = (): Preferences => ({ order: [], pinned: [] });
function readPreferences(key: string): Preferences {
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? 'null') as Partial<Preferences> | null;
    return value && Array.isArray(value.order) && Array.isArray(value.pinned)
      ? { order: value.order.filter((id): id is string => typeof id === 'string'),
        pinned: value.pinned.filter((id): id is string => typeof id === 'string') } : empty();
  } catch { return empty(); }
}

export function SidebarBotList(props: {
  bots: Bot[]; selectedBotId: string | null; workingBotId?: string | null; preview: boolean; scope: string;
  onSelect: (id: string) => void; onChanged: () => void;
}) {
  return <BotList key={props.scope} {...props} />;
}

function BotList({ bots, selectedBotId, workingBotId, preview, scope, onSelect, onChanged }: Parameters<typeof SidebarBotList>[0]) {
  const storageKey = 'qorkbot.sidebar.v1:' + scope;
  const [prefs, setPrefs] = useState(() => readPreferences(storageKey));
  const [menu, setMenu] = useState<{ id: string; x: number; y: number }>();
  const [editing, setEditing] = useState<Detail>();
  const [dragId, setDragId] = useState<string>();
  const [overId, setOverId] = useState<string>();
  const menuRef = useRef<HTMLDivElement>(null);
  const touchDrag = useRef<string | undefined>(undefined);
  const { confirm, notify } = useFeedback();
  useEffect(() => {
    try { localStorage.setItem(storageKey, JSON.stringify(prefs)); } catch { /* Storage may be disabled. */ }
  }, [prefs, storageKey]);
  useEffect(() => {
    if (!menu) return;
    const outside = (event: PointerEvent) => { if (!menuRef.current?.contains(event.target as Node)) setMenu(undefined); };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); setMenu(undefined); }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        const buttons = [...(menuRef.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])];
        const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
        event.preventDefault();
        buttons[(index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length]?.focus();
      }
    };
    menuRef.current?.querySelector('button')?.focus();
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => { document.removeEventListener('pointerdown', outside); document.removeEventListener('keydown', escape); };
  }, [menu]);

  const order = [...new Set([...prefs.order, ...bots.map(bot => bot.id)])].filter(id => bots.some(bot => bot.id === id));
  const pinned = new Set(prefs.pinned);
  const sorted = [...order.filter(id => pinned.has(id)), ...order.filter(id => !pinned.has(id))];
  const byId = new Map(bots.map(bot => [bot.id, bot]));
  const move = (id: string, target: string) => {
    if (id === target || pinned.has(id) !== pinned.has(target)) return;
    const next = [...sorted];
    const from = next.indexOf(id), to = next.indexOf(target);
    if (from < 0 || to < 0) return;
    next.splice(from, 1);
    next.splice(to, 0, id);
    setPrefs(current => ({ ...current, order: next }));
  };
  const pin = (id: string) => {
    setPrefs(current => ({ order: sorted, pinned: current.pinned.includes(id)
      ? current.pinned.filter(item => item !== id) : [...current.pinned, id] }));
    setMenu(undefined);
  };
  const openMenu = (id: string, x: number, y: number) => {
    setMenu({ id, x: Math.max(8, Math.min(x, window.innerWidth - 180)),
      y: Math.max(8, Math.min(y, window.innerHeight - 210)) });
  };
  const edit = async (id: string) => {
    setMenu(undefined);
    try {
      const bot = byId.get(id);
      if (!bot) return;
      const detail = await adminRequest<Detail>('GET', '/api/bots/' + encodeURIComponent(id));
      setEditing(detail);
    } catch (error) { notify(adminErrorMessage(error), 'error'); }
  };
  const save = async (input: CreateBotInput) => {
    if (!editing) return;
    {
      if (input.workspacePath !== editing.workspacePath &&
        !await confirm('修改工作区路径会改变 Bot 的文件访问范围，确认继续？')) throw new Error('已取消保存。');
      const update = {
        ...(input.name !== editing.name ? { name: input.name } : {}),
        ...(input.model !== editing.model ? { model: input.model } : {}),
        ...(input.workspacePath !== editing.workspacePath ? { workspacePath: input.workspacePath } : {}),
        ...((input.soul ?? '') !== (editing.soul ?? '') ? { soul: input.soul ?? '' } : {}),
        ...(input.avatarType && input.avatarType !== editing.avatarType ? { avatarType: input.avatarType } : {}),
        ...((input.avatarColor ?? '').toLowerCase() !== (editing.avatarColor ?? '').toLowerCase()
          ? { avatarColor: input.avatarColor ?? null } : {}),
      };
      if (Object.keys(update).length === 0) { setEditing(undefined); return; }
      await adminRequest('PATCH', '/api/bots/' + encodeURIComponent(editing.id), {
        expectedConfigRevision: editing.configRevision,
        update,
      });
      onChanged();
    }
    setEditing(undefined);
  };
  const remove = async (id: string) => {
    setMenu(undefined);
    const bot = byId.get(id);
    if (!bot || !await confirm(`删除 Bot ${bot.name}？工作区文件和恢复审查记录将保留。`)) return;
    try {
      await adminRequest('DELETE', '/api/bots/' + encodeURIComponent(id)); onChanged();
      setPrefs(current => ({ order: current.order.filter(item => item !== id), pinned: current.pinned.filter(item => item !== id) }));
      notify('Bot 已删除。', 'success');
    } catch (error) { notify(adminErrorMessage(error), 'error'); }
  };
  const menuIndex = menu ? sorted.indexOf(menu.id) : -1;
  const canMove = (offset: number) => !!menu && !!sorted[menuIndex + offset] &&
    pinned.has(menu.id) === pinned.has(sorted[menuIndex + offset]!);
  return <>
    {sorted.map(id => {
      const bot = byId.get(id)!;
      return <button key={id} data-bot-id={id} type="button" role="option" aria-selected={id === selectedBotId}
        className={`bot-list-item${id === selectedBotId ? ' is-selected' : ''}`}
        data-drag-over={overId === id && dragId !== id} data-dragging={dragId === id}
        draggable onDragStart={event => { event.dataTransfer.setData('text/plain', id); event.dataTransfer.effectAllowed = 'move'; setDragId(id); }}
        onDragOver={event => { if (dragId) { event.preventDefault(); setOverId(id); } }}
        onDrop={event => { event.preventDefault(); if (dragId) move(dragId, id); setDragId(undefined); setOverId(undefined); }}
        onDragEnd={() => { setDragId(undefined); setOverId(undefined); }}
        onContextMenu={event => { event.preventDefault(); openMenu(id, event.clientX, event.clientY); }}
        onKeyDown={event => { if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
          event.preventDefault(); const rect = event.currentTarget.getBoundingClientRect(); openMenu(id, rect.right - 170, rect.top);
        } }} onClick={() => onSelect(id)}>
        <span className="bot-list-avatar">
          <BotAvatar bot={bot} size="sm" pixelSize={38} working={workingBotId === id} />
          {pinned.has(id) && <span className="bot-pinned-badge" role="img" aria-label="已置顶"><Star size={9} fill="currentColor" /></span>}
        </span>
        <span className="bot-list-copy"><span className="bot-list-name">{bot.name}</span>
          <span className="bot-list-meta" title={bot.lastAssistantMessage ?? undefined}>{bot.lastAssistantMessage ?? ''}</span></span>
        <span className="bot-drag-handle" title="拖动排序" onClick={event => event.stopPropagation()}
          onPointerDown={event => { if (event.pointerType === 'mouse') return; event.stopPropagation();
            touchDrag.current = id; setDragId(id); event.currentTarget.setPointerCapture(event.pointerId); }}
          onPointerMove={event => { if (!touchDrag.current) return;
            const target = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>('[data-bot-id]');
            setOverId(target?.dataset.botId); }}
          onPointerUp={() => { if (touchDrag.current && overId) move(touchDrag.current, overId);
            touchDrag.current = undefined; setDragId(undefined); setOverId(undefined); }}
          onPointerCancel={() => { touchDrag.current = undefined; setDragId(undefined); setOverId(undefined); }}>
          <GripVertical size={15} /></span>
      </button>;
    })}
    {menu && createPortal(<div ref={menuRef} className="bot-context-menu" role="menu" style={{ left: menu.x, top: menu.y }}>
      <button role="menuitem" onClick={() => { void edit(menu.id); }}><Pencil size={15} />编辑</button>
      <button role="menuitem" onClick={() => pin(menu.id)}>{pinned.has(menu.id) ? <PinOff size={15} /> : <Pin size={15} />}{pinned.has(menu.id) ? '取消置顶' : '置顶 Bot'}</button>
      <button role="menuitem" disabled={!canMove(-1)} onClick={() => { move(menu.id, sorted[menuIndex - 1]!); setMenu(undefined); }}><ArrowUp size={15} />上移</button>
      <button role="menuitem" disabled={!canMove(1)} onClick={() => { move(menu.id, sorted[menuIndex + 1]!); setMenu(undefined); }}><ArrowDown size={15} />下移</button>
      <button role="menuitem" className="danger-text" onClick={() => { void remove(menu.id); }}><Trash2 size={15} />删除</button>
    </div>, document.body)}
    {editing && <CreateBotDialog open preview={preview} editing={editing} onClose={() => setEditing(undefined)} onSubmit={save} />}
  </>;
}
